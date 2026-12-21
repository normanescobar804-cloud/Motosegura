import {
  makeBoundedId,
  PaymentWebhookEvent,
  roundMoney,
  WebhookHttpError,
  WebhookProvider,
} from './webhookSecurity';

export interface WebhookStoredSnapshot<T = Record<string, unknown>> {
  exists: boolean;
  data: T | null;
}

export interface WebhookTransactionContext {
  now(): unknown;
  nowMs(): number;
  getDoc<T = Record<string, unknown>>(
    collection: string,
    id: string
  ): Promise<WebhookStoredSnapshot<T>>;
  setDoc(collection: string, id: string, data: Record<string, unknown>): void;
  updateDoc(collection: string, id: string, patch: Record<string, unknown>): void;
}

export interface WebhookFirestoreAdapter {
  runTransaction<T>(
    fn: (tx: WebhookTransactionContext) => Promise<T>
  ): Promise<T>;
}

export interface TopupRecord {
  uid: string;
  riderName?: string;
  motoName?: string;
  amount: number;
  referenceCode?: string;
  status: 'pending' | 'approved' | 'rejected';
  reviewedByUid?: string;
  reviewedByEmail?: string;
  ledgerEntryId?: string;
  externalProviderRef?: string;
}

export interface WalletRecord {
  uid: string;
  balance: number;
  totalTopups: number;
  totalEarned: number;
  totalFeesDeducted?: number;
  pendingFees?: number;
  freeTripsBalance?: number;
  freeTripsEarned?: number;
  freeTripsUsed?: number;
  xpPoints?: number;
  currentRank?: string;
  claimedRewardIds?: string[];
  currency: string;
  updatedAt?: unknown;
}

export interface ProcessWebhookResult {
  ok: true;
  alreadyProcessed: boolean;
  walletCredited: boolean;
  eventId: string;
  transactionId?: string;
  topupId: string;
  status: 'pending' | 'approved' | 'rejected';
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  ledgerEntryId: string | null;
  provider: WebhookProvider;
}

export async function processPaymentWebhookEvent(
  adapter: WebhookFirestoreAdapter,
  event: PaymentWebhookEvent
): Promise<ProcessWebhookResult> {
  const { eventId, topupId, transactionId } = event;
  const txLockId = transactionId
    ? makeBoundedId(
        event.provider === 'banpro' ? 'evt_bpw_tx' : 'evt_tx',
        transactionId
      )
    : null;

  return adapter.runTransaction(async (tx) => {
    const nowVal = tx.now();

    const [eventSnap, topupSnap, txLockSnap] = await Promise.all([
      tx.getDoc<Record<string, unknown>>('paymentWebhookEvents', eventId),
      tx.getDoc<TopupRecord>('topups', topupId),
      txLockId
        ? tx.getDoc<Record<string, unknown>>('paymentWebhookEvents', txLockId)
        : Promise.resolve({ exists: false, data: null } as WebhookStoredSnapshot<
            Record<string, unknown>
          >),
    ]);

    if (!topupSnap.exists || !topupSnap.data) {
      throw new WebhookHttpError(
        404,
        'TOPUP_NOT_FOUND',
        `No se encontró la solicitud de recarga "${topupId}".`
      );
    }

    const topup = topupSnap.data;
    const expectedAmount = roundMoney(Number(topup.amount || 0));

    if (event.amount !== undefined && event.amount !== expectedAmount) {
      throw new WebhookHttpError(
        400,
        'TOPUP_AMOUNT_MISMATCH',
        `El monto del webhook (C$${event.amount.toFixed(2)}) no coincide con la solicitud original (C$${expectedAmount.toFixed(2)}).`
      );
    }

    const walletSnap = await tx.getDoc<WalletRecord>('wallets', topup.uid);
    const currentBalance = roundMoney(Number(walletSnap.data?.balance ?? 0));

    // Transaction-level idempotency (protects against duplicate transactionId even with distinct eventId)
    if (
      txLockSnap.exists &&
      txLockSnap.data &&
      txLockSnap.data.status !== 'pending'
    ) {
      return {
        ok: true,
        alreadyProcessed: true,
        walletCredited: false,
        eventId,
        ...(transactionId ? { transactionId } : {}),
        topupId,
        status: topup.status,
        amount: expectedAmount,
        balanceBefore: currentBalance,
        balanceAfter: currentBalance,
        ledgerEntryId:
          topup.ledgerEntryId ??
          (typeof txLockSnap.data.ledgerEntryId === 'string'
            ? txLockSnap.data.ledgerEntryId
            : null),
        provider: event.provider,
      };
    }

    // Event-level idempotency (protects against provider webhook retries/replays)
    if (eventSnap.exists && eventSnap.data) {
      return {
        ok: true,
        alreadyProcessed: true,
        walletCredited: false,
        eventId,
        ...(transactionId ? { transactionId } : {}),
        topupId,
        status: topup.status,
        amount: expectedAmount,
        balanceBefore: currentBalance,
        balanceAfter: currentBalance,
        ledgerEntryId: topup.ledgerEntryId ?? null,
        provider: event.provider,
      };
    }

    // Pending confirmation notification from gateway (do NOT credit wallet)
    if (event.status === 'pending') {
      tx.setDoc('paymentWebhookEvents', eventId, {
        eventId,
        ...(transactionId ? { transactionId } : {}),
        provider: event.provider,
        topupId,
        uid: topup.uid,
        status: 'pending',
        outcome: 'acknowledged_pending',
        amount: expectedAmount,
        currency: event.currency,
        externalProviderRef: event.externalProviderRef,
        signatureVerified: true,
        receivedAt: nowVal,
      });

      return {
        ok: true,
        alreadyProcessed: false,
        walletCredited: false,
        eventId,
        ...(transactionId ? { transactionId } : {}),
        topupId,
        status: topup.status,
        amount: expectedAmount,
        balanceBefore: currentBalance,
        balanceAfter: currentBalance,
        ledgerEntryId: topup.ledgerEntryId ?? null,
        provider: event.provider,
      };
    }

    const ledgerId =
      event.status === 'approved'
        ? makeBoundedId('led_topup', topupId)
        : makeBoundedId('led_topup_rej', topupId);

    const existingLedgerSnap = await tx.getDoc<Record<string, unknown>>(
      'financialLedger',
      ledgerId
    );

    if (
      (topup.status === 'approved' && event.status === 'approved') ||
      (topup.status === 'rejected' && event.status === 'rejected')
    ) {
      tx.setDoc('paymentWebhookEvents', eventId, {
        eventId,
        ...(transactionId ? { transactionId } : {}),
        provider: event.provider,
        topupId,
        uid: topup.uid,
        status: event.status,
        outcome: 'idempotent_duplicate',
        amount: expectedAmount,
        currency: event.currency,
        externalProviderRef: event.externalProviderRef,
        signatureVerified: true,
        receivedAt: nowVal,
      });

      return {
        ok: true,
        alreadyProcessed: true,
        walletCredited: false,
        eventId,
        ...(transactionId ? { transactionId } : {}),
        topupId,
        status: topup.status,
        amount: expectedAmount,
        balanceBefore: currentBalance,
        balanceAfter: currentBalance,
        ledgerEntryId: topup.ledgerEntryId ?? ledgerId,
        provider: event.provider,
      };
    }

    if (topup.status !== 'pending' || existingLedgerSnap.exists) {
      throw new WebhookHttpError(
        409,
        'TOPUP_ALREADY_FINALIZED',
        `La recarga "${topupId}" ya fue finalizada previamente con estado "${topup.status}".`
      );
    }

    if (event.status === 'approved') {
      const balanceAfterTopup = roundMoney(currentBalance + expectedAmount);
      const existingPendingFees = roundMoney(
        Math.max(0, Number(walletSnap.data?.pendingFees ?? 0))
      );
      const pendingCollected = roundMoney(
        Math.min(balanceAfterTopup, existingPendingFees)
      );
      const remainingPendingFees = roundMoney(
        Math.max(0, existingPendingFees - pendingCollected)
      );
      const balanceAfter = roundMoney(balanceAfterTopup - pendingCollected);
      const nextTotalTopups = roundMoney(
        Number(walletSnap.data?.totalTopups ?? 0) + expectedAmount
      );
      const nextTotalFeesDeducted = roundMoney(
        Number(walletSnap.data?.totalFeesDeducted ?? 0) + pendingCollected
      );

      tx.updateDoc('topups', topupId, {
        status: 'approved',
        reviewedByUid: 'payment_provider_webhook',
        reviewedByEmail: 'webhook@pagos.motomandados.app',
        reviewedAt: nowVal,
        ledgerEntryId: ledgerId,
        ...(event.externalProviderRef
          ? { externalProviderRef: event.externalProviderRef }
          : {}),
        reviewNote: (
          event.note || `Pago verificado vía webhook (${event.provider.toUpperCase()})`
        ).slice(0, 240),
        updatedAt: nowVal,
      });

      if (walletSnap.exists && walletSnap.data) {
        tx.updateDoc('wallets', topup.uid, {
          balance: balanceAfter,
          totalTopups: nextTotalTopups,
          totalFeesDeducted: nextTotalFeesDeducted,
          pendingFees: remainingPendingFees,
          updatedAt: nowVal,
        });
      } else {
        tx.setDoc('wallets', topup.uid, {
          uid: topup.uid,
          balance: balanceAfter,
          totalTopups: nextTotalTopups,
          totalEarned: 0,
          totalFeesDeducted: nextTotalFeesDeducted,
          pendingFees: remainingPendingFees,
          freeTripsBalance: 0,
          freeTripsEarned: 0,
          freeTripsUsed: 0,
          xpPoints: 0,
          currentRank: 'bronce',
          claimedRewardIds: [],
          currency: 'NIO',
          updatedAt: nowVal,
        });
      }

      tx.setDoc('financialLedger', ledgerId, {
        uid: topup.uid,
        operationType: 'topup_credit',
        referenceId: topupId,
        grossAmount: expectedAmount,
        platformFee: 0,
        commissionPaid: 0,
        commissionPending: 0,
        riderNetAmount: expectedAmount,
        feeRatePct: 0,
        balanceBefore: currentBalance,
        balanceAfter: balanceAfterTopup,
        status: 'confirmed',
        sourceRef: `webhooks/${event.provider}/${eventId}`.slice(0, 160),
        idempotencyKey: ledgerId,
        actorUid: 'payment_provider_webhook',
        actorEmail: 'webhook@pagos.motomandados.app',
        note: (
          event.note ||
          `Acreditación vía pasarela (${event.provider}) · Ref: ${
            event.externalProviderRef || topup.referenceCode || topupId
          }`
        ).slice(0, 300),
        createdAt: nowVal,
      });

      if (pendingCollected > 0) {
        const debtLedgerId = makeBoundedId('led_debt', topupId);
        tx.setDoc('financialLedger', debtLedgerId, {
          uid: topup.uid,
          operationType: 'commission_debt_payment',
          referenceId: topupId,
          grossAmount: pendingCollected,
          platformFee: pendingCollected,
          commissionPaid: pendingCollected,
          commissionPending: remainingPendingFees,
          riderNetAmount: 0,
          feeRatePct: 0,
          balanceBefore: balanceAfterTopup,
          balanceAfter,
          status: 'confirmed',
          sourceRef: `webhooks/${event.provider}/${eventId}`.slice(0, 160),
          idempotencyKey: debtLedgerId,
          actorUid: 'payment_provider_webhook',
          actorEmail: 'webhook@pagos.motomandados.app',
          note: `Cobro automático de comisiones pendientes · Aplicado C$${pendingCollected.toFixed(2)}`.slice(0, 300),
          createdAt: nowVal,
        });
      }

      const approvedEventPayload: Record<string, unknown> = {
        eventId,
        ...(transactionId ? { transactionId } : {}),
        provider: event.provider,
        topupId,
        uid: topup.uid,
        status: 'approved',
        outcome: 'credited',
        amount: expectedAmount,
        currency: event.currency,
        externalProviderRef: event.externalProviderRef,
        ledgerEntryId: ledgerId,
        signatureVerified: true,
        receivedAt: nowVal,
      };
      tx.setDoc('paymentWebhookEvents', eventId, approvedEventPayload);
      if (txLockId && txLockId !== eventId) {
        tx.setDoc('paymentWebhookEvents', txLockId, {
          ...approvedEventPayload,
          eventId: txLockId,
        });
      }

      tx.setDoc('notifications', makeBoundedId('notif_topapp', topupId), {
        recipientUid: topup.uid,
        title: `Recarga Verificada (${topup.referenceCode || topupId})`.slice(0, 100),
        body: `Tu recarga de C$${expectedAmount.toFixed(2)} fue confirmada por la pasarela y acreditada a tu billetera.`.slice(0, 240),
        category: 'wallet',
        read: false,
        createdAt: nowVal,
      });

      return {
        ok: true,
        alreadyProcessed: false,
        walletCredited: true,
        eventId,
        ...(transactionId ? { transactionId } : {}),
        topupId,
        status: 'approved',
        amount: expectedAmount,
        balanceBefore: currentBalance,
        balanceAfter,
        ledgerEntryId: ledgerId,
        provider: event.provider,
      };
    }

    // Rejected event: update topup status and record immutable ledger entry without changing wallet balance
    tx.updateDoc('topups', topupId, {
      status: 'rejected',
      reviewedByUid: 'payment_provider_webhook',
      reviewedByEmail: 'webhook@pagos.motomandados.app',
      reviewedAt: nowVal,
      ledgerEntryId: ledgerId,
      ...(event.externalProviderRef
        ? { externalProviderRef: event.externalProviderRef }
        : {}),
      reviewNote: (
        event.note || `Pago rechazado vía webhook (${event.provider.toUpperCase()})`
      ).slice(0, 240),
      updatedAt: nowVal,
    });

    tx.setDoc('financialLedger', ledgerId, {
      uid: topup.uid,
      operationType: 'topup_rejected',
      referenceId: topupId,
      grossAmount: expectedAmount,
      platformFee: 0,
      riderNetAmount: 0,
      feeRatePct: 0,
      balanceBefore: currentBalance,
      balanceAfter: currentBalance,
      status: 'rejected',
      sourceRef: `webhooks/${event.provider}/${eventId}`.slice(0, 160),
      idempotencyKey: ledgerId,
      actorUid: 'payment_provider_webhook',
      actorEmail: 'webhook@pagos.motomandados.app',
      note: (
        event.note ||
        `Pago rechazado por pasarela (${event.provider}) · Ref: ${
          event.externalProviderRef || topup.referenceCode || topupId
        }`
      ).slice(0, 300),
      createdAt: nowVal,
    });

    const rejectedEventPayload: Record<string, unknown> = {
      eventId,
      ...(transactionId ? { transactionId } : {}),
      provider: event.provider,
      topupId,
      uid: topup.uid,
      status: 'rejected',
      outcome: 'rejected',
      amount: expectedAmount,
      currency: event.currency,
      externalProviderRef: event.externalProviderRef,
      ledgerEntryId: ledgerId,
      signatureVerified: true,
      receivedAt: nowVal,
    };
    tx.setDoc('paymentWebhookEvents', eventId, rejectedEventPayload);
    if (txLockId && txLockId !== eventId) {
      tx.setDoc('paymentWebhookEvents', txLockId, {
        ...rejectedEventPayload,
        eventId: txLockId,
      });
    }

    tx.setDoc('notifications', makeBoundedId('notif_toprej', topupId), {
      recipientUid: topup.uid,
      title: `Recarga Rechazada (${topup.referenceCode || topupId})`.slice(0, 100),
      body: `La recarga por C$${expectedAmount.toFixed(2)} fue rechazada por el proveedor de pagos.`.slice(0, 240),
      category: 'wallet',
      read: false,
      createdAt: nowVal,
    });

    return {
      ok: true,
      alreadyProcessed: false,
      walletCredited: false,
      eventId,
      ...(transactionId ? { transactionId } : {}),
      topupId,
      status: 'rejected',
      amount: expectedAmount,
      balanceBefore: currentBalance,
      balanceAfter: currentBalance,
      ledgerEntryId: ledgerId,
      provider: event.provider,
    };
  });
}
