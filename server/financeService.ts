import crypto from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import type {
  Delivery,
  DriverApplication,
  FinancialLedgerEntry,
  FinancialOperationType,
  QrTopup,
  RiderProfile,
  TariffSettings,
  Transaction,
  Wallet,
} from '../src/types.ts';
import { computeDriverProgression } from '../src/utils/driverProgression.ts';
import {
  FIREBASE_CONFIG,
  getAdminFirestore,
  hasAdminSdkWriteAccess,
} from './firebaseAdmin.ts';

export const DEFAULT_PLATFORM_FEE_PCT = 3;
export const MIN_FAIR_FARE_NIO = 50;
export const MAX_FAIR_FARE_NIO = 50000;
export const MIN_TOPUP_AMOUNT_NIO = 10;
export const MAX_TOPUP_AMOUNT_NIO = 50000;

export function roundMoney(val: number): number {
  return Number(val.toFixed(2));
}

export class FinanceHttpError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface FinanceCaller {
  uid: string;
  email: string;
  emailVerified: boolean;
  isAdmin: boolean;
  rawToken?: string;
}

export type CollectionName =
  | 'deliveries'
  | 'transactions'
  | 'financialLedger'
  | 'paymentWebhookEvents'
  | 'wallets'
  | 'topups'
  | 'riders'
  | 'settings'
  | 'driverApplications'
  | 'notifications'
  | 'admins';

export interface StoredDocSnapshot<T = Record<string, unknown>> {
  exists: boolean;
  data: T | null;
  versionTag?: string;
}

export interface FinanceStoreTransaction {
  now(): unknown;
  nowMs(): number;
  getDoc<T = Record<string, unknown>>(
    collection: CollectionName,
    id: string
  ): Promise<StoredDocSnapshot<T>>;
  setDoc(
    collection: CollectionName,
    id: string,
    data: Record<string, unknown>
  ): void;
  updateDoc(
    collection: CollectionName,
    id: string,
    patch: Record<string, unknown>
  ): void;
}

export interface FinanceDataStore {
  runTransaction<T>(fn: (tx: FinanceStoreTransaction) => Promise<T>): Promise<T>;
  listCollection(
    collection: CollectionName,
    filters?: Array<{ field: string; op: '==' ; value: unknown }>
  ): Promise<Array<{ id: string; data: Record<string, unknown> }>>;
}

// ============================================================================
// Pure Authoritative Commission Calculator
// ============================================================================

export function calculateAuthoritativeCommission(
  totalFare: number,
  feeRatePct: number,
  useFreeTrip = false
): {
  grossAmount: number;
  feeRatePct: number;
  platformFee: number;
  riderNetAmount: number;
} {
  if (!Number.isFinite(totalFare) || totalFare < MIN_FAIR_FARE_NIO || totalFare > MAX_FAIR_FARE_NIO) {
    throw new FinanceHttpError(
      400,
      'INVALID_TRIP_FARE',
      `La tarifa del viaje debe estar entre C$${MIN_FAIR_FARE_NIO} y C$${MAX_FAIR_FARE_NIO}.`
    );
  }
  if (!Number.isFinite(feeRatePct) || feeRatePct < 0 || feeRatePct > 50) {
    throw new FinanceHttpError(
      500,
      'INVALID_TARIFF_RATE',
      'La tasa de comisión configurada en tarifas es inválida.'
    );
  }

  const grossAmount = roundMoney(totalFare);
  const appliedFeeRatePct = useFreeTrip ? 0 : roundMoney(feeRatePct);
  const platformFee = useFreeTrip
    ? 0
    : roundMoney((grossAmount * appliedFeeRatePct) / 100);
  const riderNetAmount = roundMoney(grossAmount - platformFee);

  return {
    grossAmount,
    feeRatePct: appliedFeeRatePct,
    platformFee,
    riderNetAmount,
  };
}

function defaultWalletDoc(uid: string, currency = 'NIO', nowVal: unknown): Wallet {
  return {
    uid,
    balance: 0,
    totalTopups: 0,
    totalEarned: 0,
    totalFeesDeducted: 0,
    pendingFees: 0,
    freeTripsBalance: 0,
    freeTripsEarned: 0,
    freeTripsUsed: 0,
    xpPoints: 0,
    currentRank: 'bronce',
    claimedRewardIds: [],
    currency: currency && currency !== 'MXN' ? currency : 'NIO',
    updatedAt: nowVal,
  };
}

function sanitizeId(raw: string, prefix: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '');
  return clean.slice(0, 128) || `${prefix}_${Date.now()}`;
}

function toTimestampMs(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (val instanceof Date) return val.getTime();
  if (
    typeof val === 'object' &&
    val !== null &&
    'toMillis' in val &&
    typeof (val as { toMillis: () => number }).toMillis === 'function'
  ) {
    return (val as { toMillis: () => number }).toMillis();
  }
  if (
    typeof val === 'object' &&
    val !== null &&
    'seconds' in val &&
    typeof (val as { seconds: number }).seconds === 'number'
  ) {
    return (val as { seconds: number }).seconds * 1000;
  }
  return 0;
}

// ============================================================================
// 1. Atomic & Idempotent Delivery Settlement (3% Server-Only Commission)
// ============================================================================

export interface SettleDeliveryInput {
  deliveryId: string;
  idempotencyKey?: string;
}

export interface SettleDeliveryResult {
  alreadySettled: boolean;
  settlementId: string;
  transactionId: string;
  delivery: Delivery;
  transaction: Transaction;
  ledgerEntry: FinancialLedgerEntry;
  wallet: Wallet;
}

export async function settleDeliveryTransaction(
  store: FinanceDataStore,
  caller: FinanceCaller,
  input: SettleDeliveryInput
): Promise<SettleDeliveryResult> {
  if (!caller.emailVerified) {
    throw new FinanceHttpError(
      403,
      'EMAIL_NOT_VERIFIED',
      'Debes verificar tu correo electrónico antes de liquidar viajes.'
    );
  }

  const deliveryId = sanitizeId(input.deliveryId, 'del');
  const txId = `tx_trip_${deliveryId}`.slice(0, 128);
  const ledgerId = `led_trip_${deliveryId}`.slice(0, 128);
  const idempotencyKey =
    (input.idempotencyKey || `settle_${deliveryId}`).slice(0, 128);

  return store.runTransaction(async (tx) => {
    const nowVal = tx.now();
    const delSnap = await tx.getDoc<Delivery>('deliveries', deliveryId);
    if (!delSnap.exists || !delSnap.data) {
      throw new FinanceHttpError(
        404,
        'DELIVERY_NOT_FOUND',
        'No se encontró el viaje especificado.'
      );
    }

    const delivery = { ...delSnap.data, id: deliveryId };
    if (
      !caller.isAdmin &&
      delivery.assignedRiderUid !== caller.uid
    ) {
      throw new FinanceHttpError(
        403,
        'FORBIDDEN_SETTLEMENT',
        'Solo el conductor asignado o un administrador puede liquidar este viaje.'
      );
    }

    if (!delivery.assignedRiderUid) {
      throw new FinanceHttpError(
        409,
        'UNASSIGNED_DELIVERY',
        'El viaje no tiene un conductor asignado para liquidar.'
      );
    }

    if (delivery.status === 'cancelled') {
      throw new FinanceHttpError(
        409,
        'TRIP_CANCELLED',
        'Un viaje cancelado no puede ser liquidado financieramente.'
      );
    }

    const existingLedgerSnap = await tx.getDoc<FinancialLedgerEntry>(
      'financialLedger',
      ledgerId
    );
    const existingTxSnap = await tx.getDoc<Transaction>('transactions', txId);

    // Idempotency: if already settled by our atomic flow, return the original settlement
    if (
      delivery.status === 'delivered' &&
      (delivery.settlementId === ledgerId ||
        existingLedgerSnap.exists ||
        existingTxSnap.exists)
    ) {
      const driverWalletSnap = await tx.getDoc<Wallet>(
        'wallets',
        delivery.assignedRiderUid
      );
      return {
        alreadySettled: true,
        settlementId: ledgerId,
        transactionId: txId,
        delivery,
        transaction: (existingTxSnap.data || {
          id: txId,
          deliveryId,
          riderUid: delivery.assignedRiderUid,
          riderName: delivery.assignedRiderName,
          motoName: delivery.assignedMotoName,
          departmentId: delivery.departmentId,
          serviceCategory: delivery.serviceCategory,
          serviceType: delivery.serviceType,
          isUrgent: delivery.isUrgent,
          distanceKm: delivery.distanceKm,
          baseFare: delivery.baseFare,
          distanceFare: delivery.distanceFare,
          urgentSurcharge: delivery.urgentSurcharge,
          grossAmount: delivery.totalFare,
          platformFee: delivery.platformFee,
          commissionPaid: delivery.commissionPaid ?? delivery.platformFee,
          commissionPending: delivery.commissionPending ?? 0,
          riderNetAmount: delivery.riderEarnings,
          usedFreeTrip: delivery.usedFreeTrip,
          feeRatePct: delivery.feeRatePct ?? DEFAULT_PLATFORM_FEE_PCT,
          settlementId: ledgerId,
          status: 'settled',
        }) as Transaction,
        ledgerEntry: (existingLedgerSnap.data || {
          id: ledgerId,
          uid: delivery.assignedRiderUid,
          operationType: 'trip_settlement',
          referenceId: deliveryId,
          grossAmount: delivery.totalFare,
          platformFee: delivery.platformFee,
          commissionPaid: delivery.commissionPaid ?? delivery.platformFee,
          commissionPending: delivery.commissionPending ?? 0,
          riderNetAmount: delivery.riderEarnings,
          feeRatePct: delivery.feeRatePct ?? DEFAULT_PLATFORM_FEE_PCT,
          balanceBefore: driverWalletSnap.data?.balance ?? 0,
          balanceAfter: driverWalletSnap.data?.balance ?? 0,
          status: 'confirmed',
          sourceRef: `deliveries/${deliveryId}`,
          idempotencyKey,
          actorUid: caller.uid,
        }) as FinancialLedgerEntry,
        wallet:
          driverWalletSnap.data ||
          defaultWalletDoc(delivery.assignedRiderUid, 'NIO', nowVal),
      };
    }

    if (delivery.status === 'delivered') {
      throw new FinanceHttpError(
        409,
        'TRIP_ALREADY_COMPLETED',
        'Este viaje ya fue completado anteriormente y no puede liquidarse dos veces.'
      );
    }

    // Financial settlement is allowed only after the driver confirms pickup.
    // This prevents early completion and protects the 3% commission flow.
    if (delivery.status !== 'picked_up') {
      throw new FinanceHttpError(
        409,
        'TRIP_NOT_PICKED_UP',
        'No puedes completar ni liquidar este viaje antes de recoger el pedido.'
      );
    }

    const driverUid = delivery.assignedRiderUid;
    const [tariffSnap, walletSnap, riderSnap, appSnap] = await Promise.all([
      tx.getDoc<TariffSettings>('settings', 'tariffs'),
      tx.getDoc<Wallet>('wallets', driverUid),
      tx.getDoc<RiderProfile>('riders', driverUid),
      tx.getDoc<DriverApplication>('driverApplications', driverUid),
    ]);

    const riderData = riderSnap.data;
    if (
      riderData &&
      riderData.role !== 'admin' &&
      riderData.verificationStatus !== 'approved'
    ) {
      throw new FinanceHttpError(
        403,
        'DRIVER_NOT_APPROVED',
        'El conductor no está aprobado para liquidar viajes.'
      );
    }

    const currency =
      tariffSnap.data?.currency && tariffSnap.data.currency !== 'MXN'
        ? tariffSnap.data.currency
        : 'NIO';
    const authoritativeFeeRate =
      typeof tariffSnap.data?.platformFeePct === 'number'
        ? tariffSnap.data.platformFeePct
        : DEFAULT_PLATFORM_FEE_PCT;

    const currentWallet = walletSnap.data
      ? { ...walletSnap.data }
      : defaultWalletDoc(driverUid, currency, nowVal);

    // Free trip validation strictly from authoritative wallet balance
    const freeTripsAvailable = Math.max(
      0,
      Math.round(currentWallet.freeTripsBalance ?? 0)
    );
    const useFreeTrip = freeTripsAvailable > 0;

    // Server-side 3% commission calculation using authoritative DB totalFare
    const calc = calculateAuthoritativeCommission(
      Number(delivery.totalFare),
      authoritativeFeeRate,
      useFreeTrip
    );

    const balanceBefore = roundMoney(Math.max(0, currentWallet.balance ?? 0));
    const existingPendingFees = roundMoney(Math.max(0, currentWallet.pendingFees ?? 0));
    const commissionPaid = useFreeTrip
      ? 0
      : roundMoney(Math.min(balanceBefore, calc.platformFee));
    const commissionPending = useFreeTrip
      ? 0
      : roundMoney(Math.max(0, calc.platformFee - commissionPaid));
    const balanceAfter = roundMoney(balanceBefore - commissionPaid);
    const nextPendingFees = roundMoney(existingPendingFees + commissionPending);

    const nextXp = Math.max(0, Math.round(currentWallet.xpPoints ?? 0)) + 60;
    const nextRiderStats: RiderProfile | null = riderData
      ? {
          ...riderData,
          completedCount: (riderData.completedCount || 0) + 1,
          totalKm: roundMoney((riderData.totalKm || 0) + (delivery.distanceKm || 0)),
        }
      : null;

    const nextRank = nextRiderStats
      ? computeDriverProgression({
          rider: nextRiderStats,
          wallet: { ...currentWallet, xpPoints: nextXp },
          application: appSnap.data,
          nowMs: tx.nowMs(),
        }).currentStage.id
      : currentWallet.currentRank || 'bronce';

    const updatedWallet: Wallet = {
      ...currentWallet,
      uid: driverUid,
      balance: balanceAfter,
      totalEarned: roundMoney((currentWallet.totalEarned ?? 0) + calc.riderNetAmount),
      totalFeesDeducted: useFreeTrip
        ? roundMoney(currentWallet.totalFeesDeducted ?? 0)
        : roundMoney((currentWallet.totalFeesDeducted ?? 0) + commissionPaid),
      pendingFees: nextPendingFees,
      freeTripsBalance: useFreeTrip
        ? Math.max(0, freeTripsAvailable - 1)
        : freeTripsAvailable,
      freeTripsUsed: useFreeTrip
        ? Math.max(0, Math.round(currentWallet.freeTripsUsed ?? 0)) + 1
        : Math.max(0, Math.round(currentWallet.freeTripsUsed ?? 0)),
      xpPoints: nextXp,
      currentRank: nextRank,
      currency,
      updatedAt: nowVal,
    };

    const deliveredPatch: Record<string, unknown> = {
      status: 'delivered',
      usedFreeTrip: useFreeTrip,
      feeRatePct: calc.feeRatePct,
      platformFee: calc.platformFee,
      commissionPaid,
      commissionPending,
      riderEarnings: calc.riderNetAmount,
      settlementId: ledgerId,
      settlementStatus: 'settled',
      settledAt: nowVal,
      deliveredAt: delivery.deliveredAt || nowVal,
      updatedAt: nowVal,
    };
    tx.updateDoc('deliveries', deliveryId, deliveredPatch);

    const txRecord: Record<string, unknown> = {
      deliveryId,
      riderUid: driverUid,
      riderName: String(riderData?.displayName || delivery.assignedRiderName || 'Conductor').slice(0, 80),
      motoName: String(riderData?.motoName || delivery.assignedMotoName || 'Moto Mandados').slice(0, 80),
      departmentId: delivery.departmentId || riderData?.departmentId || 'dept_centro',
      serviceCategory: delivery.serviceCategory || 'delivery',
      serviceType: delivery.serviceType,
      isUrgent: Boolean(delivery.isUrgent),
      distanceKm: Number(delivery.distanceKm || 0),
      baseFare: Number(delivery.baseFare || 0),
      distanceFare: Number(delivery.distanceFare || 0),
      urgentSurcharge: Number(delivery.urgentSurcharge || 0),
      grossAmount: calc.grossAmount,
      platformFee: calc.platformFee,
      commissionPaid,
      commissionPending,
      riderNetAmount: calc.riderNetAmount,
      usedFreeTrip: useFreeTrip,
      feeRatePct: calc.feeRatePct,
      settlementId: ledgerId,
      status: 'settled',
      createdAt: nowVal,
    };
    tx.setDoc('transactions', txId, txRecord);

    const ledgerNote = useFreeTrip
      ? `Liquidación con Viaje Gratis (0% comisión) · Tarifa C$${calc.grossAmount.toFixed(2)}`
      : commissionPending > 0
      ? `Liquidación ${calc.feeRatePct}% · Tarifa C$${calc.grossAmount.toFixed(2)} · Pagado C$${commissionPaid.toFixed(2)} · Pendiente C$${commissionPending.toFixed(2)} (saldo insuficiente)`
      : `Liquidación estándar (${calc.feeRatePct}% comisión) · Tarifa C$${calc.grossAmount.toFixed(2)}`;

    const ledgerRecord: Record<string, unknown> = {
      uid: driverUid,
      operationType: 'trip_settlement' satisfies FinancialOperationType,
      referenceId: deliveryId,
      grossAmount: calc.grossAmount,
      platformFee: calc.platformFee,
      commissionPaid,
      commissionPending,
      riderNetAmount: calc.riderNetAmount,
      feeRatePct: calc.feeRatePct,
      balanceBefore,
      balanceAfter,
      status: 'confirmed',
      sourceRef: `deliveries/${deliveryId}`,
      idempotencyKey,
      actorUid: caller.uid,
      actorEmail: caller.email,
      note: ledgerNote.slice(0, 300),
      createdAt: nowVal,
    };
    tx.setDoc('financialLedger', ledgerId, ledgerRecord);

    if (walletSnap.exists) {
      tx.updateDoc('wallets', driverUid, {
        balance: updatedWallet.balance,
        totalEarned: updatedWallet.totalEarned,
        totalFeesDeducted: updatedWallet.totalFeesDeducted,
        pendingFees: updatedWallet.pendingFees,
        freeTripsBalance: updatedWallet.freeTripsBalance,
        freeTripsUsed: updatedWallet.freeTripsUsed,
        xpPoints: updatedWallet.xpPoints,
        currentRank: updatedWallet.currentRank,
        updatedAt: nowVal,
      });
    } else {
      tx.setDoc('wallets', driverUid, updatedWallet as unknown as Record<string, unknown>);
    }

    if (riderSnap.exists && nextRiderStats) {
      tx.updateDoc('riders', driverUid, {
        completedCount: nextRiderStats.completedCount,
        totalKm: nextRiderStats.totalKm,
        updatedAt: nowVal,
      });
    }

    tx.setDoc('notifications', sanitizeId(`notif_settle_${deliveryId}`, 'notif'), {
      recipientUid: driverUid,
      title: (useFreeTrip
        ? `Viaje Gratis Aplicado (+C$${calc.riderNetAmount.toFixed(2)})`
        : commissionPending > 0
        ? `Viaje Liquidado · Com. Pendiente C$${commissionPending.toFixed(2)}`
        : `Viaje Liquidado (-C$${commissionPaid.toFixed(2)} com. ${calc.feeRatePct}%)`
      ).slice(0, 100),
      body: (useFreeTrip
        ? `"${delivery.title}" completado sin comisión del ${authoritativeFeeRate}% · Neto C$${calc.riderNetAmount.toFixed(2)}.`
        : commissionPending > 0
        ? `"${delivery.title}" · Tarifa C$${calc.grossAmount.toFixed(2)} · Comisión ${calc.feeRatePct}%: C$${commissionPaid.toFixed(2)} descontados y C$${commissionPending.toFixed(2)} pendientes para tu próxima recarga.`
        : `"${delivery.title}" completado · Total C$${calc.grossAmount.toFixed(2)} · Comisión C$${calc.platformFee.toFixed(2)} · Conductor C$${calc.riderNetAmount.toFixed(2)}.`
      ).slice(0, 240),
      category: 'wallet',
      read: false,
      createdAt: nowVal,
    });

    return {
      alreadySettled: false,
      settlementId: ledgerId,
      transactionId: txId,
      delivery: { ...delivery, ...deliveredPatch } as Delivery,
      transaction: { id: txId, ...(txRecord as Omit<Transaction, 'id'>) },
      ledgerEntry: { id: ledgerId, ...(ledgerRecord as Omit<FinancialLedgerEntry, 'id'>) },
      wallet: updatedWallet,
    };
  });
}

// ============================================================================
// 2. Authoritative Fair Fare Adjustment (Before Pickup Only)
// ============================================================================

export async function updateDeliveryFareTransaction(
  store: FinanceDataStore,
  caller: FinanceCaller,
  input: { deliveryId: string; newTotalFare: number }
): Promise<Delivery> {
  if (!caller.emailVerified) {
    throw new FinanceHttpError(403, 'EMAIL_NOT_VERIFIED', 'Correo no verificado.');
  }
  const deliveryId = sanitizeId(input.deliveryId, 'del');
  const nextTotal = Number(input.newTotalFare);

  return store.runTransaction(async (tx) => {
    const nowVal = tx.now();
    const [delSnap, tariffSnap] = await Promise.all([
      tx.getDoc<Delivery>('deliveries', deliveryId),
      tx.getDoc<TariffSettings>('settings', 'tariffs'),
    ]);
    if (!delSnap.exists || !delSnap.data) {
      throw new FinanceHttpError(404, 'DELIVERY_NOT_FOUND', 'Viaje no encontrado.');
    }

    const delivery = { ...delSnap.data, id: deliveryId };
    if (
      !caller.isAdmin &&
      delivery.createdByUid !== caller.uid &&
      delivery.assignedRiderUid !== caller.uid
    ) {
      throw new FinanceHttpError(
        403,
        'FORBIDDEN_FARE_EDIT',
        'No tienes permisos para modificar el precio de este viaje.'
      );
    }

    if (
      delivery.status === 'picked_up' ||
      delivery.status === 'delivered' ||
      delivery.status === 'cancelled'
    ) {
      throw new FinanceHttpError(
        409,
        'FARE_LOCKED_AFTER_PICKUP',
        'La tarifa no puede modificarse después de recoger o completar el viaje.'
      );
    }

    const feeRate =
      typeof tariffSnap.data?.platformFeePct === 'number'
        ? tariffSnap.data.platformFeePct
        : DEFAULT_PLATFORM_FEE_PCT;
    const calc = calculateAuthoritativeCommission(nextTotal, feeRate, false);

    const patch: Record<string, unknown> = {
      totalFare: calc.grossAmount,
      platformFee: calc.platformFee,
      riderEarnings: calc.riderNetAmount,
      feeRatePct: calc.feeRatePct,
      suggestedFare: delivery.suggestedFare ?? delivery.totalFare,
      customFareEdited: true,
      updatedAt: nowVal,
    };

    tx.updateDoc('deliveries', deliveryId, patch);
    return { ...delivery, ...patch } as Delivery;
  });
}

// ============================================================================
// 3. Topup Request Creation & Admin Approval / Rejection Workflow
// ============================================================================

export interface CreateTopupInput {
  amount: number;
  method?: 'qr' | 'bank_transfer' | 'banpro_wallet';
  bankName?: string;
  accountHolder?: string;
  accountLast4?: string;
  transferReference?: string;
  destinationBank?: string;
}

export async function createTopupRequestTransaction(
  store: FinanceDataStore,
  caller: FinanceCaller,
  input: CreateTopupInput
): Promise<QrTopup> {
  if (!caller.emailVerified) {
    throw new FinanceHttpError(403, 'EMAIL_NOT_VERIFIED', 'Correo no verificado.');
  }

  const amount = roundMoney(Number(input.amount));
  if (
    !Number.isFinite(amount) ||
    amount < MIN_TOPUP_AMOUNT_NIO ||
    amount > MAX_TOPUP_AMOUNT_NIO
  ) {
    throw new FinanceHttpError(
      400,
      'INVALID_TOPUP_AMOUNT',
      `El monto de recarga debe estar entre C$${MIN_TOPUP_AMOUNT_NIO} y C$${MAX_TOPUP_AMOUNT_NIO}.`
    );
  }

  const method: 'qr' | 'bank_transfer' | 'banpro_wallet' =
    input.method === 'banpro_wallet'
      ? 'banpro_wallet'
      : input.method === 'bank_transfer'
      ? 'bank_transfer'
      : 'qr';

  const accountLast4Digits = (input.accountLast4 || '').replace(/\D/g, '');
  if (method === 'banpro_wallet' && accountLast4Digits.length < 4) {
    throw new FinanceHttpError(
      400,
      'INVALID_BANPRO_PHONE',
      'Ingresa el número celular de 8 dígitos (o últimos 4 dígitos) asociado a tu Billetera Móvil Banpro.'
    );
  }

  const topupId = sanitizeId(
    `top_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    'top'
  );
  const referenceCode =
    method === 'banpro_wallet'
      ? `MM-BPW-${Date.now().toString().slice(-6)}`
      : method === 'bank_transfer'
      ? `MM-BCO-${Date.now().toString().slice(-6)}`
      : `MM-QR-${Date.now().toString().slice(-6)}`;

  return store.runTransaction(async (tx) => {
    const nowVal = tx.now();
    const riderSnap = await tx.getDoc<RiderProfile>('riders', caller.uid);
    const riderName = (riderSnap.data?.displayName || caller.email || 'Usuario').slice(0, 80);
    const motoName = (riderSnap.data?.motoName || 'Moto Mandados').slice(0, 80);

    const bankName = (
      input.bankName ||
      (method === 'banpro_wallet' ? 'Billetera Móvil Banpro' : '')
    )
      .trim()
      .slice(0, 60);
    const accountHolder = (input.accountHolder || riderName).trim().slice(0, 100);
    const accountLast4 = accountLast4Digits.slice(-4);
    const transferReference = (input.transferReference || '').trim().slice(0, 64);
    const destinationBank = (
      input.destinationBank ||
      (method === 'banpro_wallet'
        ? 'Billetera Móvil Banpro (Moto Mandados)'
        : '')
    )
      .trim()
      .slice(0, 100);

    const qrPayload =
      method === 'banpro_wallet'
        ? `motomando://recarga-banpro-wallet?ref=${referenceCode}&tel=${accountLast4}&rastreo=${encodeURIComponent(
            transferReference
          )}&monto=${amount.toFixed(2)}&moneda=NIO`.slice(0, 300)
        : method === 'bank_transfer'
        ? `motomando://recarga-banco?ref=${referenceCode}&banco=${encodeURIComponent(
            bankName
          )}&rastreo=${encodeURIComponent(transferReference)}&monto=${amount.toFixed(2)}&moneda=NIO`.slice(0, 300)
        : `motomando://recarga?ref=${referenceCode}&uid=${caller.uid}&monto=${amount.toFixed(2)}&moneda=NIO`.slice(0, 300);

    const docData: Record<string, unknown> = {
      uid: caller.uid,
      riderName,
      motoName,
      amount,
      referenceCode,
      qrPayload,
      method,
      ...(method === 'bank_transfer' || method === 'banpro_wallet'
        ? {
            bankName,
            accountHolder,
            accountLast4,
            transferReference,
            destinationBank,
          }
        : {}),
      status: 'pending',
      createdAt: nowVal,
      updatedAt: nowVal,
    };

    tx.setDoc('topups', topupId, docData);
    tx.setDoc('notifications', sanitizeId(`notif_topreq_${topupId}`, 'notif'), {
      recipientUid: caller.uid,
      title:
        method === 'banpro_wallet'
          ? `Recarga Billetera Móvil Banpro Registrada (${referenceCode})`
          : method === 'bank_transfer'
          ? `Recarga Bancaria Registrada (${referenceCode})`
          : `Solicitud QR Registrada (${referenceCode})`,
      body: `Solicitud por C$${amount.toFixed(2)} pendiente de comprobación administrativa. Tu saldo no se modifica hasta aprobarla.`,
      category: 'wallet',
      read: false,
      createdAt: nowVal,
    });

    return {
      id: topupId,
      ...(docData as Omit<QrTopup, 'id'>),
    };
  });
}

export interface ReviewTopupInput {
  topupId: string;
  action: 'approve' | 'reject';
  reviewNote?: string;
  externalProviderRef?: string;
  allowSelfForSystemWebhook?: boolean;
}

export interface ReviewTopupResult {
  alreadyProcessed: boolean;
  topup: QrTopup;
  ledgerEntry: FinancialLedgerEntry;
  wallet: Wallet | null;
}

export async function reviewTopupTransaction(
  store: FinanceDataStore,
  caller: FinanceCaller,
  input: ReviewTopupInput
): Promise<ReviewTopupResult> {
  if (!caller.isAdmin && !input.allowSelfForSystemWebhook) {
    throw new FinanceHttpError(
      403,
      'ADMIN_REQUIRED',
      'Solo un administrador verificado puede aprobar o rechazar recargas.'
    );
  }

  const topupId = sanitizeId(input.topupId, 'top');
  const action = input.action === 'reject' ? 'reject' : 'approve';
  const ledgerId =
    action === 'approve'
      ? `led_topup_${topupId}`.slice(0, 128)
      : `led_topup_rej_${topupId}`.slice(0, 128);

  return store.runTransaction(async (tx) => {
    const nowVal = tx.now();
    const topupSnap = await tx.getDoc<QrTopup>('topups', topupId);
    if (!topupSnap.exists || !topupSnap.data) {
      throw new FinanceHttpError(404, 'TOPUP_NOT_FOUND', 'Recarga no encontrada.');
    }

    const topup = { ...topupSnap.data, id: topupId };

    // CRITICAL: Block self-approval even if user is admin
    if (!input.allowSelfForSystemWebhook && topup.uid === caller.uid) {
      throw new FinanceHttpError(
        403,
        'SELF_APPROVAL_FORBIDDEN',
        'Un usuario o administrador no puede aprobar ni rechazar su propia solicitud de recarga.'
      );
    }

    const existingLedger = await tx.getDoc<FinancialLedgerEntry>(
      'financialLedger',
      ledgerId
    );

    if (topup.status === 'approved' && action === 'approve') {
      const walletSnap = await tx.getDoc<Wallet>('wallets', topup.uid);
      return {
        alreadyProcessed: true,
        topup,
        ledgerEntry: (existingLedger.data || {
          id: ledgerId,
          uid: topup.uid,
          operationType: 'topup_credit',
          referenceId: topupId,
          grossAmount: topup.amount,
          platformFee: 0,
          riderNetAmount: topup.amount,
          feeRatePct: 0,
          balanceBefore: walletSnap.data?.balance ?? 0,
          balanceAfter: walletSnap.data?.balance ?? 0,
          status: 'confirmed',
          sourceRef: `topups/${topupId}`,
          idempotencyKey: ledgerId,
          actorUid: topup.reviewedByUid || caller.uid,
        }) as FinancialLedgerEntry,
        wallet: walletSnap.data,
      };
    }

    if (topup.status === 'rejected' && action === 'reject') {
      return {
        alreadyProcessed: true,
        topup,
        ledgerEntry: (existingLedger.data || {
          id: ledgerId,
          uid: topup.uid,
          operationType: 'topup_rejected',
          referenceId: topupId,
          grossAmount: topup.amount,
          platformFee: 0,
          riderNetAmount: 0,
          feeRatePct: 0,
          balanceBefore: 0,
          balanceAfter: 0,
          status: 'rejected',
          sourceRef: `topups/${topupId}`,
          idempotencyKey: ledgerId,
          actorUid: topup.reviewedByUid || caller.uid,
        }) as FinancialLedgerEntry,
        wallet: null,
      };
    }

    if (topup.status !== 'pending' || existingLedger.exists) {
      throw new FinanceHttpError(
        409,
        'TOPUP_ALREADY_FINALIZED',
        `La recarga ya fue procesada con estado "${topup.status}" y no puede volver a acreditarse.`
      );
    }

    const walletSnap = await tx.getDoc<Wallet>('wallets', topup.uid);
    const tariffSnap = await tx.getDoc<TariffSettings>('settings', 'tariffs');
    const currency =
      tariffSnap.data?.currency && tariffSnap.data.currency !== 'MXN'
        ? tariffSnap.data.currency
        : 'NIO';
    const currentWallet = walletSnap.data
      ? { ...walletSnap.data }
      : defaultWalletDoc(topup.uid, currency, nowVal);

    const exactAmount = roundMoney(Number(topup.amount));
    if (
      !Number.isFinite(exactAmount) ||
      exactAmount < MIN_TOPUP_AMOUNT_NIO ||
      exactAmount > MAX_TOPUP_AMOUNT_NIO
    ) {
      throw new FinanceHttpError(
        409,
        'INVALID_STORED_TOPUP_AMOUNT',
        'El monto guardado de esta recarga no es válido. No se modificó la billetera.'
      );
    }

    const balanceBefore = roundMoney(currentWallet.balance ?? 0);
    const reviewNote = (input.reviewNote || '').trim().slice(0, 240);
    const externalProviderRef = (input.externalProviderRef || '').trim().slice(0, 128);

    if (action === 'approve') {
      const balanceAfterTopup = roundMoney(balanceBefore + exactAmount);
      const existingPendingFees = roundMoney(
        Math.max(0, currentWallet.pendingFees ?? 0)
      );
      const pendingCollected = roundMoney(
        Math.min(balanceAfterTopup, existingPendingFees)
      );
      const remainingPendingFees = roundMoney(
        Math.max(0, existingPendingFees - pendingCollected)
      );
      const finalBalance = roundMoney(balanceAfterTopup - pendingCollected);

      const updatedWallet: Wallet = {
        ...currentWallet,
        uid: topup.uid,
        balance: finalBalance,
        totalTopups: roundMoney((currentWallet.totalTopups ?? 0) + exactAmount),
        totalFeesDeducted: roundMoney(
          (currentWallet.totalFeesDeducted ?? 0) + pendingCollected
        ),
        pendingFees: remainingPendingFees,
        currency,
        updatedAt: nowVal,
      };

      const topupPatch: Record<string, unknown> = {
        status: 'approved',
        reviewedByUid: caller.uid,
        reviewedByEmail: caller.email,
        reviewedAt: nowVal,
        ledgerEntryId: ledgerId,
        ...(reviewNote ? { reviewNote } : {}),
        ...(externalProviderRef ? { externalProviderRef } : {}),
        updatedAt: nowVal,
      };

      const ledgerData: Record<string, unknown> = {
        uid: topup.uid,
        operationType: 'topup_credit' satisfies FinancialOperationType,
        referenceId: topupId,
        grossAmount: exactAmount,
        platformFee: 0,
        commissionPaid: 0,
        commissionPending: 0,
        riderNetAmount: exactAmount,
        feeRatePct: 0,
        balanceBefore,
        balanceAfter: balanceAfterTopup,
        status: 'confirmed',
        sourceRef: `topups/${topupId}`,
        idempotencyKey: ledgerId,
        actorUid: caller.uid,
        actorEmail: caller.email,
        note:
          reviewNote ||
          `Recarga aprobada (${topup.referenceCode}) · Monto C$${exactAmount.toFixed(2)}`,
        createdAt: nowVal,
      };

      tx.updateDoc('topups', topupId, topupPatch);
      if (walletSnap.exists) {
        tx.updateDoc('wallets', topup.uid, {
          balance: updatedWallet.balance,
          totalTopups: updatedWallet.totalTopups,
          totalFeesDeducted: updatedWallet.totalFeesDeducted,
          pendingFees: updatedWallet.pendingFees,
          updatedAt: nowVal,
        });
      } else {
        tx.setDoc('wallets', topup.uid, updatedWallet as unknown as Record<string, unknown>);
      }
      tx.setDoc('financialLedger', ledgerId, ledgerData);

      if (pendingCollected > 0) {
        const debtLedgerId = `led_debt_${topupId}`.slice(0, 128);
        tx.setDoc('financialLedger', debtLedgerId, {
          uid: topup.uid,
          operationType: 'commission_debt_payment' satisfies FinancialOperationType,
          referenceId: topupId,
          grossAmount: pendingCollected,
          platformFee: pendingCollected,
          commissionPaid: pendingCollected,
          commissionPending: remainingPendingFees,
          riderNetAmount: 0,
          feeRatePct: 0,
          balanceBefore: balanceAfterTopup,
          balanceAfter: finalBalance,
          status: 'confirmed',
          sourceRef: `topups/${topupId}`,
          idempotencyKey: debtLedgerId,
          actorUid: caller.uid,
          actorEmail: caller.email,
          note: `Cobro automático de comisiones pendientes (${topup.referenceCode}) · Aplicado C$${pendingCollected.toFixed(2)} · Saldo pendiente C$${remainingPendingFees.toFixed(2)}`.slice(0, 300),
          createdAt: nowVal,
        });
      }

      tx.setDoc('notifications', sanitizeId(`notif_topapp_${topupId}`, 'notif'), {
        recipientUid: topup.uid,
        title: `Recarga Acreditada (${topup.referenceCode})`,
        body:
          pendingCollected > 0
            ? `Se acreditaron C$${exactAmount.toFixed(2)} y se descontaron C$${pendingCollected.toFixed(2)} de comisiones pendientes. Saldo disponible: C$${finalBalance.toFixed(2)}.`.slice(0, 240)
            : `Se acreditaron C$${exactAmount.toFixed(2)} a tu billetera operativa tras validación administrativa.`,
        category: 'wallet',
        read: false,
        createdAt: nowVal,
      });

      return {
        alreadyProcessed: false,
        topup: { ...topup, ...topupPatch } as QrTopup,
        ledgerEntry: { id: ledgerId, ...(ledgerData as Omit<FinancialLedgerEntry, 'id'>) },
        wallet: updatedWallet,
      };
    }

    const topupPatch: Record<string, unknown> = {
      status: 'rejected',
      reviewedByUid: caller.uid,
      reviewedByEmail: caller.email,
      reviewedAt: nowVal,
      ledgerEntryId: ledgerId,
      ...(reviewNote ? { reviewNote } : {}),
      updatedAt: nowVal,
    };

    const ledgerData: Record<string, unknown> = {
      uid: topup.uid,
      operationType: 'topup_rejected' satisfies FinancialOperationType,
      referenceId: topupId,
      grossAmount: exactAmount,
      platformFee: 0,
      riderNetAmount: 0,
      feeRatePct: 0,
      balanceBefore,
      balanceAfter: balanceBefore,
      status: 'rejected',
      sourceRef: `topups/${topupId}`,
      idempotencyKey: ledgerId,
      actorUid: caller.uid,
      actorEmail: caller.email,
      note:
        reviewNote ||
        `Recarga rechazada (${topup.referenceCode}) · Monto C$${exactAmount.toFixed(2)}`,
      createdAt: nowVal,
    };

    tx.updateDoc('topups', topupId, topupPatch);
    tx.setDoc('financialLedger', ledgerId, ledgerData);
    tx.setDoc('notifications', sanitizeId(`notif_toprej_${topupId}`, 'notif'), {
      recipientUid: topup.uid,
      title: `Recarga Rechazada (${topup.referenceCode})`.slice(0, 100),
      body: `La solicitud por C$${exactAmount.toFixed(2)} fue rechazada por administración.`.slice(0, 240),
      category: 'wallet',
      read: false,
      createdAt: nowVal,
    });

    return {
      alreadyProcessed: false,
      topup: { ...topup, ...topupPatch } as QrTopup,
      ledgerEntry: { id: ledgerId, ...(ledgerData as Omit<FinancialLedgerEntry, 'id'>) },
      wallet: currentWallet,
    };
  });
}

// ============================================================================
// 4. Authoritative Reward / Free-Trip Claim (Server-Verified Eligibility)
// ============================================================================

export async function claimRewardTransaction(
  store: FinanceDataStore,
  caller: FinanceCaller,
  input: { rewardId: string }
): Promise<{
  wallet: Wallet;
  ledgerEntry: FinancialLedgerEntry;
  freeTripsAdded: number;
  xpAdded: number;
  title: string;
}> {
  if (!caller.emailVerified) {
    throw new FinanceHttpError(403, 'EMAIL_NOT_VERIFIED', 'Correo no verificado.');
  }

  const rewardId = sanitizeId(input.rewardId, 'rew');
  const ledgerId = sanitizeId(`led_reward_${caller.uid}_${rewardId}`, 'led_rew');

  return store.runTransaction(async (tx) => {
    const nowVal = tx.now();
    const [walletSnap, riderSnap, appSnap] = await Promise.all([
      tx.getDoc<Wallet>('wallets', caller.uid),
      tx.getDoc<RiderProfile>('riders', caller.uid),
      tx.getDoc<DriverApplication>('driverApplications', caller.uid),
    ]);

    if (!walletSnap.exists || !walletSnap.data || !riderSnap.exists || !riderSnap.data) {
      throw new FinanceHttpError(
        404,
        'DRIVER_WALLET_NOT_FOUND',
        'No se encontró el perfil o billetera del conductor.'
      );
    }

    const wallet = { ...walletSnap.data };
    const rider = { ...riderSnap.data };
    const claimed = wallet.claimedRewardIds || [];
    if (claimed.includes(rewardId)) {
      throw new FinanceHttpError(
        409,
        'REWARD_ALREADY_CLAIMED',
        'Este beneficio ya fue reclamado anteriormente.'
      );
    }

    const progression = computeDriverProgression({
      rider,
      wallet,
      application: appSnap.data,
      nowMs: tx.nowMs(),
    });

    const ach = progression.achievements.find((a) => a.id === rewardId);
    const stage = progression.stages.find((s) => s.rewardId === rewardId);

    let title = '';
    let freeTripsAdded = 0;
    let xpAdded = 0;
    let unlocked = false;

    if (ach) {
      title = ach.title;
      freeTripsAdded = ach.freeTripsReward;
      xpAdded = ach.xpReward;
      unlocked = ach.unlocked && !ach.claimed;
    } else if (stage) {
      title = stage.prizeTitle;
      freeTripsAdded = stage.freeTripsBonus;
      xpAdded = 0;
      unlocked = stage.unlocked && !stage.claimed && stage.freeTripsBonus > 0;
    } else {
      throw new FinanceHttpError(404, 'REWARD_NOT_FOUND', 'Beneficio no reconocido.');
    }

    if (!unlocked) {
      throw new FinanceHttpError(
        403,
        'REWARD_NOT_UNLOCKED',
        'Aún no cumples los requisitos verificados para reclamar este beneficio de viajes gratis.'
      );
    }

    const nextClaimed = [...claimed, rewardId].slice(0, 50);
    const nextXp = Math.max(0, Math.round(wallet.xpPoints ?? 0)) + xpAdded;
    const nextFreeBalance =
      Math.max(0, Math.round(wallet.freeTripsBalance ?? 0)) + freeTripsAdded;
    const nextFreeEarned =
      Math.max(0, Math.round(wallet.freeTripsEarned ?? 0)) + freeTripsAdded;
    const nextRank = computeDriverProgression({
      rider,
      wallet: { ...wallet, xpPoints: nextXp, claimedRewardIds: nextClaimed },
      application: appSnap.data,
      nowMs: tx.nowMs(),
    }).currentStage.id;

    const updatedWallet: Wallet = {
      ...wallet,
      freeTripsBalance: nextFreeBalance,
      freeTripsEarned: nextFreeEarned,
      xpPoints: nextXp,
      currentRank: nextRank,
      claimedRewardIds: nextClaimed,
      updatedAt: nowVal,
    };

    const balanceBefore = roundMoney(wallet.balance ?? 0);
    const ledgerData: Record<string, unknown> = {
      uid: caller.uid,
      operationType: 'reward_bonus' satisfies FinancialOperationType,
      referenceId: rewardId,
      grossAmount: 0,
      platformFee: 0,
      riderNetAmount: 0,
      feeRatePct: 0,
      balanceBefore,
      balanceAfter: balanceBefore,
      status: 'confirmed',
      sourceRef: `wallets/${caller.uid}`,
      idempotencyKey: ledgerId,
      actorUid: caller.uid,
      actorEmail: caller.email,
      note: `Beneficio desbloqueado: ${title} (+${freeTripsAdded} viajes gratis, +${xpAdded} XP)`,
      createdAt: nowVal,
    };

    tx.updateDoc('wallets', caller.uid, {
      freeTripsBalance: nextFreeBalance,
      freeTripsEarned: nextFreeEarned,
      xpPoints: nextXp,
      currentRank: nextRank,
      claimedRewardIds: nextClaimed,
      updatedAt: nowVal,
    });
    tx.setDoc('financialLedger', ledgerId, ledgerData);
    tx.setDoc('notifications', sanitizeId(`notif_rew_${caller.uid}_${rewardId}`, 'notif'), {
      recipientUid: caller.uid,
      title: `Premio Desbloqueado: ${title}`.slice(0, 100),
      body: `Se acreditaron +${freeTripsAdded} Viajes Gratis (0% comisión) y +${xpAdded} XP.`,
      category: 'wallet',
      read: false,
      createdAt: nowVal,
    });

    return {
      wallet: updatedWallet,
      ledgerEntry: { id: ledgerId, ...(ledgerData as Omit<FinancialLedgerEntry, 'id'>) },
      freeTripsAdded,
      xpAdded,
      title,
    };
  });
}

// ============================================================================
// 5. Verified Payment Provider Webhook Handler (HMAC-SHA256)
// ============================================================================

export function verifyWebhookHmacSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!secret || !signatureHeader) return false;
  const provided = signatureHeader.replace(/^sha256=/i, '').trim();
  if (!/^[a-fA-F0-9]{64}$/.test(provided)) return false;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  const a = Buffer.from(provided, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function handlePaymentProviderWebhook(
  store: FinanceDataStore,
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string | undefined
): Promise<ReviewTopupResult & { eventId?: string; transactionId?: string }> {
  if (!secret || !secret.trim()) {
    throw new FinanceHttpError(
      503,
      'PAYMENT_WEBHOOK_NOT_CONFIGURED',
      'El secreto del proveedor de pagos (PAYMENT_WEBHOOK_SECRET) no está configurado.'
    );
  }
  if (!verifyWebhookHmacSignature(rawBody, signatureHeader, secret.trim())) {
    throw new FinanceHttpError(
      401,
      'INVALID_WEBHOOK_SIGNATURE',
      'Firma HMAC-SHA256 del proveedor de pagos inválida.'
    );
  }

  let parsed: Record<string, unknown>;
  try {
    const text = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
    const candidate = JSON.parse(text) as unknown;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('NOT_OBJECT');
    }
    parsed = candidate as Record<string, unknown>;
  } catch {
    throw new FinanceHttpError(400, 'INVALID_WEBHOOK_JSON', 'Payload JSON inválido.');
  }

  const rawStatus = String(parsed.status ?? parsed.estado ?? '').trim().toLowerCase();
  const normalizedStatus: 'approved' | 'rejected' | 'pending' | null =
    rawStatus === 'approved' ||
    rawStatus === 'aprobado' ||
    rawStatus === 'paid' ||
    rawStatus === 'pagado' ||
    rawStatus === 'succeeded' ||
    rawStatus === 'completed' ||
    rawStatus === 'completado'
      ? 'approved'
      : rawStatus === 'rejected' ||
          rawStatus === 'rechazado' ||
          rawStatus === 'failed' ||
          rawStatus === 'fallido' ||
          rawStatus === 'declined' ||
          rawStatus === 'cancelled'
        ? 'rejected'
        : rawStatus === 'pending' || rawStatus === 'pendiente'
          ? 'pending'
          : null;

  if (!normalizedStatus) {
    throw new FinanceHttpError(
      400,
      'INVALID_WEBHOOK_PAYLOAD',
      'Falta status válido (approved/rejected/pending).'
    );
  }

  const currency = String(parsed.currency ?? parsed.moneda ?? 'NIO').trim().toUpperCase();
  if (currency !== 'NIO') {
    throw new FinanceHttpError(
      400,
      'UNSUPPORTED_WEBHOOK_CURRENCY',
      `Moneda no soportada (${currency}). Solo se acepta NIO.`
    );
  }

  const rawTransactionId = String(
    parsed.transactionId ?? parsed.transaction_id ?? parsed.txId ?? parsed.tx_id ?? ''
  ).trim();
  const transactionId = rawTransactionId ? sanitizeId(rawTransactionId, 'tx') : undefined;
  const txLockId = transactionId
    ? `evt_tx_${transactionId}`.slice(0, 128)
    : undefined;

  const rawEventId = String(parsed.eventId ?? parsed.event_id ?? '').trim();
  const eventId = rawEventId
    ? sanitizeId(rawEventId, 'evt')
    : txLockId || sanitizeId(`evt_${Date.now()}`, 'evt');

  let topupId = String(parsed.topupId ?? parsed.topup_id ?? '').trim();
  const referenceCode = String(
    parsed.referenceCode ?? parsed.reference_code ?? parsed.referencia ?? ''
  ).trim();
  const transferReference = String(
    parsed.transferReference ?? parsed.transfer_reference ?? ''
  ).trim();
  const externalProviderRef = String(
    parsed.externalProviderRef ??
      parsed.external_provider_ref ??
      parsed.comprobante ??
      parsed.transactionRef ??
      rawTransactionId ??
      ''
  )
    .trim()
    .slice(0, 128);

  if (!topupId && referenceCode) {
    const matches = await store.listCollection('topups', [
      { field: 'referenceCode', op: '==', value: referenceCode },
    ]);
    if (matches[0]) topupId = matches[0].id;
  }
  if (!topupId && transferReference) {
    const matches = await store.listCollection('topups', [
      { field: 'transferReference', op: '==', value: transferReference },
    ]);
    if (matches[0]) topupId = matches[0].id;
  }
  if (!topupId && transactionId) {
    const matches = await store.listCollection('topups', [
      { field: 'externalProviderRef', op: '==', value: transactionId },
    ]);
    if (matches[0]) topupId = matches[0].id;
  }

  // Idempotencia previa por eventId o transactionId en paymentWebhookEvents
  const priorLockCheck = await store.runTransaction(async (tx) => {
    const [evtSnap, lockSnap] = await Promise.all([
      tx.getDoc<Record<string, unknown>>('paymentWebhookEvents', eventId),
      txLockId
        ? tx.getDoc<Record<string, unknown>>('paymentWebhookEvents', txLockId)
        : Promise.resolve({ exists: false, data: null }),
    ]);
    const existing =
      lockSnap.exists && lockSnap.data && lockSnap.data.status !== 'pending'
        ? lockSnap.data
        : evtSnap.exists && evtSnap.data && evtSnap.data.status !== 'pending'
          ? evtSnap.data
          : null;
    if (!existing) return null;
    const prevTopupId = String(existing.topupId || topupId || '');
    const [topupSnap, walletSnap, ledgerSnap] = await Promise.all([
      prevTopupId
        ? tx.getDoc<QrTopup>('topups', prevTopupId)
        : Promise.resolve({ exists: false, data: null }),
      existing.uid
        ? tx.getDoc<Wallet>('wallets', String(existing.uid))
        : Promise.resolve({ exists: false, data: null }),
      typeof existing.ledgerEntryId === 'string'
        ? tx.getDoc<FinancialLedgerEntry>('financialLedger', existing.ledgerEntryId)
        : Promise.resolve({ exists: false, data: null }),
    ]);
    return { existing, topup: topupSnap.data, wallet: walletSnap.data, ledger: ledgerSnap.data };
  });

  if (priorLockCheck) {
    return {
      alreadyProcessed: true,
      eventId,
      ...(transactionId ? { transactionId } : {}),
      topup: (priorLockCheck.topup || {
        id: String(priorLockCheck.existing.topupId || ''),
        uid: String(priorLockCheck.existing.uid || ''),
        amount: Number(priorLockCheck.existing.amount || 0),
        status: (priorLockCheck.existing.status as QrTopup['status']) || 'approved',
      }) as QrTopup,
      ledgerEntry: (priorLockCheck.ledger || {
        id: String(priorLockCheck.existing.ledgerEntryId || ''),
        uid: String(priorLockCheck.existing.uid || ''),
        operationType: 'topup_credit',
        referenceId: String(priorLockCheck.existing.topupId || ''),
        grossAmount: Number(priorLockCheck.existing.amount || 0),
        platformFee: 0,
        riderNetAmount: Number(priorLockCheck.existing.amount || 0),
        feeRatePct: 0,
        balanceBefore: priorLockCheck.wallet?.balance ?? 0,
        balanceAfter: priorLockCheck.wallet?.balance ?? 0,
        status: 'confirmed',
        sourceRef: `webhooks/${eventId}`,
        idempotencyKey: String(priorLockCheck.existing.ledgerEntryId || eventId),
        actorUid: 'payment_provider_webhook',
      }) as FinancialLedgerEntry,
      wallet: priorLockCheck.wallet,
    };
  }

  if (!topupId) {
    throw new FinanceHttpError(
      404,
      'TOPUP_NOT_FOUND',
      'No se encontró la solicitud de recarga asociada al webhook.'
    );
  }

  const rawAmount = parsed.amount ?? parsed.monto;
  const parsedAmount =
    rawAmount !== undefined && rawAmount !== null && String(rawAmount).trim() !== ''
      ? Number(rawAmount)
      : undefined;

  if (parsedAmount !== undefined) {
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      throw new FinanceHttpError(400, 'INVALID_WEBHOOK_AMOUNT', 'Monto inválido en webhook.');
    }
    await store.runTransaction(async (tx) => {
      const snap = await tx.getDoc<QrTopup>('topups', sanitizeId(topupId, 'top'));
      if (!snap.exists || !snap.data) {
        throw new FinanceHttpError(404, 'TOPUP_NOT_FOUND', 'Recarga no encontrada.');
      }
      if (roundMoney(snap.data.amount) !== roundMoney(parsedAmount)) {
        throw new FinanceHttpError(
          400,
          'TOPUP_AMOUNT_MISMATCH',
          'El monto reportado por la pasarela no coincide con la solicitud original.'
        );
      }
    });
  }

  if (normalizedStatus === 'pending') {
    const cleanTopupId = sanitizeId(topupId, 'top');
    const pendingRes = await store.runTransaction(async (tx) => {
      const nowVal = tx.now();
      const topupSnap = await tx.getDoc<QrTopup>('topups', cleanTopupId);
      if (!topupSnap.exists || !topupSnap.data) {
        throw new FinanceHttpError(404, 'TOPUP_NOT_FOUND', 'Recarga no encontrada.');
      }
      const topup = { ...topupSnap.data, id: cleanTopupId };
      tx.setDoc('paymentWebhookEvents', eventId, {
        eventId,
        ...(transactionId ? { transactionId } : {}),
        provider: String(parsed.provider || 'banpro').toLowerCase(),
        topupId: cleanTopupId,
        uid: topup.uid,
        status: 'pending',
        outcome: 'acknowledged_pending',
        amount: roundMoney(topup.amount),
        currency,
        externalProviderRef,
        signatureVerified: true,
        receivedAt: nowVal,
      });
      return topup;
    });
    return {
      alreadyProcessed: false,
      eventId,
      ...(transactionId ? { transactionId } : {}),
      topup: pendingRes,
      ledgerEntry: {
        id: eventId,
        uid: pendingRes.uid,
        operationType: 'topup_credit',
        referenceId: cleanTopupId,
        grossAmount: roundMoney(pendingRes.amount),
        platformFee: 0,
        riderNetAmount: 0,
        feeRatePct: 0,
        balanceBefore: 0,
        balanceAfter: 0,
        status: 'pending_validation',
        sourceRef: `webhooks/${eventId}`,
        idempotencyKey: eventId,
        actorUid: 'payment_provider_webhook',
      },
      wallet: null,
    };
  }

  const reviewRes = await reviewTopupTransaction(
    store,
    {
      uid: 'payment_provider_webhook',
      email: 'webhook@pagos.motomandados.app',
      emailVerified: true,
      isAdmin: true,
    },
    {
      topupId,
      action: normalizedStatus === 'rejected' ? 'reject' : 'approve',
      reviewNote:
        String(parsed.note ?? parsed.nota ?? '').trim() ||
        'Confirmado vía webhook verificado',
      externalProviderRef,
      allowSelfForSystemWebhook: true,
    }
  );

  await store.runTransaction(async (tx) => {
    const nowVal = tx.now();
    const providerRaw = String(parsed.provider || 'generic').trim().toLowerCase();
    const provider = ['banpro', 'lafise', 'bac', 'card_gateway'].includes(providerRaw)
      ? providerRaw
      : 'generic';
    const receipt: Record<string, unknown> = {
      eventId,
      ...(transactionId ? { transactionId } : {}),
      provider,
      topupId: reviewRes.topup.id,
      uid: reviewRes.topup.uid,
      status: normalizedStatus,
      outcome: reviewRes.alreadyProcessed
        ? 'idempotent_duplicate'
        : normalizedStatus === 'approved'
          ? 'credited'
          : 'rejected',
      amount: roundMoney(reviewRes.topup.amount),
      currency,
      externalProviderRef,
      ledgerEntryId: reviewRes.ledgerEntry.id,
      signatureVerified: true,
      receivedAt: nowVal,
    };
    tx.setDoc('paymentWebhookEvents', eventId, receipt);
    if (txLockId && txLockId !== eventId) {
      tx.setDoc('paymentWebhookEvents', txLockId, { ...receipt, eventId: txLockId });
    }
  });

  return {
    ...reviewRes,
    eventId,
    ...(transactionId ? { transactionId } : {}),
  };
}

// ============================================================================
// 6. Privacy-Scoped Ledger Query & Reporting
// ============================================================================

export async function queryFinancialLedger(
  store: FinanceDataStore,
  caller: FinanceCaller,
  filters: {
    riderUid?: string;
    operationType?: FinancialOperationType;
    fromMs?: number;
    toMs?: number;
  }
): Promise<{
  entries: FinancialLedgerEntry[];
  summary: {
    totalGross: number;
    totalPlatformFee: number;
    totalRiderNet: number;
    totalTopupsCredited: number;
    totalCommissionPending: number;
    pendingTopupsAmount: number;
    pendingTopupsCount: number;
    rejectedTopupsCount: number;
    tripCount: number;
  };
}> {
  if (!caller.isAdmin && filters.riderUid && filters.riderUid !== caller.uid) {
    throw new FinanceHttpError(
      403,
      'FORBIDDEN_FINANCIAL_ACCESS',
      'No puedes consultar información financiera privada de otro usuario.'
    );
  }

  const targetUid = caller.isAdmin ? filters.riderUid || undefined : caller.uid;
  const rawDocs = await store.listCollection(
    'financialLedger',
    targetUid ? [{ field: 'uid', op: '==', value: targetUid }] : undefined
  );

  const entries = rawDocs
    .map((d) => ({ id: d.id, ...(d.data as Omit<FinancialLedgerEntry, 'id'>) }))
    .filter((entry) => {
      if (filters.operationType && entry.operationType !== filters.operationType) {
        return false;
      }
      const ms = toTimestampMs(entry.createdAt);
      if (typeof filters.fromMs === 'number' && filters.fromMs > 0 && ms < filters.fromMs) {
        return false;
      }
      if (typeof filters.toMs === 'number' && filters.toMs > 0 && ms > filters.toMs) {
        return false;
      }
      return true;
    })
    .sort((a, b) => toTimestampMs(b.createdAt) - toTimestampMs(a.createdAt));

  let totalGross = 0;
  let totalPlatformFee = 0;
  let totalRiderNet = 0;
  let totalTopupsCredited = 0;
  let totalCommissionPending = 0;
  let tripCount = 0;

  for (const e of entries) {
    if (e.operationType === 'trip_settlement' && e.status === 'confirmed') {
      totalGross += Number(e.grossAmount || 0);
      totalPlatformFee += Number(e.platformFee || 0);
      totalRiderNet += Number(e.riderNetAmount || 0);
      totalCommissionPending += Number(e.commissionPending || 0);
      tripCount += 1;
    } else if (e.operationType === 'topup_credit' && e.status === 'confirmed') {
      totalTopupsCredited += Number(e.grossAmount || 0);
    }
  }

  const topupDocs = await store.listCollection(
    'topups',
    targetUid ? [{ field: 'uid', op: '==', value: targetUid }] : undefined
  );
  const topupsInRange = topupDocs.filter((doc) => {
    const createdAt = toTimestampMs(doc.data.createdAt);
    if (typeof filters.fromMs === 'number' && filters.fromMs > 0 && createdAt < filters.fromMs) return false;
    if (typeof filters.toMs === 'number' && filters.toMs > 0 && createdAt > filters.toMs) return false;
    return true;
  });
  const pendingTopups = topupsInRange.filter((doc) => doc.data.status === 'pending');
  const rejectedTopupsCount = topupsInRange.filter((doc) => doc.data.status === 'rejected').length;
  const pendingTopupsAmount = pendingTopups.reduce(
    (sum, doc) => sum + Number(doc.data.amount || 0),
    0
  );

  return {
    entries,
    summary: {
      totalGross: roundMoney(totalGross),
      totalPlatformFee: roundMoney(totalPlatformFee),
      totalRiderNet: roundMoney(totalRiderNet),
      totalTopupsCredited: roundMoney(totalTopupsCredited),
      totalCommissionPending: roundMoney(totalCommissionPending),
      pendingTopupsAmount: roundMoney(pendingTopupsAmount),
      pendingTopupsCount: pendingTopups.length,
      rejectedTopupsCount,
      tripCount,
    },
  };
}

// ============================================================================
// Store Implementations: Admin SDK, Admin Bearer REST Fallback, and InMemory
// ============================================================================

export class FirestoreSdkFinanceStore implements FinanceDataStore {
  async runTransaction<T>(fn: (tx: FinanceStoreTransaction) => Promise<T>): Promise<T> {
    const db = getAdminFirestore();
    return db.runTransaction(async (firestoreTx) => {
      const writes: Array<() => void> = [];
      const txNow = Timestamp.now();

      const adapter: FinanceStoreTransaction = {
        now: () => txNow,
        nowMs: () => txNow.toMillis(),
        async getDoc<D = Record<string, unknown>>(collection: CollectionName, id: string) {
          const snap = await firestoreTx.get(db.collection(collection).doc(id));
          return {
            exists: snap.exists,
            data: snap.exists ? (snap.data() as D) : null,
          };
        },
        setDoc(collection, id, data) {
          const ref = db.collection(collection).doc(id);
          writes.push(() => firestoreTx.set(ref, data));
        },
        updateDoc(collection, id, patch) {
          const ref = db.collection(collection).doc(id);
          writes.push(() => firestoreTx.update(ref, patch));
        },
      };

      const result = await fn(adapter);
      for (const apply of writes) apply();
      return result;
    });
  }

  async listCollection(
    collection: CollectionName,
    filters?: Array<{ field: string; op: '=='; value: unknown }>
  ) {
    const db = getAdminFirestore();
    let ref: FirebaseFirestore.Query = db.collection(collection);
    if (filters) {
      for (const f of filters) {
        ref = ref.where(f.field, f.op, f.value);
      }
    }
    const snap = await ref.get();
    return snap.docs.map((d) => ({
      id: d.id,
      data: d.data() as Record<string, unknown>,
    }));
  }
}

// Firestore REST API encoding/decoding for Admin Firebase ID Token atomic :commit fallback
type FirestoreRestValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }
  | { timestampValue: string }
  | { nullValue: null }
  | { arrayValue: { values?: FirestoreRestValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreRestValue> } };

function decodeRestValue(val: FirestoreRestValue): unknown {
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return val.booleanValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) {
    return (val.arrayValue.values || []).map(decodeRestValue);
  }
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields || {})) {
      out[k] = decodeRestValue(v);
    }
    return out;
  }
  return null;
}

function encodeRestValue(val: unknown): FirestoreRestValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (val instanceof Timestamp) return { timestampValue: val.toDate().toISOString() };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(val)) {
      return { timestampValue: val };
    }
    return { stringValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(encodeRestValue) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreRestValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        fields[k] = encodeRestValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export class FirestoreRestAdminFinanceStore implements FinanceDataStore {
  private bearerToken: string;
  private dbRoot: string;

  constructor(bearerToken: string) {
    this.bearerToken = bearerToken;
    this.dbRoot = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      FIREBASE_CONFIG.projectId
    )}/databases/${encodeURIComponent(FIREBASE_CONFIG.firestoreDatabaseId)}`;
  }

  private docPath(collection: CollectionName, id: string): string {
    return `projects/${FIREBASE_CONFIG.projectId}/databases/${FIREBASE_CONFIG.firestoreDatabaseId}/documents/${collection}/${id}`;
  }

  async runTransaction<T>(fn: (tx: FinanceStoreTransaction) => Promise<T>): Promise<T> {
    const readUpdateTimes = new Map<string, string | null>();
    const pendingWrites: Array<{
      kind: 'set' | 'update';
      collection: CollectionName;
      id: string;
      data: Record<string, unknown>;
    }> = [];
    const nowIso = new Date().toISOString();
    const nowMsVal = Date.now();

    const adapter: FinanceStoreTransaction = {
      now: () => nowIso,
      nowMs: () => nowMsVal,
      getDoc: async <D = Record<string, unknown>>(collection: CollectionName, id: string) => {
        const res = await fetch(
          `${this.dbRoot}/documents/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
          { headers: { Authorization: `Bearer ${this.bearerToken}` } }
        );
        if (res.status === 404) {
          readUpdateTimes.set(`${collection}/${id}`, null);
          return { exists: false, data: null };
        }
        if (!res.ok) {
          const text = await res.text();
          throw new FinanceHttpError(
            res.status,
            'FIRESTORE_REST_READ_ERROR',
            `Error leyendo Firestore (${res.status}): ${text}`
          );
        }
        const docJson = (await res.json()) as {
          updateTime?: string;
          fields?: Record<string, FirestoreRestValue>;
        };
        readUpdateTimes.set(`${collection}/${id}`, docJson.updateTime || null);
        const decoded: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(docJson.fields || {})) {
          decoded[k] = decodeRestValue(v);
        }
        return {
          exists: true,
          data: decoded as D,
          versionTag: docJson.updateTime,
        };
      },
      setDoc: (collection, id, data) => {
        pendingWrites.push({ kind: 'set', collection, id, data });
      },
      updateDoc: (collection, id, patch) => {
        pendingWrites.push({ kind: 'update', collection, id, data: patch });
      },
    };

    const result = await fn(adapter);
    if (pendingWrites.length === 0) return result;

    const writes = pendingWrites.map((w) => {
      const name = this.docPath(w.collection, w.id);
      const readTime = readUpdateTimes.get(`${w.collection}/${w.id}`);
      const fields: Record<string, FirestoreRestValue> = {};
      const fieldTransforms: Array<{ fieldPath: string; setToServerValue: 'REQUEST_TIME' }> = [];

      for (const [k, v] of Object.entries(w.data)) {
        if (v === nowIso) {
          fieldTransforms.push({ fieldPath: k, setToServerValue: 'REQUEST_TIME' });
        } else if (v !== undefined) {
          fields[k] = encodeRestValue(v);
        }
      }

      const writeObj: Record<string, unknown> = {
        update: { name, fields },
      };
      if (w.kind === 'update') {
        writeObj.updateMask = { fieldPaths: Object.keys(fields) };
        if (readTime) {
          writeObj.currentDocument = { updateTime: readTime };
        } else {
          writeObj.currentDocument = { exists: true };
        }
      } else if (readTime === null) {
        writeObj.currentDocument = { exists: false };
      } else if (readTime) {
        writeObj.currentDocument = { updateTime: readTime };
      }

      if (fieldTransforms.length > 0) {
        writeObj.updateTransforms = fieldTransforms;
      }
      return writeObj;
    });

    const commitRes = await fetch(`${this.dbRoot}/documents:commit`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.bearerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ writes }),
    });

    if (!commitRes.ok) {
      const errText = await commitRes.text();
      throw new FinanceHttpError(
        commitRes.status === 409 ? 409 : commitRes.status,
        'FIRESTORE_REST_COMMIT_ERROR',
        `Error al confirmar transacción en Firestore: ${errText}`
      );
    }

    return result;
  }

  async listCollection(
    collection: CollectionName,
    filters?: Array<{ field: string; op: '=='; value: unknown }>
  ) {
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId: collection }],
    };
    if (filters && filters.length > 0) {
      const fieldFilters = filters.map((f) => ({
        fieldFilter: {
          field: { fieldPath: f.field },
          op: 'EQUAL',
          value: encodeRestValue(f.value),
        },
      }));
      structuredQuery.where =
        fieldFilters.length === 1
          ? fieldFilters[0]
          : { compositeFilter: { op: 'AND', filters: fieldFilters } };
    }

    const res = await fetch(`${this.dbRoot}/documents:runQuery`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.bearerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ structuredQuery }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new FinanceHttpError(
        res.status,
        'FIRESTORE_REST_QUERY_ERROR',
        `Error consultando Firestore: ${errText}`
      );
    }

    const rows = (await res.json()) as Array<{
      document?: { name: string; fields?: Record<string, FirestoreRestValue> };
    }>;
    const items: Array<{ id: string; data: Record<string, unknown> }> = [];
    for (const row of rows) {
      if (!row.document) continue;
      const id = row.document.name.split('/').pop() || '';
      const decoded: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row.document.fields || {})) {
        decoded[k] = decodeRestValue(v);
      }
      items.push({ id, data: decoded });
    }
    return items;
  }
}

export class InMemoryFinanceStore implements FinanceDataStore {
  private collections = new Map<CollectionName, Map<string, Record<string, unknown>>>();
  private lock: Promise<void> = Promise.resolve();
  private clockMs: number;

  constructor(initialNowMs = Date.now()) {
    this.clockMs = initialNowMs;
  }

  seed(collection: CollectionName, id: string, data: Record<string, unknown>) {
    let col = this.collections.get(collection);
    if (!col) {
      col = new Map();
      this.collections.set(collection, col);
    }
    col.set(id, structuredClone(data));
  }

  peek<T = Record<string, unknown>>(collection: CollectionName, id: string): T | null {
    const doc = this.collections.get(collection)?.get(id);
    return doc ? (structuredClone(doc) as T) : null;
  }

  setClockMs(ms: number) {
    this.clockMs = ms;
  }

  async runTransaction<T>(fn: (tx: FinanceStoreTransaction) => Promise<T>): Promise<T> {
    // True serialized isolation queue so concurrent calls see post-commit state
    let release!: () => void;
    const prev = this.lock;
    this.lock = new Promise<void>((res) => {
      release = res;
    });
    await prev;

    try {
      const staged = new Map<CollectionName, Map<string, Record<string, unknown>>>();
      const ops: Array<() => void> = [];
      const currentMs = this.clockMs;

      const tx: FinanceStoreTransaction = {
        now: () => currentMs,
        nowMs: () => currentMs,
        getDoc: async <D = Record<string, unknown>>(collection: CollectionName, id: string) => {
          const stagedCol = staged.get(collection);
          if (stagedCol?.has(id)) {
            return { exists: true, data: structuredClone(stagedCol.get(id)) as D };
          }
          const base = this.collections.get(collection)?.get(id);
          return {
            exists: Boolean(base),
            data: base ? (structuredClone(base) as D) : null,
          };
        },
        setDoc: (collection, id, data) => {
          const clone = structuredClone(data);
          let stagedCol = staged.get(collection);
          if (!stagedCol) {
            stagedCol = new Map();
            staged.set(collection, stagedCol);
          }
          stagedCol.set(id, clone);
          ops.push(() => this.seed(collection, id, clone));
        },
        updateDoc: (collection, id, patch) => {
          const existing =
            staged.get(collection)?.get(id) ||
            this.collections.get(collection)?.get(id) ||
            {};
          const merged = { ...structuredClone(existing), ...structuredClone(patch) };
          let stagedCol = staged.get(collection);
          if (!stagedCol) {
            stagedCol = new Map();
            staged.set(collection, stagedCol);
          }
          stagedCol.set(id, merged);
          ops.push(() => this.seed(collection, id, merged));
        },
      };

      const res = await fn(tx);
      for (const apply of ops) apply();
      return res;
    } finally {
      release();
    }
  }

  async listCollection(
    collection: CollectionName,
    filters?: Array<{ field: string; op: '=='; value: unknown }>
  ) {
    const col = this.collections.get(collection);
    if (!col) return [];
    const results: Array<{ id: string; data: Record<string, unknown> }> = [];
    for (const [id, doc] of col.entries()) {
      if (filters && !filters.every((f) => doc[f.field] === f.value)) {
        continue;
      }
      results.push({ id, data: structuredClone(doc) });
    }
    return results;
  }
}

export function createFinanceStoreForCaller(caller?: FinanceCaller): FinanceDataStore {
  if (hasAdminSdkWriteAccess()) {
    return new FirestoreSdkFinanceStore();
  }
  if (caller?.isAdmin && caller.rawToken) {
    return new FirestoreRestAdminFinanceStore(caller.rawToken);
  }
  throw new FinanceHttpError(
    503,
    'ADMIN_CREDENTIALS_NOT_CONFIGURED',
    'El servidor requiere FIREBASE_SERVICE_ACCOUNT_KEY o desplegar Cloud Functions en el proyecto trim-scarab-mdx1j para ejecutar transacciones financieras seguras.'
  );
}
