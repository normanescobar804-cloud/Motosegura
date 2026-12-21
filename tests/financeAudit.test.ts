import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  claimRewardTransaction,
  createTopupRequestTransaction,
  FinanceCaller,
  FinanceHttpError,
  handlePaymentProviderWebhook,
  InMemoryFinanceStore,
  queryFinancialLedger,
  reviewTopupTransaction,
  settleDeliveryTransaction,
  updateDeliveryFareTransaction,
} from '../server/financeService';
import { enqueueOfflineMutation, listOfflineQueue } from '../src/utils/offlineSync';
import {
  computeWebhookSignature,
  extractWebhookSignature,
  parsePaymentWebhookPayload,
  verifyHmacSha256Signature,
  verifyWebhookTimestamp,
  WebhookHttpError,
} from '../functions/src/webhookSecurity';
import {
  processPaymentWebhookEvent,
  WebhookFirestoreAdapter,
} from '../functions/src/paymentWebhookProcessor';
import type { Delivery, RiderProfile, TariffSettings, Wallet } from '../src/types';

const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');
const RULES_TEXT = fs.readFileSync(RULES_PATH, 'utf8');

function makeTariffs(platformFeePct = 3): TariffSettings {
  return {
    baseFare: 35,
    perKmRate: 15,
    urgentMultiplier: 1.35,
    expressFixedSurcharge: 20,
    platformFeePct,
    currency: 'NIO',
    updatedBy: 'admin_1',
    updatedAt: Date.now(),
  };
}

function makeRider(uid: string, overrides: Partial<RiderProfile> = {}): RiderProfile {
  return {
    uid,
    displayName: 'Carlos Conductor',
    motoName: 'Moto Flash 01',
    motoModel: 'Honda XR150',
    motoPlate: 'M-10492',
    motoColor: '#EA580C',
    departmentId: 'dept_centro',
    departmentName: 'Managua Centro',
    role: 'rider',
    status: 'available',
    verificationStatus: 'approved',
    completedCount: 0,
    onTimeRate: 100,
    totalKm: 0,
    rating: 5,
    ratingCount: 0,
    lat: 12.1364,
    lng: -86.2514,
    heading: 0,
    speedKmh: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeWallet(uid: string, overrides: Partial<Wallet> = {}): Wallet {
  return {
    uid,
    balance: 500,
    totalTopups: 500,
    totalEarned: 0,
    totalFeesDeducted: 0,
    pendingFees: 0,
    freeTripsBalance: 0,
    freeTripsEarned: 0,
    freeTripsUsed: 0,
    xpPoints: 0,
    currentRank: 'bronce',
    claimedRewardIds: [],
    currency: 'NIO',
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeDelivery(
  id: string,
  driverUid: string,
  clientUid: string,
  overrides: Partial<Delivery> = {}
): Delivery {
  return {
    id,
    createdByUid: clientUid,
    assignedRiderUid: driverUid,
    assignedRiderName: 'Carlos Conductor',
    assignedMotoName: 'Moto Flash 01',
    title: 'Envío de prueba Managua',
    serviceCategory: 'delivery',
    serviceType: 'standard',
    isUrgent: false,
    departmentId: 'dept_centro',
    departmentName: 'Managua Centro',
    merchantName: '',
    cashOnDelivery: 0,
    pickupAddress: 'Metrocentro Managua',
    pickupLat: 12.127,
    pickupLng: -86.265,
    dropoffAddress: 'Galerías Santo Domingo',
    dropoffLat: 12.104,
    dropoffLng: -86.248,
    customerName: 'Cliente Prueba',
    notes: '',
    distanceKm: 5,
    estimatedMinutes: 14,
    stopOrder: 1,
    baseFare: 35,
    distanceFare: 75,
    urgentSurcharge: 0,
    totalFare: 200,
    riderEarnings: 194,
    platformFee: 6,
    feeRatePct: 3,
    rated: false,
    status: 'picked_up',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

const DRIVER_CALLER: FinanceCaller = {
  uid: 'driver_1',
  email: 'driver1@motomandados.app',
  emailVerified: true,
  isAdmin: false,
};

const OTHER_USER_CALLER: FinanceCaller = {
  uid: 'user_2',
  email: 'user2@motomandados.app',
  emailVerified: true,
  isAdmin: false,
};

const ADMIN_CALLER: FinanceCaller = {
  uid: 'admin_1',
  email: 'admin@motomandados.app',
  emailVerified: true,
  isAdmin: true,
};

test('1. Viaje de C$200 genera exactamente C$6 de comisión (3%) y C$194 para el conductor', async () => {
  const store = new InMemoryFinanceStore(1700000000000);
  store.seed('settings', 'tariffs', makeTariffs(3) as unknown as Record<string, unknown>);
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 500 }) as unknown as Record<string, unknown>);
  store.seed('deliveries', 'del_200', makeDelivery('del_200', 'driver_1', 'client_1', { totalFare: 200 }) as unknown as Record<string, unknown>);

  const res = await settleDeliveryTransaction(store, DRIVER_CALLER, {
    deliveryId: 'del_200',
  });

  assert.equal(res.alreadySettled, false);
  assert.equal(res.delivery.totalFare, 200);
  assert.equal(res.delivery.platformFee, 6);
  assert.equal(res.delivery.commissionPaid, 6);
  assert.equal(res.delivery.commissionPending, 0);
  assert.equal(res.delivery.riderEarnings, 194);
  assert.equal(res.delivery.feeRatePct, 3);
  assert.equal(res.transaction.grossAmount, 200);
  assert.equal(res.transaction.platformFee, 6);
  assert.equal(res.transaction.commissionPaid, 6);
  assert.equal(res.transaction.commissionPending, 0);
  assert.equal(res.transaction.riderNetAmount, 194);
  assert.equal(res.ledgerEntry.grossAmount, 200);
  assert.equal(res.ledgerEntry.platformFee, 6);
  assert.equal(res.ledgerEntry.commissionPaid, 6);
  assert.equal(res.ledgerEntry.commissionPending, 0);
  assert.equal(res.ledgerEntry.riderNetAmount, 194);
  assert.equal(res.ledgerEntry.balanceBefore, 500);
  assert.equal(res.ledgerEntry.balanceAfter, 494);
  assert.equal(res.wallet.balance, 494);
  assert.equal(res.wallet.totalEarned, 194);
  assert.equal(res.wallet.totalFeesDeducted, 6);
  assert.equal(res.wallet.pendingFees, 0);
});

test('2. Un usuario no puede cambiar manualmente el porcentaje de comisión (tarifa autoritativa del servidor)', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('settings', 'tariffs', makeTariffs(3) as unknown as Record<string, unknown>);
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 300, freeTripsBalance: 0 }) as unknown as Record<string, unknown>);
  // Even if client-created delivery attempted to store feeRatePct: 0, platformFee: 0, riderEarnings: 200
  store.seed(
    'deliveries',
    'del_tampered_pct',
    makeDelivery('del_tampered_pct', 'driver_1', 'client_1', {
      totalFare: 200,
      feeRatePct: 0,
      platformFee: 0,
      riderEarnings: 200,
    }) as unknown as Record<string, unknown>
  );

  const res = await settleDeliveryTransaction(store, DRIVER_CALLER, {
    deliveryId: 'del_tampered_pct',
  });

  assert.equal(res.delivery.feeRatePct, 3);
  assert.equal(res.delivery.platformFee, 6);
  assert.equal(res.delivery.riderEarnings, 194);
  assert.equal(res.wallet.balance, 294);
});

test('3. Un conductor no puede aumentar sus ganancias ni editar tarifas tras recoger o entregar', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('settings', 'tariffs', makeTariffs(3) as unknown as Record<string, unknown>);
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 300 }) as unknown as Record<string, unknown>);
  store.seed(
    'deliveries',
    'del_inflate',
    makeDelivery('del_inflate', 'driver_1', 'client_1', {
      status: 'assigned',
      totalFare: 200,
      platformFee: 0,
      riderEarnings: 500, // tampered attempt
    }) as unknown as Record<string, unknown>
  );

  // Fare update before pickup recalculates strictly using 3%
  const updated = await updateDeliveryFareTransaction(store, DRIVER_CALLER, {
    deliveryId: 'del_inflate',
    newTotalFare: 400,
  });
  assert.equal(updated.totalFare, 400);
  assert.equal(updated.platformFee, 12);
  assert.equal(updated.riderEarnings, 388);

  // Move to picked_up and confirm driver cannot inflate fare afterward
  store.seed('deliveries', 'del_inflate', {
    ...(updated as unknown as Record<string, unknown>),
    status: 'picked_up',
  });
  await assert.rejects(
    () =>
      updateDeliveryFareTransaction(store, DRIVER_CALLER, {
        deliveryId: 'del_inflate',
        newTotalFare: 1000,
      }),
    (err: unknown) =>
      err instanceof FinanceHttpError &&
      err.statusCode === 409 &&
      err.code === 'FARE_LOCKED_AFTER_PICKUP'
  );
});

test('4. Un cliente no puede modificar el saldo de una billetera (reglas Firestore + backend)', async () => {
  // Backend rejects non-admin attempting to approve/credit a wallet
  const store = new InMemoryFinanceStore();
  store.seed('wallets', 'user_2', makeWallet('user_2', { balance: 100 }) as unknown as Record<string, unknown>);
  const pendingTopup = await createTopupRequestTransaction(store, OTHER_USER_CALLER, {
    amount: 500,
    method: 'qr',
  });

  await assert.rejects(
    () =>
      reviewTopupTransaction(store, DRIVER_CALLER, {
        topupId: pendingTopup.id,
        action: 'approve',
      }),
    (err: unknown) =>
      err instanceof FinanceHttpError &&
      err.statusCode === 403 &&
      err.code === 'ADMIN_REQUIRED'
  );

  // Verify firestore.rules locks wallet create to balance == 0 and update to isAdmin()
  const walletsSection = RULES_TEXT.match(/match \/wallets\/\{walletId\}[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(walletsSection.includes('incoming().balance == 0'), 'Wallet create must enforce balance == 0');
  assert.ok(walletsSection.includes('allow update: if isAdmin()'), 'Wallet update must be admin/backend-only');
  assert.ok(walletsSection.includes('allow delete: if false;'), 'Wallet deletion must be forbidden');
});

test('5. Una recarga pendiente no incrementa el saldo', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 250 }) as unknown as Record<string, unknown>);

  const topup = await createTopupRequestTransaction(store, DRIVER_CALLER, {
    amount: 1000,
    method: 'bank_transfer',
    bankName: 'Banpro Nicaragua',
    accountHolder: 'Carlos Conductor',
    accountLast4: '4321',
    transferReference: 'NIC-991122',
  });

  assert.equal(topup.status, 'pending');
  const walletAfter = store.peek<Wallet>('wallets', 'driver_1');
  assert.equal(walletAfter?.balance, 250);
  assert.equal(walletAfter?.totalTopups, 500);
});

test('6. Una recarga aprobada solamente se acredita una vez con el monto original', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 200, totalTopups: 200 }) as unknown as Record<string, unknown>);

  const topup = await createTopupRequestTransaction(store, DRIVER_CALLER, {
    amount: 500,
    method: 'qr',
  });

  const firstApproval = await reviewTopupTransaction(store, ADMIN_CALLER, {
    topupId: topup.id,
    action: 'approve',
    reviewNote: 'Verificado en Banpro',
  });
  assert.equal(firstApproval.alreadyProcessed, false);
  assert.equal(firstApproval.wallet?.balance, 700);
  assert.equal(firstApproval.wallet?.totalTopups, 700);
  assert.equal(firstApproval.ledgerEntry.grossAmount, 500);

  // Second approval retry must be idempotent and MUST NOT credit again
  const secondApproval = await reviewTopupTransaction(store, ADMIN_CALLER, {
    topupId: topup.id,
    action: 'approve',
  });
  assert.equal(secondApproval.alreadyProcessed, true);
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.balance, 700);

  // Attempting to reject an already approved topup fails with 409
  await assert.rejects(
    () =>
      reviewTopupTransaction(store, ADMIN_CALLER, {
        topupId: topup.id,
        action: 'reject',
      }),
    (err: unknown) =>
      err instanceof FinanceHttpError &&
      err.statusCode === 409 &&
      err.code === 'TOPUP_ALREADY_FINALIZED'
  );
});

test('7. Un viaje no puede liquidarse dos veces (secuencial ni concurrente por doble clic)', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('settings', 'tariffs', makeTariffs(3) as unknown as Record<string, unknown>);
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 500 }) as unknown as Record<string, unknown>);
  store.seed('deliveries', 'del_dup', makeDelivery('del_dup', 'driver_1', 'client_1', { totalFare: 200 }) as unknown as Record<string, unknown>);

  // Concurrent double-click simulation
  const [r1, r2] = await Promise.all([
    settleDeliveryTransaction(store, DRIVER_CALLER, {
      deliveryId: 'del_dup',
      idempotencyKey: 'key_dup_1',
    }),
    settleDeliveryTransaction(store, DRIVER_CALLER, {
      deliveryId: 'del_dup',
      idempotencyKey: 'key_dup_1',
    }),
  ]);

  assert.equal(r1.alreadySettled, false);
  assert.equal(r2.alreadySettled, true);
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.balance, 494);
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.totalEarned, 194);
  assert.equal((await store.listCollection('transactions')).length, 1);
  assert.equal((await store.listCollection('financialLedger')).length, 1);

  // Legacy already-delivered trip without ledger stamp must reject with 409
  store.seed(
    'deliveries',
    'del_legacy_done',
    makeDelivery('del_legacy_done', 'driver_1', 'client_1', { status: 'delivered' }) as unknown as Record<string, unknown>
  );
  await assert.rejects(
    () => settleDeliveryTransaction(store, DRIVER_CALLER, { deliveryId: 'del_legacy_done' }),
    (err: unknown) =>
      err instanceof FinanceHttpError &&
      err.statusCode === 409 &&
      err.code === 'TRIP_ALREADY_COMPLETED'
  );
});

test('8. Un usuario o administrador no puede aprobar su propia recarga', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('riders', 'admin_1', makeRider('admin_1', { role: 'admin' }) as unknown as Record<string, unknown>);
  const adminOwnTopup = await createTopupRequestTransaction(store, ADMIN_CALLER, {
    amount: 300,
    method: 'qr',
  });

  await assert.rejects(
    () =>
      reviewTopupTransaction(store, ADMIN_CALLER, {
        topupId: adminOwnTopup.id,
        action: 'approve',
      }),
    (err: unknown) =>
      err instanceof FinanceHttpError &&
      err.statusCode === 403 &&
      err.code === 'SELF_APPROVAL_FORBIDDEN'
  );

  // Verify firestore.rules also blocks self-approval
  const topupsSection = RULES_TEXT.match(/match \/topups\/\{topupId\}[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(
    topupsSection.includes('incoming().uid != request.auth.uid'),
    'firestore.rules must block self-approval on topups'
  );
});

test('9. Un usuario no puede consultar información financiera privada de otro usuario', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('settings', 'tariffs', makeTariffs(3) as unknown as Record<string, unknown>);
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 500 }) as unknown as Record<string, unknown>);
  store.seed('deliveries', 'del_priv', makeDelivery('del_priv', 'driver_1', 'client_1') as unknown as Record<string, unknown>);

  await settleDeliveryTransaction(store, DRIVER_CALLER, { deliveryId: 'del_priv' });

  // user_2 requesting driver_1 ledger gets 403
  await assert.rejects(
    () => queryFinancialLedger(store, OTHER_USER_CALLER, { riderUid: 'driver_1' }),
    (err: unknown) =>
      err instanceof FinanceHttpError &&
      err.statusCode === 403 &&
      err.code === 'FORBIDDEN_FINANCIAL_ACCESS'
  );

  // user_2 querying without filter only receives their own empty slice
  const ownSlice = await queryFinancialLedger(store, OTHER_USER_CALLER, {});
  assert.equal(ownSlice.entries.length, 0);

  // Admin can query driver_1
  const adminView = await queryFinancialLedger(store, ADMIN_CALLER, { riderUid: 'driver_1' });
  assert.equal(adminView.entries.length, 1);
  assert.equal(adminView.summary.totalGross, 200);
});

test('10. Ni usuarios ni administradores pueden alterar o eliminar registros históricos contables', async () => {
  const txSection = RULES_TEXT.match(/match \/transactions\/\{transactionId\}[\s\S]*?\n    \}/)?.[0] || '';
  const ledgerSection = RULES_TEXT.match(/match \/financialLedger\/\{entryId\}[\s\S]*?\n    \}/)?.[0] || '';

  assert.ok(
    txSection.includes('allow create: if isServiceAccountOrAdminClaim()'),
    'transactions create must be restricted to serviceAccount role or verified admin claims'
  );
  assert.ok(
    ledgerSection.includes('allow create: if isServiceAccountOrAdminClaim()'),
    'financialLedger create must be restricted to serviceAccount role or verified admin claims'
  );
  assert.ok(
    txSection.includes('allow update, delete: if false;'),
    'transactions must forbid update and delete even for admins'
  );
  assert.ok(
    ledgerSection.includes('allow update, delete: if false;'),
    'financialLedger must forbid update and delete even for admins'
  );
  assert.ok(
    RULES_TEXT.includes("request.auth.token.get('role', '') == 'serviceAccount'"),
    'firestore.rules must support serviceAccount role for Cloud Functions'
  );
  assert.ok(
    RULES_TEXT.includes("request.auth.token.get('admin', false) == true"),
    'isAdmin() must recognize Firebase Auth admin custom claims'
  );
});

test('11. Operación sin conexión queda pendiente de validación sin alterar saldo ni duplicar al reconectar', async () => {
  // Provide minimal localStorage shim in Node to test offlineSync queue behavior directly
  const memStorage = new Map<string, string>();
  (globalThis as unknown as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        memStorage.set(k, v);
      },
      removeItem: (k: string) => {
        memStorage.delete(k);
      },
    },
  };

  const store = new InMemoryFinanceStore();
  store.seed('settings', 'tariffs', makeTariffs(3) as unknown as Record<string, unknown>);
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 500 }) as unknown as Record<string, unknown>);
  const offlineDelivery = makeDelivery('del_off_1', 'driver_1', 'client_1', { totalFare: 200 });
  store.seed('deliveries', 'del_off_1', offlineDelivery as unknown as Record<string, unknown>);

  // Offline completion enqueues pending_validation without touching backend wallet or ledger
  await enqueueOfflineMutation({
    id: 'q_off_1',
    uid: 'driver_1',
    kind: 'advance_delivery',
    createdAt: Date.now(),
    idempotencyKey: 'settle_del_off_1',
    syncStatus: 'pending_validation',
    payload: {
      delivery: { ...offlineDelivery, status: 'delivered', settlementStatus: 'pending_offline' },
      nextStatus: 'delivered',
    },
  });

  const queued = await listOfflineQueue('driver_1');
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, 'advance_delivery');
  assert.equal((queued[0] as Extract<(typeof queued)[number], { kind: 'advance_delivery' }>).syncStatus, 'pending_validation');

  // While offline: wallet and ledger remain untouched
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.balance, 500);
  assert.equal((await store.listCollection('financialLedger')).length, 0);

  // Simulated reconnect flush executed twice (retry after dropped ACK)
  const item = queued[0] as Extract<(typeof queued)[number], { kind: 'advance_delivery' }>;
  const sync1 = await settleDeliveryTransaction(store, DRIVER_CALLER, {
    deliveryId: item.payload.delivery.id,
    idempotencyKey: item.idempotencyKey,
  });
  const sync2 = await settleDeliveryTransaction(store, DRIVER_CALLER, {
    deliveryId: item.payload.delivery.id,
    idempotencyKey: item.idempotencyKey,
  });

  assert.equal(sync1.alreadySettled, false);
  assert.equal(sync2.alreadySettled, true);
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.balance, 494);
  assert.equal((await store.listCollection('financialLedger')).length, 1);

  delete (globalThis as unknown as { window?: unknown }).window;
});

test('12. Beneficios de viajes gratuitos no pueden reclamarse sin mérito ni usarse fraudulentamente con saldo 0', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('settings', 'tariffs', makeTariffs(3) as unknown as Record<string, unknown>);
  store.seed('riders', 'driver_1', makeRider('driver_1', { completedCount: 0, totalKm: 0, rating: 4.5, ratingCount: 0 }) as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 400, freeTripsBalance: 0 }) as unknown as Record<string, unknown>);

  // Cannot claim reward without meeting criteria (0 trips completed)
  await assert.rejects(
    () =>
      claimRewardTransaction(store, DRIVER_CALLER, {
        rewardId: 'ach_primer_viaje',
      }),
    (err: unknown) =>
      err instanceof FinanceHttpError &&
      err.statusCode === 403 &&
      err.code === 'REWARD_NOT_UNLOCKED'
  );

  // Even if delivery says usedFreeTrip: true, server ignores it when wallet.freeTripsBalance === 0
  store.seed(
    'deliveries',
    'del_fake_free',
    makeDelivery('del_fake_free', 'driver_1', 'client_1', {
      totalFare: 200,
      usedFreeTrip: true,
    }) as unknown as Record<string, unknown>
  );
  const fraudAttempt = await settleDeliveryTransaction(store, DRIVER_CALLER, {
    deliveryId: 'del_fake_free',
  });
  assert.equal(fraudAttempt.delivery.usedFreeTrip, false);
  assert.equal(fraudAttempt.delivery.platformFee, 6);
  assert.equal(fraudAttempt.wallet.balance, 394);

  // After 1 verified completed trip (above), ach_primer_viaje (+2 Viajes Gratis) is legitimately unlocked
  const claim = await claimRewardTransaction(store, DRIVER_CALLER, {
    rewardId: 'ach_primer_viaje',
  });
  assert.equal(claim.freeTripsAdded, 2);
  assert.equal(claim.wallet.freeTripsBalance, 2);

  // Double claim rejected
  await assert.rejects(
    () => claimRewardTransaction(store, DRIVER_CALLER, { rewardId: 'ach_primer_viaje' }),
    (err: unknown) =>
      err instanceof FinanceHttpError &&
      err.statusCode === 409 &&
      err.code === 'REWARD_ALREADY_CLAIMED'
  );

  // Next delivery legitimately uses 1 free trip (0% commission) and consumes balance from 2 to 1
  store.seed('deliveries', 'del_real_free', makeDelivery('del_real_free', 'driver_1', 'client_1', { totalFare: 200 }) as unknown as Record<string, unknown>);
  const realFree = await settleDeliveryTransaction(store, DRIVER_CALLER, {
    deliveryId: 'del_real_free',
  });
  assert.equal(realFree.delivery.usedFreeTrip, true);
  assert.equal(realFree.delivery.platformFee, 0);
  assert.equal(realFree.delivery.riderEarnings, 200);
  assert.equal(realFree.wallet.freeTripsBalance, 1);
  assert.equal(realFree.wallet.freeTripsUsed, 1);
  assert.equal(realFree.wallet.balance, 394);
});

test('13. Webhook HMAC-SHA256 de pasarela falla cerrado sin secreto/firma válida y valida montos', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 100 }) as unknown as Record<string, unknown>);
  const topup = await createTopupRequestTransaction(store, DRIVER_CALLER, {
    amount: 250,
    method: 'qr',
  });

  const payload = JSON.stringify({
    topupId: topup.id,
    status: 'approved',
    amount: 250,
    externalProviderRef: 'PSP-88219',
  });
  const secret = 'test_webhook_secret_key';
  const validSig = crypto.createHmac('sha256', secret).update(payload).digest('hex');

  // Fails closed without secret
  await assert.rejects(
    () => handlePaymentProviderWebhook(store, payload, `sha256=${validSig}`, ''),
    (err: unknown) => err instanceof FinanceHttpError && err.statusCode === 503
  );

  // Fails with bad signature
  await assert.rejects(
    () => handlePaymentProviderWebhook(store, payload, 'sha256=deadbeef', secret),
    (err: unknown) => err instanceof FinanceHttpError && err.statusCode === 401
  );

  // Succeeds with valid HMAC signature and credits once
  const ok = await handlePaymentProviderWebhook(store, payload, `sha256=${validSig}`, secret);
  assert.equal(ok.alreadyProcessed, false);
  assert.equal(ok.wallet?.balance, 350);
  assert.equal(ok.topup.externalProviderRef, 'PSP-88219');
});

test('14. Cloud Functions webhookSecurity valida HMAC-SHA256, anti-replay timestamp y payload estricto', () => {
  const secret = 'cf_webhook_super_secret_32bytes';
  const rawBody = JSON.stringify({
    eventId: 'evt_banpro_001',
    provider: 'banpro',
    topupId: 'top_cf_101',
    status: 'approved',
    amount: 500,
    currency: 'NIO',
    externalProviderRef: 'BP-NI-9001',
  });

  const validSig = computeWebhookSignature(rawBody, secret);
  const extractedHubSig = extractWebhookSignature({
    'x-hub-signature-256': `sha256=${validSig}`,
    'x-payment-signature': 'sha256=deadbeef',
  });
  assert.equal(extractedHubSig, `sha256=${validSig}`);
  assert.equal(verifyHmacSha256Signature(rawBody, extractedHubSig, secret), true);
  assert.equal(verifyHmacSha256Signature(rawBody, validSig.toUpperCase(), secret), true);
  assert.equal(verifyHmacSha256Signature(rawBody, `sha256=${validSig}`, ''), false);
  assert.equal(verifyHmacSha256Signature(rawBody, 'sha256=not_valid_hex', secret), false);
  assert.equal(verifyHmacSha256Signature(`${rawBody} `, `sha256=${validSig}`, secret), false);

  const nowSec = 1_760_000_000;
  assert.equal(verifyWebhookTimestamp(String(nowSec - 60), 300, nowSec), true);
  assert.equal(verifyWebhookTimestamp(String(nowSec - 600), 300, nowSec), false);
  assert.equal(verifyWebhookTimestamp('invalid-ts', 300, nowSec), false);

  const parsed = parsePaymentWebhookPayload(rawBody);
  assert.equal(parsed.eventId, 'evt_banpro_001');
  assert.equal(parsed.provider, 'banpro');
  assert.equal(parsed.topupId, 'top_cf_101');
  assert.equal(parsed.status, 'approved');
  assert.equal(parsed.amount, 500);
  assert.equal(parsed.currency, 'NIO');

  assert.throws(
    () => parsePaymentWebhookPayload(JSON.stringify({ topupId: 'top_1', status: 'approved', currency: 'USD' })),
    (err: unknown) => err instanceof WebhookHttpError && err.code === 'UNSUPPORTED_WEBHOOK_CURRENCY'
  );
});

test('15. Cloud Functions paymentWebhookProcessor acredita recarga una sola vez e inmortaliza paymentWebhookEvents', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 150, totalTopups: 150 }) as unknown as Record<string, unknown>);

  const pendingTopup = await createTopupRequestTransaction(store, DRIVER_CALLER, {
    amount: 500,
    method: 'bank_transfer',
    bankName: 'LAFISE Bancentro',
    transferReference: 'LF-77412',
  });

  const adapter: WebhookFirestoreAdapter = {
    runTransaction: (fn) =>
      store.runTransaction((tx) =>
        fn({
          now: () => tx.now(),
          nowMs: () => tx.nowMs(),
          getDoc: (collection, id) =>
            tx.getDoc(collection as Parameters<typeof tx.getDoc>[0], id),
          setDoc: (collection, id, data) =>
            tx.setDoc(collection as Parameters<typeof tx.setDoc>[0], id, data),
          updateDoc: (collection, id, patch) =>
            tx.updateDoc(collection as Parameters<typeof tx.updateDoc>[0], id, patch),
        })
      ),
  };

  // Mismatched amount rejected before crediting
  await assert.rejects(
    () =>
      processPaymentWebhookEvent(
        adapter,
        parsePaymentWebhookPayload(
          JSON.stringify({
            eventId: 'evt_bad_amt',
            provider: 'lafise',
            topupId: pendingTopup.id,
            status: 'approved',
            amount: 999,
            currency: 'NIO',
          })
        )
      ),
    (err: unknown) =>
      err instanceof WebhookHttpError &&
      err.statusCode === 400 &&
      err.code === 'TOPUP_AMOUNT_MISMATCH'
  );

  // Valid approval webhook credits once and stamps paymentWebhookEvents + financialLedger
  const validEvent = parsePaymentWebhookPayload(
    JSON.stringify({
      eventId: 'evt_lafise_500',
      provider: 'lafise',
      topupId: pendingTopup.id,
      status: 'approved',
      amount: 500,
      currency: 'NIO',
      externalProviderRef: 'LF-CONF-500',
    })
  );

  const first = await processPaymentWebhookEvent(adapter, validEvent);
  assert.equal(first.alreadyProcessed, false);
  assert.equal(first.walletCredited, true);
  assert.equal(first.balanceBefore, 150);
  assert.equal(first.balanceAfter, 650);
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.balance, 650);

  // Exact same eventId replayed (or new eventId on same topup) never credits twice
  const replay = await processPaymentWebhookEvent(adapter, validEvent);
  assert.equal(replay.alreadyProcessed, true);
  assert.equal(replay.walletCredited, false);
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.balance, 650);

  const secondEventSameTopup = await processPaymentWebhookEvent(
    adapter,
    parsePaymentWebhookPayload(
      JSON.stringify({
        eventId: 'evt_lafise_500_retry2',
        provider: 'lafise',
        topupId: pendingTopup.id,
        status: 'approved',
        amount: 500,
        currency: 'NIO',
      })
    )
  );
  assert.equal(secondEventSameTopup.alreadyProcessed, true);
  assert.equal(secondEventSameTopup.walletCredited, false);
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.balance, 650);

  // Verify firestore.rules protects paymentWebhookEvents as immutable admin-only audit log
  const webhookSection =
    RULES_TEXT.match(/match \/paymentWebhookEvents\/\{eventId\}[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(webhookSection.includes('allow get, list: if isAdmin();'));
  assert.ok(webhookSection.includes('allow update, delete: if false;'));
});

test('16. Recarga por Billetera Móvil Banpro (banpro_wallet) exige celular válido, nace pendiente y acredita una sola vez al aprobar', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 200, totalTopups: 200 }) as unknown as Record<string, unknown>);

  // Reject missing/invalid Banpro mobile phone digits
  await assert.rejects(
    () =>
      createTopupRequestTransaction(store, DRIVER_CALLER, {
        amount: 300,
        method: 'banpro_wallet',
        accountLast4: '12',
      }),
    (err: unknown) =>
      err instanceof FinanceHttpError &&
      err.statusCode === 400 &&
      err.code === 'INVALID_BANPRO_PHONE'
  );

  // Valid Billetera Móvil Banpro request starts strictly pending with zero credit
  const pendingBanpro = await createTopupRequestTransaction(store, DRIVER_CALLER, {
    amount: 300,
    method: 'banpro_wallet',
    accountLast4: '88881234',
    transferReference: 'BPW-994012',
  });
  assert.equal(pendingBanpro.method, 'banpro_wallet');
  assert.equal(pendingBanpro.status, 'pending');
  assert.equal(pendingBanpro.accountLast4, '1234');
  assert.ok(pendingBanpro.referenceCode.startsWith('MM-BPW-'));
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.balance, 200);

  // Admin approval credits once and writes ledger entry
  const approved = await reviewTopupTransaction(store, ADMIN_CALLER, {
    topupId: pendingBanpro.id,
    action: 'approve',
  });
  assert.equal(approved.alreadyProcessed, false);
  assert.equal(approved.wallet?.balance, 500);
  assert.equal(approved.ledgerEntry.operationType, 'topup_credit');

  // Verify firestore.rules accepts banpro_wallet in isValidTopup
  assert.ok(
    RULES_TEXT.includes("data.method in ['qr', 'bank_transfer', 'banpro_wallet']"),
    'firestore.rules must permit banpro_wallet topup method'
  );
});

test('17. Endpoint /api/finance/webhooks/banpro en functions/src/index.ts valida HMAC-SHA256 y actualiza recarga/saldo transaccionalmente', async () => {
  const functionsIndexPath = path.resolve(process.cwd(), 'functions/src/index.ts');
  const functionsIndexText = fs.readFileSync(functionsIndexPath, 'utf8');
  const firebaseJsonText = fs.readFileSync(
    path.resolve(process.cwd(), 'firebase.json'),
    'utf8'
  );

  assert.ok(
    functionsIndexText.includes('/api/finance/webhooks/banpro'),
    'functions/src/index.ts must expose /api/finance/webhooks/banpro'
  );
  assert.ok(
    functionsIndexText.includes('PAYMENT_WEBHOOK_SECRET') &&
      functionsIndexText.includes("createHmac('sha256'"),
    'functions/src/index.ts must verify HMAC-SHA256 against PAYMENT_WEBHOOK_SECRET'
  );
  assert.ok(
    firebaseJsonText.includes('/api/finance/webhooks/banpro'),
    'firebase.json must rewrite /api/finance/webhooks/banpro to Cloud Functions'
  );

  // Verify end-to-end Banpro webhook flow on a pending banpro_wallet topup
  const store = new InMemoryFinanceStore();
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 100, totalTopups: 100 }) as unknown as Record<string, unknown>);

  const pendingBanpro = await createTopupRequestTransaction(store, DRIVER_CALLER, {
    amount: 450,
    method: 'banpro_wallet',
    accountLast4: '88885555',
    transferReference: 'BPW-REF-450',
  });

  const secret = 'banpro_hmac_secret_2026';
  const webhookBody = JSON.stringify({
    eventId: 'evt_banpro_mobile_450',
    provider: 'banpro',
    topupId: pendingBanpro.id,
    status: 'approved',
    amount: 450,
    currency: 'NIO',
    externalProviderRef: 'BPW-CONF-450',
  });
  const sigHex = computeWebhookSignature(webhookBody, secret);

  assert.equal(verifyHmacSha256Signature(webhookBody, `sha256=${sigHex}`, secret), true);
  assert.equal(verifyHmacSha256Signature(webhookBody, 'sha256=deadbeef', secret), false);

  const adapter: WebhookFirestoreAdapter = {
    runTransaction: (fn) =>
      store.runTransaction((tx) =>
        fn({
          now: () => tx.now(),
          nowMs: () => tx.nowMs(),
          getDoc: (collection, id) =>
            tx.getDoc(collection as Parameters<typeof tx.getDoc>[0], id),
          setDoc: (collection, id, data) =>
            tx.setDoc(collection as Parameters<typeof tx.setDoc>[0], id, data),
          updateDoc: (collection, id, patch) =>
            tx.updateDoc(collection as Parameters<typeof tx.updateDoc>[0], id, patch),
        })
      ),
  };

  const first = await processPaymentWebhookEvent(
    adapter,
    parsePaymentWebhookPayload(webhookBody)
  );
  assert.equal(first.alreadyProcessed, false);
  assert.equal(first.walletCredited, true);
  assert.equal(first.balanceAfter, 550);
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.balance, 550);

  const replay = await processPaymentWebhookEvent(
    adapter,
    parsePaymentWebhookPayload(webhookBody)
  );
  assert.equal(replay.alreadyProcessed, true);
  assert.equal(replay.walletCredited, false);
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.balance, 550);
});

test('18. Banpro webhook deduplica transactionId (incluso con distinto eventId) y processTransactionStatusWebhook ejecuta lecturas antes de escrituras', async () => {
  const {
    processBanproWebhook,
    processTransactionStatusWebhook,
  } = await import('../functions/src/index');

  const store = new InMemoryFinanceStore();
  store.seed('riders', 'driver_banpro', makeRider('driver_banpro') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_banpro', makeWallet('driver_banpro', { balance: 100, totalTopups: 100 }) as unknown as Record<string, unknown>);

  const banproAdapter: Parameters<typeof processBanproWebhook>[0] = {
    runTransaction: (fn) =>
      store.runTransaction((tx) =>
        fn({
          now: () => tx.now(),
          nowMs: () => tx.nowMs(),
          getDoc: (collection, id) =>
            tx.getDoc(collection as Parameters<typeof tx.getDoc>[0], id),
          setDoc: (collection, id, data) =>
            tx.setDoc(collection as Parameters<typeof tx.setDoc>[0], id, data),
          updateDoc: (collection, id, patch) =>
            tx.updateDoc(collection as Parameters<typeof tx.updateDoc>[0], id, patch),
        })
      ),
    findTopupIdByField: async (
      field: 'referenceCode' | 'transferReference' | 'externalProviderRef',
      value: string
    ) => {
      const docs = await store.listCollection('topups', [{ field, op: '==', value }]);
      return docs[0]?.id ?? null;
    },
    findEventByTransactionId: async (transactionId: string) => {
      const docs = await store.listCollection('paymentWebhookEvents', [
        { field: 'transactionId', op: '==', value: transactionId },
      ]);
      return docs[0]?.data ?? null;
    },
  };

  // Pending con transactionId NO acredita ni bloquea la transición posterior a approved
  const pendingPayload = JSON.stringify({
    eventId: 'evt_bpw_pending_1',
    transactionId: 'BPW-TX-9001',
    uid: 'driver_banpro',
    status: 'pending',
    amount: 350,
    currency: 'NIO',
  });
  const pendingRes = await processBanproWebhook(banproAdapter, pendingPayload);
  assert.equal(pendingRes.walletCredited, false);
  assert.equal(pendingRes.status, 'pending');
  assert.equal(store.peek<Wallet>('wallets', 'driver_banpro')?.balance, 100);

  // Aprobación con mismo transactionId acredita una sola vez (C$100 -> C$450)
  const approvedPayload1 = JSON.stringify({
    eventId: 'evt_bpw_ok_1',
    transactionId: 'BPW-TX-9001',
    uid: 'driver_banpro',
    status: 'approved',
    amount: 350,
    currency: 'NIO',
  });
  const approvedRes1 = await processBanproWebhook(banproAdapter, approvedPayload1);
  assert.equal(approvedRes1.alreadyProcessed, false);
  assert.equal(approvedRes1.walletCredited, true);
  assert.equal(approvedRes1.balanceAfter, 450);
  assert.equal(store.peek<Wallet>('wallets', 'driver_banpro')?.balance, 450);

  // Reintento con DISTINTO eventId pero MISMO transactionId queda bloqueado idempotentemente
  const approvedPayload2 = JSON.stringify({
    eventId: 'evt_bpw_ok_retry_other_event',
    transactionId: 'BPW-TX-9001',
    uid: 'driver_banpro',
    status: 'approved',
    amount: 350,
    currency: 'NIO',
  });
  const approvedRes2 = await processBanproWebhook(banproAdapter, approvedPayload2);
  assert.equal(approvedRes2.alreadyProcessed, true);
  assert.equal(approvedRes2.walletCredited, false);
  assert.equal(store.peek<Wallet>('wallets', 'driver_banpro')?.balance, 450);

  // Verificar firestore.rules acepta transactionId en paymentWebhookEvents
  assert.ok(
    RULES_TEXT.includes("'eventId', 'transactionId', 'provider', 'topupId'"),
    'firestore.rules must permit transactionId in isValidPaymentWebhookEvent'
  );

  // Verificar que processTransactionStatusWebhook ejecuta TODAS las lecturas antes de escrituras
  const docs = new Map<string, Record<string, unknown>>([
    [
      'transactions/tx_trip_del_wh_1',
      {
        deliveryId: 'del_wh_1',
        riderUid: 'driver_banpro',
        grossAmount: 200,
        status: 'completed',
      },
    ],
    [
      'deliveries/del_wh_1',
      {
        status: 'delivered',
        settlementStatus: 'unsettled',
      },
    ],
    [
      'wallets/driver_banpro',
      {
        uid: 'driver_banpro',
        balance: 450,
      },
    ],
  ]);

  const fakeFirestore = {
    collection: (col: string) => ({
      doc: (id: string) => ({ path: `${col}/${id}` }),
    }),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
      let wrote = false;
      const pendingWrites: Array<() => void> = [];
      const tx = {
        get: async (ref: { path: string }) => {
          if (wrote) {
            throw new Error(`READ_AFTER_WRITE_VIOLATION on ${ref.path}`);
          }
          const data = docs.get(ref.path);
          return {
            exists: Boolean(data),
            data: () => data,
          };
        },
        set: (ref: { path: string }, data: Record<string, unknown>) => {
          wrote = true;
          pendingWrites.push(() => docs.set(ref.path, { ...data }));
        },
        update: (ref: { path: string }, patch: Record<string, unknown>) => {
          wrote = true;
          pendingWrites.push(() => {
            const cur = docs.get(ref.path) || {};
            docs.set(ref.path, { ...cur, ...patch });
          });
        },
      };
      const result = await fn(tx);
      for (const apply of pendingWrites) apply();
      return result;
    },
  };

  const txWebhookRes = await processTransactionStatusWebhook(
    fakeFirestore as unknown as Parameters<typeof processTransactionStatusWebhook>[0],
    {
      eventId: 'evt_status_001',
      provider: 'banpro',
      transactionId: 'tx_trip_del_wh_1',
      status: 'settled',
      amount: 200,
      currency: 'NIO',
    },
    '{"eventId":"evt_status_001"}'
  );
  assert.equal(txWebhookRes.status, 'settled');
  assert.equal(docs.get('transactions/tx_trip_del_wh_1')?.status, 'settled');
  assert.equal(docs.get('deliveries/del_wh_1')?.settlementStatus, 'settled');
});

test('19. Saldo insuficiente (C$2 en viaje C$200 = C$6): descuenta C$2, saldo queda en C$0 y registra C$4 pendientes', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('settings', 'tariffs', makeTariffs(3) as unknown as Record<string, unknown>);
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 2, totalTopups: 2 }) as unknown as Record<string, unknown>);
  store.seed('deliveries', 'del_low_bal', makeDelivery('del_low_bal', 'driver_1', 'client_1', { totalFare: 200 }) as unknown as Record<string, unknown>);

  const res = await settleDeliveryTransaction(store, DRIVER_CALLER, {
    deliveryId: 'del_low_bal',
  });

  assert.equal(res.delivery.platformFee, 6);
  assert.equal(res.delivery.commissionPaid, 2);
  assert.equal(res.delivery.commissionPending, 4);
  assert.equal(res.delivery.riderEarnings, 194);
  assert.equal(res.wallet.balance, 0);
  assert.equal(res.wallet.totalFeesDeducted, 2);
  assert.equal(res.wallet.pendingFees, 4);
  assert.equal(res.ledgerEntry.balanceBefore, 2);
  assert.equal(res.ledgerEntry.balanceAfter, 0);
  assert.equal(res.ledgerEntry.commissionPaid, 2);
  assert.equal(res.ledgerEntry.commissionPending, 4);
});

test('20. Saldo cero acumula C$6 pendientes idempotentemente y se cobra automático al aprobar recarga de C$100', async () => {
  const store = new InMemoryFinanceStore();
  store.seed('settings', 'tariffs', makeTariffs(3) as unknown as Record<string, unknown>);
  store.seed('riders', 'driver_1', makeRider('driver_1') as unknown as Record<string, unknown>);
  store.seed('wallets', 'driver_1', makeWallet('driver_1', { balance: 0, totalTopups: 0 }) as unknown as Record<string, unknown>);
  store.seed('deliveries', 'del_zero_bal', makeDelivery('del_zero_bal', 'driver_1', 'client_1', { totalFare: 200 }) as unknown as Record<string, unknown>);

  // Double settlement must NOT double pendingFees
  const [s1, s2] = await Promise.all([
    settleDeliveryTransaction(store, DRIVER_CALLER, { deliveryId: 'del_zero_bal' }),
    settleDeliveryTransaction(store, DRIVER_CALLER, { deliveryId: 'del_zero_bal' }),
  ]);
  assert.equal(s1.alreadySettled, false);
  assert.equal(s2.alreadySettled, true);
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.balance, 0);
  assert.equal(store.peek<Wallet>('wallets', 'driver_1')?.pendingFees, 6);

  // Driver requests C$100 topup -> admin approves -> C$6 auto-collected -> balance C$94
  const topup = await createTopupRequestTransaction(store, DRIVER_CALLER, {
    amount: 100,
    method: 'qr',
  });
  const approval = await reviewTopupTransaction(store, ADMIN_CALLER, {
    topupId: topup.id,
    action: 'approve',
  });

  assert.equal(approval.wallet?.balance, 94);
  assert.equal(approval.wallet?.totalTopups, 100);
  assert.equal(approval.wallet?.totalFeesDeducted, 6);
  assert.equal(approval.wallet?.pendingFees, 0);

  const ledgerEntries = await store.listCollection('financialLedger');
  const debtEntry = ledgerEntries.find(
    (entry) => entry.data.operationType === 'commission_debt_payment'
  );
  assert.ok(debtEntry, 'Must create commission_debt_payment ledger entry');
  assert.equal(debtEntry.data.commissionPaid, 6);
  assert.equal(debtEntry.data.commissionPending, 0);
  assert.equal(debtEntry.data.balanceBefore, 100);
  assert.equal(debtEntry.data.balanceAfter, 94);
});

test('21. firestore.rules protege pendingFees, commissionPaid y commissionPending contra manipulación', async () => {
  assert.ok(
    RULES_TEXT.includes("(!('pendingFees' in incoming()) || incoming().pendingFees == 0)"),
    'Wallet create must lock pendingFees == 0'
  );
  assert.ok(
    RULES_TEXT.includes("!('commissionPaid' in incoming())"),
    'Delivery create must forbid client-seeded commissionPaid'
  );
  assert.ok(
    RULES_TEXT.includes("!('commissionPending' in incoming())"),
    'Delivery create must forbid client-seeded commissionPending'
  );
  assert.ok(
    RULES_TEXT.includes("'commission_debt_payment'"),
    'financialLedger validator must allow commission_debt_payment'
  );
});
