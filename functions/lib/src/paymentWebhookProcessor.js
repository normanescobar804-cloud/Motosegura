"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.processPaymentWebhookEvent = processPaymentWebhookEvent;
const webhookSecurity_1 = require("./webhookSecurity");
async function processPaymentWebhookEvent(adapter, event) {
    const { eventId, topupId } = event;
    return adapter.runTransaction(async (tx) => {
        const nowVal = tx.now();
        const [eventSnap, topupSnap] = await Promise.all([
            tx.getDoc('paymentWebhookEvents', eventId),
            tx.getDoc('topups', topupId),
        ]);
        if (!topupSnap.exists || !topupSnap.data) {
            throw new webhookSecurity_1.WebhookHttpError(404, 'TOPUP_NOT_FOUND', `No se encontró la solicitud de recarga "${topupId}".`);
        }
        const topup = topupSnap.data;
        const expectedAmount = (0, webhookSecurity_1.roundMoney)(Number(topup.amount || 0));
        if (event.amount !== undefined && event.amount !== expectedAmount) {
            throw new webhookSecurity_1.WebhookHttpError(400, 'TOPUP_AMOUNT_MISMATCH', `El monto del webhook (C$${event.amount.toFixed(2)}) no coincide con la solicitud original (C$${expectedAmount.toFixed(2)}).`);
        }
        const walletSnap = await tx.getDoc('wallets', topup.uid);
        const currentBalance = (0, webhookSecurity_1.roundMoney)(Number(walletSnap.data?.balance ?? 0));
        // Event-level idempotency (protects against provider webhook retries/replays)
        if (eventSnap.exists && eventSnap.data) {
            return {
                ok: true,
                alreadyProcessed: true,
                walletCredited: false,
                eventId,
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
                topupId,
                status: topup.status,
                amount: expectedAmount,
                balanceBefore: currentBalance,
                balanceAfter: currentBalance,
                ledgerEntryId: topup.ledgerEntryId ?? null,
                provider: event.provider,
            };
        }
        const ledgerId = event.status === 'approved'
            ? `led_topup_${topupId}`.slice(0, 128)
            : `led_topup_rej_${topupId}`.slice(0, 128);
        const existingLedgerSnap = await tx.getDoc('financialLedger', ledgerId);
        if ((topup.status === 'approved' && event.status === 'approved') ||
            (topup.status === 'rejected' && event.status === 'rejected')) {
            tx.setDoc('paymentWebhookEvents', eventId, {
                eventId,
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
            throw new webhookSecurity_1.WebhookHttpError(409, 'TOPUP_ALREADY_FINALIZED', `La recarga "${topupId}" ya fue finalizada previamente con estado "${topup.status}".`);
        }
        if (event.status === 'approved') {
            const balanceAfter = (0, webhookSecurity_1.roundMoney)(currentBalance + expectedAmount);
            const nextTotalTopups = (0, webhookSecurity_1.roundMoney)(Number(walletSnap.data?.totalTopups ?? 0) + expectedAmount);
            tx.updateDoc('topups', topupId, {
                status: 'approved',
                reviewedByUid: 'payment_provider_webhook',
                reviewedByEmail: 'webhook@pagos.motomandados.app',
                reviewedAt: nowVal,
                ledgerEntryId: ledgerId,
                ...(event.externalProviderRef
                    ? { externalProviderRef: event.externalProviderRef }
                    : {}),
                reviewNote: event.note ||
                    `Pago verificado vía webhook (${event.provider.toUpperCase()})`,
                updatedAt: nowVal,
            });
            if (walletSnap.exists && walletSnap.data) {
                tx.updateDoc('wallets', topup.uid, {
                    balance: balanceAfter,
                    totalTopups: nextTotalTopups,
                    updatedAt: nowVal,
                });
            }
            else {
                tx.setDoc('wallets', topup.uid, {
                    uid: topup.uid,
                    balance: balanceAfter,
                    totalTopups: nextTotalTopups,
                    totalEarned: 0,
                    totalFeesDeducted: 0,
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
                riderNetAmount: expectedAmount,
                feeRatePct: 0,
                balanceBefore: currentBalance,
                balanceAfter,
                status: 'confirmed',
                sourceRef: `webhooks/${event.provider}/${eventId}`.slice(0, 160),
                idempotencyKey: ledgerId,
                actorUid: 'payment_provider_webhook',
                actorEmail: 'webhook@pagos.motomandados.app',
                note: event.note ||
                    `Acreditación vía pasarela (${event.provider}) · Ref: ${event.externalProviderRef || topup.referenceCode || topupId}`,
                createdAt: nowVal,
            });
            tx.setDoc('paymentWebhookEvents', eventId, {
                eventId,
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
            });
            tx.setDoc('notifications', (0, webhookSecurity_1.sanitizeWebhookId)(`notif_topapp_${topupId}`, 'notif'), {
                recipientUid: topup.uid,
                title: `Recarga Verificada (${topup.referenceCode || topupId})`.slice(0, 100),
                body: `Tu recarga de C$${expectedAmount.toFixed(2)} fue confirmada por la pasarela y acreditada a tu billetera.`,
                category: 'wallet',
                read: false,
                createdAt: nowVal,
            });
            return {
                ok: true,
                alreadyProcessed: false,
                walletCredited: true,
                eventId,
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
            reviewNote: event.note ||
                `Pago rechazado vía webhook (${event.provider.toUpperCase()})`,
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
            note: event.note ||
                `Pago rechazado por pasarela (${event.provider}) · Ref: ${event.externalProviderRef || topup.referenceCode || topupId}`,
            createdAt: nowVal,
        });
        tx.setDoc('paymentWebhookEvents', eventId, {
            eventId,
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
        });
        tx.setDoc('notifications', (0, webhookSecurity_1.sanitizeWebhookId)(`notif_toprej_${topupId}`, 'notif'), {
            recipientUid: topup.uid,
            title: `Recarga Rechazada (${topup.referenceCode || topupId})`.slice(0, 100),
            body: `La recarga por C$${expectedAmount.toFixed(2)} fue rechazada por el proveedor de pagos.`,
            category: 'wallet',
            read: false,
            createdAt: nowVal,
        });
        return {
            ok: true,
            alreadyProcessed: false,
            walletCredited: false,
            eventId,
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
//# sourceMappingURL=paymentWebhookProcessor.js.map