"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.banproWebhook = exports.api = exports.paymentProviderWebhook = exports.syncAdminCustomClaims = exports.reviewTopup = exports.settleDelivery = exports.BANPRO_WEBHOOK_ROUTE = void 0;
exports.verifyHubSignature256 = verifyHubSignature256;
exports.normalizeBanproWebhookPayload = normalizeBanproWebhookPayload;
exports.processBanproWebhook = processBanproWebhook;
exports.processTransactionStatusWebhook = processTransactionStatusWebhook;
exports.handleBanproWebhookHttp = handleBanproWebhookHttp;
exports.routeFinanceHttpRequest = routeFinanceHttpRequest;
const crypto = __importStar(require("node:crypto"));
const app_1 = require("firebase-admin/app");
const auth_1 = require("firebase-admin/auth");
const firestore_1 = require("firebase-admin/firestore");
const https_1 = require("firebase-functions/v2/https");
const paymentWebhookProcessor_1 = require("./paymentWebhookProcessor");
const webhookSecurity_1 = require("./webhookSecurity");
if ((0, app_1.getApps)().length === 0) {
    (0, app_1.initializeApp)();
}
const DATABASE_ID = 'ai-studio-684f38db-741a-43bc-a4f3-bd20358b160c';
const PRIMARY_ADMIN_EMAIL = (process.env.PRIMARY_ADMIN_EMAIL || '').trim().toLowerCase();
const DEFAULT_FEE_PCT = 3;
const db = (0, firestore_1.getFirestore)(DATABASE_ID);
function roundMoney(v) {
    return Number(v.toFixed(2));
}
async function assertAdminCaller(uid, email, tokenAdmin) {
    if (tokenAdmin === true)
        return true;
    if (PRIMARY_ADMIN_EMAIL && (email || '').toLowerCase() === PRIMARY_ADMIN_EMAIL)
        return true;
    const adminSnap = await db.collection('admins').doc(uid).get();
    return adminSnap.exists;
}
function createAdminWebhookAdapter(firestoreDb) {
    return {
        runTransaction: async (fn) => {
            return firestoreDb.runTransaction(async (tx) => {
                const nowVal = firestore_1.Timestamp.now();
                return fn({
                    now: () => nowVal,
                    nowMs: () => nowVal.toMillis(),
                    getDoc: async (collection, id) => {
                        const snap = await tx.get(firestoreDb.collection(collection).doc(id));
                        return {
                            exists: snap.exists,
                            data: snap.exists ? snap.data() : null,
                        };
                    },
                    setDoc: (collection, id, data) => {
                        tx.set(firestoreDb.collection(collection).doc(id), data);
                    },
                    updateDoc: (collection, id, patch) => {
                        tx.update(firestoreDb.collection(collection).doc(id), patch);
                    },
                });
            });
        },
    };
}
/**
 * Extrae el encabezado X-Hub-Signature-256 (o encabezados equivalentes de respaldo)
 * y valida la firma HMAC-SHA256 usando `crypto.createHmac` contra `PAYMENT_WEBHOOK_SECRET`.
 */
function verifyHubSignature256(rawBody, headers, secret) {
    const cleanSecret = secret.trim();
    if (!cleanSecret)
        return false;
    const rawHeader = headers['x-hub-signature-256'] ??
        headers['x-banpro-signature'] ??
        headers['x-payment-signature'] ??
        headers['x-webhook-signature'];
    const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (!headerValue || typeof headerValue !== 'string') {
        return false;
    }
    const providedHex = headerValue.replace(/^sha256=/i, '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(providedHex)) {
        return false;
    }
    const expectedHex = crypto
        .createHmac('sha256', cleanSecret)
        .update(rawBody)
        .digest('hex');
    const providedBuffer = Buffer.from(providedHex, 'hex');
    const expectedBuffer = Buffer.from(expectedHex, 'hex');
    return (providedBuffer.length === expectedBuffer.length &&
        crypto.timingSafeEqual(providedBuffer, expectedBuffer));
}
exports.BANPRO_WEBHOOK_ROUTE = '/api/finance/webhooks/banpro';
function normalizeBanproWebhookPayload(rawBody) {
    let rawObj;
    try {
        const text = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('NOT_OBJECT');
        }
        rawObj = parsed;
    }
    catch {
        throw new webhookSecurity_1.WebhookHttpError(400, 'INVALID_WEBHOOK_JSON', 'El payload del webhook Banpro no contiene un JSON válido.');
    }
    const rawStatus = String(rawObj.status ?? rawObj.estado ?? '')
        .trim()
        .toLowerCase();
    const status = rawStatus === 'approved' ||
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
    if (!status) {
        throw new webhookSecurity_1.WebhookHttpError(400, 'INVALID_WEBHOOK_STATUS', 'Estado Banpro inválido. Valores aceptados: approved, rejected o pending.');
    }
    const currency = String(rawObj.currency ?? rawObj.moneda ?? 'NIO')
        .trim()
        .toUpperCase();
    if (currency !== 'NIO') {
        throw new webhookSecurity_1.WebhookHttpError(400, 'UNSUPPORTED_WEBHOOK_CURRENCY', `Moneda no soportada (${currency}). Billetera Móvil Banpro solo acepta NIO.`);
    }
    const rawAmount = rawObj.amount ?? rawObj.monto;
    let amount;
    if (rawAmount !== undefined && rawAmount !== null && String(rawAmount).trim() !== '') {
        const parsedAmount = Number(rawAmount);
        if (!Number.isFinite(parsedAmount) || parsedAmount < 10 || parsedAmount > 50000) {
            throw new webhookSecurity_1.WebhookHttpError(400, 'INVALID_WEBHOOK_AMOUNT', 'El monto de Billetera Móvil Banpro debe estar entre C$10 y C$50,000.');
        }
        amount = roundMoney(parsedAmount);
    }
    const rawTransactionId = String(rawObj.transactionId ?? rawObj.transaction_id ?? rawObj.txId ?? rawObj.tx_id ?? '').trim();
    const transactionId = rawTransactionId
        ? (0, webhookSecurity_1.sanitizeWebhookId)(rawTransactionId, 'tx')
        : undefined;
    const topupIdRaw = String(rawObj.topupId ?? rawObj.topup_id ?? '').trim();
    const referenceCodeRaw = String(rawObj.referenceCode ?? rawObj.reference_code ?? rawObj.referencia ?? '')
        .trim()
        .slice(0, 48);
    const transferReferenceRaw = String(rawObj.transferReference ?? rawObj.transfer_reference ?? '')
        .trim()
        .slice(0, 64);
    const uidRaw = String(rawObj.uid ?? rawObj.userId ?? rawObj.user_id ?? '').trim();
    if (!topupIdRaw &&
        !referenceCodeRaw &&
        !transferReferenceRaw &&
        !uidRaw &&
        !transactionId) {
        throw new webhookSecurity_1.WebhookHttpError(400, 'INVALID_WEBHOOK_PAYLOAD', 'El payload Banpro debe incluir transactionId, topupId, referenceCode, transferReference o uid.');
    }
    const phoneDigits = String(rawObj.phone ?? rawObj.celular ?? rawObj.telefono ?? '').replace(/\D/g, '');
    const phoneLast4 = phoneDigits.slice(-4);
    const externalProviderRef = String(rawObj.externalProviderRef ??
        rawObj.external_provider_ref ??
        rawObj.comprobante ??
        rawObj.transactionRef ??
        rawTransactionId ??
        '')
        .trim()
        .slice(0, 128);
    const rawBodyHash = crypto
        .createHash('sha256')
        .update(rawBody)
        .digest('hex')
        .slice(0, 16);
    const eventIdCandidate = rawObj.eventId ?? rawObj.event_id;
    const eventId = eventIdCandidate
        ? (0, webhookSecurity_1.sanitizeWebhookId)(eventIdCandidate, 'evt_bpw')
        : transactionId
            ? (0, webhookSecurity_1.makeBoundedId)('evt_bpw', `${transactionId}_${status}`)
            : (0, webhookSecurity_1.makeBoundedId)('evt_bpw', `${topupIdRaw || referenceCodeRaw || uidRaw}_${status}_${rawBodyHash}`);
    return {
        eventId,
        transactionId,
        topupId: topupIdRaw ? (0, webhookSecurity_1.sanitizeWebhookId)(topupIdRaw, 'top') : undefined,
        referenceCode: referenceCodeRaw || undefined,
        transferReference: transferReferenceRaw || undefined,
        uid: uidRaw ? (0, webhookSecurity_1.sanitizeWebhookId)(uidRaw, 'usr') : undefined,
        status,
        amount,
        currency,
        phoneLast4,
        externalProviderRef,
        note: String(rawObj.note ?? rawObj.nota ?? '').trim().slice(0, 240),
        providerTimestampMs: typeof rawObj.timestamp === 'number' && Number.isFinite(rawObj.timestamp)
            ? rawObj.timestamp
            : undefined,
    };
}
function createAdminBanproAdapter(firestoreDb) {
    const baseAdapter = createAdminWebhookAdapter(firestoreDb);
    return {
        ...baseAdapter,
        findTopupIdByField: async (field, value) => {
            const snap = await firestoreDb
                .collection('topups')
                .where(field, '==', value)
                .limit(1)
                .get();
            if (snap.empty)
                return null;
            return snap.docs[0].id;
        },
        findEventByTransactionId: async (transactionId) => {
            const snap = await firestoreDb
                .collection('paymentWebhookEvents')
                .where('transactionId', '==', transactionId)
                .limit(1)
                .get();
            if (snap.empty)
                return null;
            return snap.docs[0].data();
        },
    };
}
async function processBanproWebhook(adapter, rawBody) {
    const normalized = normalizeBanproWebhookPayload(rawBody);
    let resolvedTopupId = normalized.topupId;
    if (!resolvedTopupId && normalized.referenceCode) {
        resolvedTopupId =
            (await adapter.findTopupIdByField('referenceCode', normalized.referenceCode)) ??
                undefined;
    }
    if (!resolvedTopupId && normalized.transferReference) {
        resolvedTopupId =
            (await adapter.findTopupIdByField('transferReference', normalized.transferReference)) ?? undefined;
    }
    if (!resolvedTopupId && normalized.transactionId) {
        resolvedTopupId =
            (await adapter.findTopupIdByField('externalProviderRef', normalized.transactionId)) ?? undefined;
    }
    // Flujo A: Recarga existente en `topups/{topupId}` (solicitud previa de app)
    if (resolvedTopupId) {
        return (0, paymentWebhookProcessor_1.processPaymentWebhookEvent)(adapter, {
            eventId: normalized.eventId,
            transactionId: normalized.transactionId,
            provider: 'banpro',
            topupId: resolvedTopupId,
            status: normalized.status,
            amount: normalized.amount,
            currency: normalized.currency,
            externalProviderRef: normalized.externalProviderRef,
            note: normalized.note ||
                `Notificación Billetera Móvil Banpro${normalized.phoneLast4 ? ` (Cel •••• ${normalized.phoneLast4})` : ''}`,
            providerTimestampMs: normalized.providerTimestampMs,
        });
    }
    // Idempotencia previa por transactionId si ya fue procesado en Flujo B o sin topupId
    if (normalized.transactionId && adapter.findEventByTransactionId) {
        const existingEvent = await adapter.findEventByTransactionId(normalized.transactionId);
        if (existingEvent && existingEvent.status !== 'pending') {
            const existingAmount = roundMoney(Number(existingEvent.amount ?? normalized.amount ?? 0));
            return {
                ok: true,
                alreadyProcessed: true,
                walletCredited: false,
                eventId: String(existingEvent.eventId || normalized.eventId),
                transactionId: normalized.transactionId,
                topupId: String(existingEvent.topupId || ''),
                status: existingEvent.status === 'rejected'
                    ? 'rejected'
                    : 'approved',
                amount: existingAmount,
                balanceBefore: existingAmount,
                balanceAfter: existingAmount,
                ledgerEntryId: typeof existingEvent.ledgerEntryId === 'string'
                    ? existingEvent.ledgerEntryId
                    : null,
                provider: 'banpro',
            };
        }
    }
    // Flujo B: Acreditación directa desde Billetera Móvil Banpro hacia un `uid`
    if (!normalized.uid) {
        throw new webhookSecurity_1.WebhookHttpError(404, 'TOPUP_NOT_FOUND', 'No se encontró la solicitud de recarga Banpro ni se proporcionó un uid destino válido.');
    }
    if (normalized.amount === undefined) {
        throw new webhookSecurity_1.WebhookHttpError(400, 'INVALID_WEBHOOK_AMOUNT', 'Se requiere el monto exacto en NIO para acreditar una notificación directa de Billetera Móvil Banpro.');
    }
    const targetUid = normalized.uid;
    const amount = normalized.amount;
    const eventId = normalized.eventId;
    const transactionId = normalized.transactionId;
    const txLockId = transactionId
        ? (0, webhookSecurity_1.makeBoundedId)('evt_bpw_tx', transactionId)
        : null;
    return adapter.runTransaction(async (tx) => {
        const nowVal = tx.now();
        const [eventSnap, txLockSnap, walletSnap, riderSnap] = await Promise.all([
            tx.getDoc('paymentWebhookEvents', eventId),
            txLockId
                ? tx.getDoc('paymentWebhookEvents', txLockId)
                : Promise.resolve({ exists: false, data: null }),
            tx.getDoc('wallets', targetUid),
            tx.getDoc('riders', targetUid),
        ]);
        if (!walletSnap.exists && !riderSnap.exists) {
            throw new webhookSecurity_1.WebhookHttpError(404, 'USER_NOT_FOUND', `No existe billetera ni perfil registrado para el usuario "${targetUid}".`);
        }
        const currentBalance = roundMoney(Number(walletSnap.data?.balance ?? 0));
        if (txLockSnap.exists &&
            txLockSnap.data &&
            txLockSnap.data.status !== 'pending') {
            return {
                ok: true,
                alreadyProcessed: true,
                walletCredited: false,
                eventId,
                ...(transactionId ? { transactionId } : {}),
                topupId: String(txLockSnap.data.topupId || ''),
                status: txLockSnap.data.status === 'rejected'
                    ? 'rejected'
                    : 'approved',
                amount,
                balanceBefore: currentBalance,
                balanceAfter: currentBalance,
                ledgerEntryId: typeof txLockSnap.data.ledgerEntryId === 'string'
                    ? txLockSnap.data.ledgerEntryId
                    : null,
                provider: 'banpro',
            };
        }
        if (eventSnap.exists && eventSnap.data) {
            return {
                ok: true,
                alreadyProcessed: true,
                walletCredited: false,
                eventId,
                ...(transactionId ? { transactionId } : {}),
                topupId: String(eventSnap.data.topupId || ''),
                status: normalized.status,
                amount,
                balanceBefore: currentBalance,
                balanceAfter: currentBalance,
                ledgerEntryId: typeof eventSnap.data.ledgerEntryId === 'string'
                    ? eventSnap.data.ledgerEntryId
                    : null,
                provider: 'banpro',
            };
        }
        const directTopupId = (0, webhookSecurity_1.makeBoundedId)('top_bpw', transactionId || eventId);
        const ledgerId = normalized.status === 'approved'
            ? (0, webhookSecurity_1.makeBoundedId)('led_topup', directTopupId)
            : (0, webhookSecurity_1.makeBoundedId)('led_topup_rej', directTopupId);
        const referenceCode = (normalized.referenceCode ||
            `MM-BPW-${(transactionId || eventId).replace(/[^a-zA-Z0-9]/g, '').slice(-6).toUpperCase() || 'DIRECT'}`).slice(0, 48);
        const riderName = String(riderSnap.data?.displayName || 'Usuario Banpro').slice(0, 80);
        const motoName = String(riderSnap.data?.motoName || 'Moto Mandados').slice(0, 80);
        if (normalized.status === 'pending') {
            tx.setDoc('paymentWebhookEvents', eventId, {
                eventId,
                ...(transactionId ? { transactionId } : {}),
                provider: 'banpro',
                topupId: directTopupId,
                uid: targetUid,
                status: 'pending',
                outcome: 'acknowledged_pending',
                amount,
                currency: normalized.currency,
                externalProviderRef: normalized.externalProviderRef,
                signatureVerified: true,
                receivedAt: nowVal,
            });
            return {
                ok: true,
                alreadyProcessed: false,
                walletCredited: false,
                eventId,
                ...(transactionId ? { transactionId } : {}),
                topupId: directTopupId,
                status: 'pending',
                amount,
                balanceBefore: currentBalance,
                balanceAfter: currentBalance,
                ledgerEntryId: null,
                provider: 'banpro',
            };
        }
        const isApproved = normalized.status === 'approved';
        const balanceAfter = isApproved
            ? roundMoney(currentBalance + amount)
            : currentBalance;
        const nextTotalTopups = isApproved
            ? roundMoney(Number(walletSnap.data?.totalTopups ?? 0) + amount)
            : roundMoney(Number(walletSnap.data?.totalTopups ?? 0));
        tx.setDoc('topups', directTopupId, {
            uid: targetUid,
            riderName,
            motoName,
            amount,
            referenceCode,
            qrPayload: `motomando://recarga-banpro-wallet?ref=${referenceCode}&tel=${normalized.phoneLast4}&monto=${amount.toFixed(2)}&moneda=NIO`.slice(0, 300),
            method: 'banpro_wallet',
            bankName: 'Billetera Móvil Banpro',
            accountHolder: riderName,
            accountLast4: normalized.phoneLast4,
            transferReference: (normalized.transferReference || normalized.externalProviderRef).slice(0, 64),
            destinationBank: 'Billetera Móvil Banpro (Moto Mandados)',
            status: isApproved ? 'approved' : 'rejected',
            reviewedByUid: 'banpro_mobile_webhook',
            reviewedByEmail: 'webhook@pagos.motomandados.app',
            reviewedAt: nowVal,
            ledgerEntryId: ledgerId,
            ...(normalized.externalProviderRef
                ? { externalProviderRef: normalized.externalProviderRef }
                : {}),
            reviewNote: (normalized.note ||
                (isApproved
                    ? 'Pago directo confirmado vía Billetera Móvil Banpro'
                    : 'Notificación rechazada vía Billetera Móvil Banpro')).slice(0, 240),
            createdAt: nowVal,
            updatedAt: nowVal,
        });
        if (isApproved) {
            if (walletSnap.exists && walletSnap.data) {
                tx.updateDoc('wallets', targetUid, {
                    balance: balanceAfter,
                    totalTopups: nextTotalTopups,
                    updatedAt: nowVal,
                });
            }
            else {
                tx.setDoc('wallets', targetUid, {
                    uid: targetUid,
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
        }
        tx.setDoc('financialLedger', ledgerId, {
            uid: targetUid,
            operationType: isApproved ? 'topup_credit' : 'topup_rejected',
            referenceId: directTopupId,
            grossAmount: amount,
            platformFee: 0,
            riderNetAmount: isApproved ? amount : 0,
            feeRatePct: 0,
            balanceBefore: currentBalance,
            balanceAfter,
            status: isApproved ? 'confirmed' : 'rejected',
            sourceRef: `webhooks/banpro/${eventId}`.slice(0, 160),
            idempotencyKey: ledgerId,
            actorUid: 'banpro_mobile_webhook',
            actorEmail: 'webhook@pagos.motomandados.app',
            note: (normalized.note ||
                `Billetera Móvil Banpro · Ref: ${normalized.externalProviderRef || referenceCode}`).slice(0, 300),
            createdAt: nowVal,
        });
        const eventRecord = {
            eventId,
            ...(transactionId ? { transactionId } : {}),
            provider: 'banpro',
            topupId: directTopupId,
            uid: targetUid,
            status: isApproved ? 'approved' : 'rejected',
            outcome: isApproved ? 'credited' : 'rejected',
            amount,
            currency: normalized.currency,
            externalProviderRef: normalized.externalProviderRef,
            ledgerEntryId: ledgerId,
            signatureVerified: true,
            receivedAt: nowVal,
        };
        tx.setDoc('paymentWebhookEvents', eventId, eventRecord);
        if (txLockId && txLockId !== eventId) {
            tx.setDoc('paymentWebhookEvents', txLockId, {
                ...eventRecord,
                eventId: txLockId,
            });
        }
        tx.setDoc('notifications', (0, webhookSecurity_1.makeBoundedId)('notif_bpw', directTopupId), {
            recipientUid: targetUid,
            title: (isApproved
                ? `Recarga Billetera Móvil Banpro Acreditada (${referenceCode})`
                : `Recarga Billetera Móvil Banpro Rechazada (${referenceCode})`).slice(0, 100),
            body: (isApproved
                ? `Se acreditaron C$${amount.toFixed(2)} desde Billetera Móvil Banpro a tu billetera.`
                : `La notificación por C$${amount.toFixed(2)} desde Billetera Móvil Banpro fue rechazada.`).slice(0, 240),
            category: 'wallet',
            read: false,
            createdAt: nowVal,
        });
        return {
            ok: true,
            alreadyProcessed: false,
            walletCredited: isApproved,
            eventId,
            ...(transactionId ? { transactionId } : {}),
            topupId: directTopupId,
            status: isApproved ? 'approved' : 'rejected',
            amount,
            balanceBefore: currentBalance,
            balanceAfter,
            ledgerEntryId: ledgerId,
            provider: 'banpro',
        };
    });
}
/**
 * Procesa actualizaciones de estado enviadas por una pasarela para una transacción existente
 * (`transactions/{transactionId}`) y su entrega asociada usando Admin SDK atómicamente.
 */
async function processTransactionStatusWebhook(firestoreDb, payload, rawBody) {
    const txIdCandidate = payload.transactionId
        ? (0, webhookSecurity_1.sanitizeWebhookId)(payload.transactionId, 'tx')
        : payload.deliveryId
            ? (0, webhookSecurity_1.sanitizeWebhookId)(`tx_trip_${payload.deliveryId}`, 'tx')
            : '';
    if (!txIdCandidate) {
        throw new webhookSecurity_1.WebhookHttpError(400, 'INVALID_WEBHOOK_PAYLOAD', 'El payload debe incluir transactionId, deliveryId o topupId válido.');
    }
    const rawStatus = String(payload.status || '').trim().toLowerCase();
    const normalizedTxStatus = rawStatus === 'approved' ||
        rawStatus === 'paid' ||
        rawStatus === 'succeeded' ||
        rawStatus === 'settled'
        ? 'settled'
        : rawStatus === 'completed' || rawStatus === 'pending'
            ? 'completed'
            : rawStatus === 'rejected' || rawStatus === 'failed'
                ? 'completed'
                : null;
    if (!normalizedTxStatus) {
        throw new webhookSecurity_1.WebhookHttpError(400, 'INVALID_WEBHOOK_STATUS', 'Estado de transacción no reconocido en el webhook.');
    }
    const isRejectedPayment = rawStatus === 'rejected' || rawStatus === 'failed';
    const currency = String(payload.currency || 'NIO').trim().toUpperCase();
    if (currency !== 'NIO') {
        throw new webhookSecurity_1.WebhookHttpError(400, 'UNSUPPORTED_WEBHOOK_CURRENCY', `Moneda no soportada (${currency}). Solo se acepta NIO.`);
    }
    const provider = String(payload.provider || 'generic').trim().toLowerCase();
    const externalProviderRef = String(payload.externalProviderRef || '')
        .trim()
        .slice(0, 128);
    const bodyHash = crypto
        .createHash('sha256')
        .update(rawBody)
        .digest('hex')
        .slice(0, 16);
    const eventId = payload.eventId
        ? (0, webhookSecurity_1.sanitizeWebhookId)(payload.eventId, 'evt')
        : (0, webhookSecurity_1.makeBoundedId)('evt_tx', `${txIdCandidate}_${rawStatus}_${bodyHash}`);
    return firestoreDb.runTransaction(async (tx) => {
        const now = firestore_1.Timestamp.now();
        const txRef = firestoreDb.collection('transactions').doc(txIdCandidate);
        const eventRef = firestoreDb.collection('paymentWebhookEvents').doc(eventId);
        // 1. Todas las lecturas iniciales
        const [txSnap, eventSnap] = await Promise.all([
            tx.get(txRef),
            tx.get(eventRef),
        ]);
        if (!txSnap.exists) {
            throw new webhookSecurity_1.WebhookHttpError(404, 'TRANSACTION_NOT_FOUND', `No se encontró la transacción "${txIdCandidate}".`);
        }
        const txData = txSnap.data();
        const grossAmount = roundMoney(Number(txData.grossAmount || 0));
        if (typeof payload.amount === 'number' &&
            Number.isFinite(payload.amount) &&
            roundMoney(payload.amount) !== grossAmount) {
            throw new webhookSecurity_1.WebhookHttpError(400, 'TRANSACTION_AMOUNT_MISMATCH', `El monto recibido (C$${roundMoney(payload.amount).toFixed(2)}) no coincide con la transacción (C$${grossAmount.toFixed(2)}).`);
        }
        if (eventSnap.exists) {
            return {
                ok: true,
                alreadyProcessed: true,
                eventId,
                transactionId: txIdCandidate,
                deliveryId: String(txData.deliveryId || ''),
                status: txData.status,
            };
        }
        const nextStatus = isRejectedPayment ? txData.status : normalizedTxStatus;
        const deliveryId = String(txData.deliveryId || payload.deliveryId || '');
        const riderUid = String(txData.riderUid || '');
        const auditLedgerId = (0, webhookSecurity_1.makeBoundedId)('led_wh', `${txIdCandidate}_${eventId}`);
        // 2. Completar TODAS las lecturas restantes ANTES de cualquier tx.update / tx.set
        const delRef = !isRejectedPayment && deliveryId
            ? firestoreDb.collection('deliveries').doc(deliveryId)
            : null;
        const walletRef = riderUid
            ? firestoreDb.collection('wallets').doc(riderUid)
            : null;
        const [delSnap, walletSnap] = await Promise.all([
            delRef ? tx.get(delRef) : Promise.resolve(null),
            walletRef ? tx.get(walletRef) : Promise.resolve(null),
        ]);
        const currentBalance = roundMoney(Number(walletSnap?.exists ? walletSnap.data()?.balance || 0 : 0));
        // 3. Ejecutar escrituras atómicas
        if (!isRejectedPayment && txData.status !== nextStatus) {
            tx.update(txRef, {
                status: nextStatus,
                settlementId: txData.settlementId || auditLedgerId,
            });
        }
        if (delRef && delSnap?.exists) {
            tx.update(delRef, {
                settlementStatus: nextStatus === 'settled' ? 'settled' : 'unsettled',
                settledAt: delSnap.data()?.settledAt || now,
                updatedAt: now,
            });
        }
        tx.set(eventRef, {
            eventId,
            transactionId: txIdCandidate,
            provider: ['banpro', 'lafise', 'bac', 'card_gateway'].includes(provider)
                ? provider
                : 'generic',
            topupId: (0, webhookSecurity_1.sanitizeWebhookId)(deliveryId || txIdCandidate, 'tx'),
            uid: riderUid || 'system',
            status: isRejectedPayment
                ? 'rejected'
                : nextStatus === 'settled'
                    ? 'approved'
                    : 'pending',
            outcome: isRejectedPayment
                ? 'rejected'
                : nextStatus === 'settled'
                    ? 'credited'
                    : 'acknowledged_pending',
            amount: grossAmount,
            currency,
            externalProviderRef,
            ledgerEntryId: String(txData.settlementId || auditLedgerId),
            signatureVerified: true,
            receivedAt: now,
        });
        if (riderUid && isRejectedPayment) {
            tx.set(firestoreDb.collection('financialLedger').doc(auditLedgerId), {
                uid: riderUid,
                operationType: 'topup_rejected',
                referenceId: txIdCandidate,
                grossAmount,
                platformFee: 0,
                riderNetAmount: 0,
                feeRatePct: 0,
                balanceBefore: currentBalance,
                balanceAfter: currentBalance,
                status: 'rejected',
                sourceRef: `webhooks/${provider}/${eventId}`.slice(0, 160),
                idempotencyKey: auditLedgerId,
                actorUid: 'payment_provider_webhook',
                actorEmail: 'webhook@pagos.motomandados.app',
                note: (String(payload.note || '').trim() ||
                    `Notificación de fallo desde pasarela (${provider}) para ${txIdCandidate}`).slice(0, 300),
                createdAt: now,
            });
        }
        return {
            ok: true,
            alreadyProcessed: false,
            eventId,
            transactionId: txIdCandidate,
            deliveryId,
            status: nextStatus,
            amount: grossAmount,
        };
    });
}
exports.settleDelivery = (0, https_1.onCall)(async (request) => {
    if (!request.auth || request.auth.token.email_verified !== true) {
        throw new https_1.HttpsError('unauthenticated', 'Autenticación y correo verificado requeridos.');
    }
    const deliveryId = String(request.data?.deliveryId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const idempotencyKey = String(request.data?.idempotencyKey || `settle_${deliveryId}`).slice(0, 128);
    if (!deliveryId) {
        throw new https_1.HttpsError('invalid-argument', 'deliveryId requerido.');
    }
    const callerUid = request.auth.uid;
    const isAdmin = await assertAdminCaller(callerUid, request.auth.token.email, request.auth.token.admin);
    const txId = `tx_trip_${deliveryId}`.slice(0, 128);
    const ledgerId = `led_trip_${deliveryId}`.slice(0, 128);
    return db.runTransaction(async (tx) => {
        const now = firestore_1.Timestamp.now();
        const delRef = db.collection('deliveries').doc(deliveryId);
        const ledgerRef = db.collection('financialLedger').doc(ledgerId);
        const txRef = db.collection('transactions').doc(txId);
        const [delSnap, ledgerSnap] = await Promise.all([
            tx.get(delRef),
            tx.get(ledgerRef),
        ]);
        if (!delSnap.exists) {
            throw new https_1.HttpsError('not-found', 'Viaje no encontrado.');
        }
        const del = delSnap.data();
        if (!isAdmin && del.assignedRiderUid !== callerUid) {
            throw new https_1.HttpsError('permission-denied', 'Solo el conductor asignado o un admin puede liquidar.');
        }
        if (del.status === 'cancelled') {
            throw new https_1.HttpsError('failed-precondition', 'Un viaje cancelado no puede liquidarse.');
        }
        if (del.status === 'delivered' &&
            (del.settlementId === ledgerId || ledgerSnap.exists)) {
            return { ok: true, alreadySettled: true, settlementId: ledgerId };
        }
        if (del.status === 'delivered') {
            throw new https_1.HttpsError('already-exists', 'Este viaje ya fue completado anteriormente.');
        }
        const driverUid = String(del.assignedRiderUid || '');
        if (!driverUid) {
            throw new https_1.HttpsError('failed-precondition', 'El viaje no tiene conductor asignado.');
        }
        const [tariffSnap, walletSnap, riderSnap] = await Promise.all([
            tx.get(db.collection('settings').doc('tariffs')),
            tx.get(db.collection('wallets').doc(driverUid)),
            tx.get(db.collection('riders').doc(driverUid)),
        ]);
        const feeRate = Number(tariffSnap.data()?.platformFeePct ?? DEFAULT_FEE_PCT);
        const wallet = walletSnap.data() || {
            uid: driverUid,
            balance: 0,
            totalTopups: 0,
            totalEarned: 0,
            totalFeesDeducted: 0,
            pendingFees: 0,
            freeTripsBalance: 0,
            freeTripsEarned: 0,
            freeTripsUsed: 0,
            xpPoints: 0,
            currency: 'NIO',
        };
        const freeBalance = Math.max(0, Math.round(Number(wallet.freeTripsBalance || 0)));
        const useFreeTrip = freeBalance > 0;
        const effectiveRate = useFreeTrip ? 0 : feeRate;
        const gross = roundMoney(Number(del.totalFare || 0));
        if (gross < 50 || gross > 50000) {
            throw new https_1.HttpsError('failed-precondition', 'Tarifa del viaje fuera de rango válido.');
        }
        const platformFee = useFreeTrip
            ? 0
            : roundMoney((gross * effectiveRate) / 100);
        const riderNet = roundMoney(gross - platformFee);
        const balanceBefore = roundMoney(Math.max(0, Number(wallet.balance || 0)));
        const existingPendingFees = roundMoney(Math.max(0, Number(wallet.pendingFees || 0)));
        const commissionPaid = useFreeTrip
            ? 0
            : roundMoney(Math.min(balanceBefore, platformFee));
        const commissionPending = useFreeTrip
            ? 0
            : roundMoney(Math.max(0, platformFee - commissionPaid));
        const balanceAfter = roundMoney(balanceBefore - commissionPaid);
        const nextPendingFees = roundMoney(existingPendingFees + commissionPending);
        tx.update(delRef, {
            status: 'delivered',
            usedFreeTrip: useFreeTrip,
            feeRatePct: effectiveRate,
            platformFee,
            commissionPaid,
            commissionPending,
            riderEarnings: riderNet,
            settlementId: ledgerId,
            settlementStatus: 'settled',
            settledAt: now,
            deliveredAt: del.deliveredAt || now,
            updatedAt: now,
        });
        tx.set(txRef, {
            deliveryId,
            riderUid: driverUid,
            riderName: String(riderSnap.data()?.displayName || del.assignedRiderName || 'Conductor').slice(0, 80),
            motoName: String(riderSnap.data()?.motoName || del.assignedMotoName || 'Moto Mandados').slice(0, 80),
            departmentId: del.departmentId || 'dept_centro',
            serviceCategory: del.serviceCategory || 'delivery',
            serviceType: del.serviceType,
            isUrgent: Boolean(del.isUrgent),
            distanceKm: Number(del.distanceKm || 0),
            baseFare: Number(del.baseFare || 0),
            distanceFare: Number(del.distanceFare || 0),
            urgentSurcharge: Number(del.urgentSurcharge || 0),
            grossAmount: gross,
            platformFee,
            commissionPaid,
            commissionPending,
            riderNetAmount: riderNet,
            usedFreeTrip: useFreeTrip,
            feeRatePct: effectiveRate,
            settlementId: ledgerId,
            status: 'settled',
            createdAt: now,
        });
        tx.set(ledgerRef, {
            uid: driverUid,
            operationType: 'trip_settlement',
            referenceId: deliveryId,
            grossAmount: gross,
            platformFee,
            commissionPaid,
            commissionPending,
            riderNetAmount: riderNet,
            feeRatePct: effectiveRate,
            balanceBefore,
            balanceAfter,
            status: 'confirmed',
            sourceRef: `deliveries/${deliveryId}`,
            idempotencyKey,
            actorUid: callerUid,
            note: useFreeTrip
                ? `Liquidación con Viaje Gratis (0% comisión) · Tarifa C$${gross.toFixed(2)}`
                : commissionPending > 0
                    ? `Liquidación ${effectiveRate}% · Pagado C$${commissionPaid.toFixed(2)} · Pendiente C$${commissionPending.toFixed(2)}`
                    : `Liquidación estándar (${effectiveRate}% comisión) · Tarifa C$${gross.toFixed(2)}`,
            createdAt: now,
        });
        const walletRef = db.collection('wallets').doc(driverUid);
        if (walletSnap.exists) {
            tx.update(walletRef, {
                balance: balanceAfter,
                totalEarned: roundMoney(Number(wallet.totalEarned || 0) + riderNet),
                totalFeesDeducted: useFreeTrip
                    ? Number(wallet.totalFeesDeducted || 0)
                    : roundMoney(Number(wallet.totalFeesDeducted || 0) + commissionPaid),
                pendingFees: nextPendingFees,
                freeTripsBalance: useFreeTrip ? freeBalance - 1 : freeBalance,
                freeTripsUsed: useFreeTrip
                    ? Math.round(Number(wallet.freeTripsUsed || 0)) + 1
                    : Math.round(Number(wallet.freeTripsUsed || 0)),
                xpPoints: Math.round(Number(wallet.xpPoints || 0)) + 60,
                updatedAt: now,
            });
        }
        else {
            tx.set(walletRef, {
                uid: driverUid,
                balance: balanceAfter,
                totalTopups: Number(wallet.totalTopups || 0),
                totalEarned: roundMoney(Number(wallet.totalEarned || 0) + riderNet),
                totalFeesDeducted: useFreeTrip
                    ? Number(wallet.totalFeesDeducted || 0)
                    : roundMoney(Number(wallet.totalFeesDeducted || 0) + commissionPaid),
                pendingFees: nextPendingFees,
                freeTripsBalance: useFreeTrip ? freeBalance - 1 : freeBalance,
                freeTripsEarned: Math.round(Number(wallet.freeTripsEarned || 0)),
                freeTripsUsed: useFreeTrip
                    ? Math.round(Number(wallet.freeTripsUsed || 0)) + 1
                    : Math.round(Number(wallet.freeTripsUsed || 0)),
                xpPoints: Math.round(Number(wallet.xpPoints || 0)) + 60,
                currentRank: 'bronce',
                claimedRewardIds: [],
                currency: 'NIO',
                updatedAt: now,
            });
        }
        if (riderSnap.exists) {
            tx.update(db.collection('riders').doc(driverUid), {
                completedCount: Number(riderSnap.data()?.completedCount || 0) + 1,
                totalKm: roundMoney(Number(riderSnap.data()?.totalKm || 0) + Number(del.distanceKm || 0)),
                updatedAt: now,
            });
        }
        return {
            ok: true,
            alreadySettled: false,
            settlementId: ledgerId,
            platformFee,
            commissionPaid,
            commissionPending,
            riderNet,
        };
    });
});
exports.reviewTopup = (0, https_1.onCall)(async (request) => {
    if (!request.auth || request.auth.token.email_verified !== true) {
        throw new https_1.HttpsError('unauthenticated', 'Autenticación requerida.');
    }
    const isAdmin = await assertAdminCaller(request.auth.uid, request.auth.token.email, request.auth.token.admin);
    if (!isAdmin) {
        throw new https_1.HttpsError('permission-denied', 'Solo administradores pueden revisar recargas.');
    }
    const topupId = String(request.data?.topupId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const action = request.data?.action === 'reject' ? 'reject' : 'approve';
    const ledgerId = action === 'approve'
        ? `led_topup_${topupId}`
        : `led_topup_rej_${topupId}`;
    return db.runTransaction(async (tx) => {
        const now = firestore_1.Timestamp.now();
        const topupRef = db.collection('topups').doc(topupId);
        const ledgerRef = db.collection('financialLedger').doc(ledgerId);
        const [topupSnap, ledgerSnap] = await Promise.all([
            tx.get(topupRef),
            tx.get(ledgerRef),
        ]);
        if (!topupSnap.exists) {
            throw new https_1.HttpsError('not-found', 'Recarga no encontrada.');
        }
        const topup = topupSnap.data();
        if (topup.uid === request.auth.uid) {
            throw new https_1.HttpsError('permission-denied', 'No puedes aprobar ni rechazar tu propia recarga.');
        }
        if (topup.status === 'approved' && action === 'approve') {
            return { ok: true, alreadyProcessed: true };
        }
        if (topup.status !== 'pending' || ledgerSnap.exists) {
            throw new https_1.HttpsError('already-exists', 'La recarga ya fue finalizada.');
        }
        const walletRef = db.collection('wallets').doc(topup.uid);
        const walletSnap = await tx.get(walletRef);
        const wallet = walletSnap.data() || {
            balance: 0,
            totalTopups: 0,
            totalEarned: 0,
            totalFeesDeducted: 0,
            pendingFees: 0,
            currency: 'NIO',
        };
        const exactAmount = roundMoney(Number(topup.amount || 0));
        const balanceBefore = roundMoney(Number(wallet.balance || 0));
        const existingPendingFees = roundMoney(Math.max(0, Number(wallet.pendingFees || 0)));
        const balanceAfterTopup = action === 'approve'
            ? roundMoney(balanceBefore + exactAmount)
            : balanceBefore;
        const pendingCollected = action === 'approve'
            ? roundMoney(Math.min(balanceAfterTopup, existingPendingFees))
            : 0;
        const remainingPendingFees = roundMoney(Math.max(0, existingPendingFees - pendingCollected));
        const finalBalance = roundMoney(balanceAfterTopup - pendingCollected);
        tx.update(topupRef, {
            status: action === 'approve' ? 'approved' : 'rejected',
            reviewedByUid: request.auth.uid,
            reviewedByEmail: request.auth.token.email || '',
            reviewedAt: now,
            ledgerEntryId: ledgerId,
            updatedAt: now,
        });
        if (action === 'approve') {
            tx.set(walletRef, {
                uid: topup.uid,
                balance: finalBalance,
                totalTopups: roundMoney(Number(wallet.totalTopups || 0) + exactAmount),
                totalFeesDeducted: roundMoney(Number(wallet.totalFeesDeducted || 0) + pendingCollected),
                pendingFees: remainingPendingFees,
                updatedAt: now,
            }, { merge: true });
        }
        tx.set(ledgerRef, {
            uid: topup.uid,
            operationType: action === 'approve' ? 'topup_credit' : 'topup_rejected',
            referenceId: topupId,
            grossAmount: exactAmount,
            platformFee: 0,
            commissionPaid: 0,
            commissionPending: 0,
            riderNetAmount: action === 'approve' ? exactAmount : 0,
            feeRatePct: 0,
            balanceBefore,
            balanceAfter: balanceAfterTopup,
            status: action === 'approve' ? 'confirmed' : 'rejected',
            sourceRef: `topups/${topupId}`,
            idempotencyKey: ledgerId,
            actorUid: request.auth.uid,
            createdAt: now,
        });
        if (action === 'approve' && pendingCollected > 0) {
            const debtLedgerId = `led_debt_${topupId}`.slice(0, 128);
            tx.set(db.collection('financialLedger').doc(debtLedgerId), {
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
                balanceAfter: finalBalance,
                status: 'confirmed',
                sourceRef: `topups/${topupId}`,
                idempotencyKey: debtLedgerId,
                actorUid: request.auth.uid,
                note: `Cobro automático de comisiones pendientes (${topupId})`,
                createdAt: now,
            });
        }
        return {
            ok: true,
            alreadyProcessed: false,
            balanceAfter: finalBalance,
            pendingCollected,
            remainingPendingFees,
        };
    });
});
exports.syncAdminCustomClaims = (0, https_1.onCall)(async (request) => {
    if (!request.auth || request.auth.token.email_verified !== true) {
        throw new https_1.HttpsError('unauthenticated', 'Autenticación requerida.');
    }
    const isAdmin = await assertAdminCaller(request.auth.uid, request.auth.token.email, request.auth.token.admin);
    if (!isAdmin) {
        throw new https_1.HttpsError('permission-denied', 'No eres administrador.');
    }
    await (0, auth_1.getAuth)().setCustomUserClaims(request.auth.uid, { admin: true });
    return { ok: true, uid: request.auth.uid };
});
exports.paymentProviderWebhook = (0, https_1.onRequest)(async (req, res) => {
    if (req.method !== 'POST') {
        res.status(405).json({
            error: 'METHOD_NOT_ALLOWED',
            message: 'El webhook de pagos únicamente acepta peticiones POST.',
        });
        return;
    }
    const secret = process.env.PAYMENT_WEBHOOK_SECRET || '';
    if (!secret.trim()) {
        res.status(503).json({
            error: 'PAYMENT_WEBHOOK_NOT_CONFIGURED',
            message: 'El secreto PAYMENT_WEBHOOK_SECRET no está configurado en Cloud Functions.',
        });
        return;
    }
    const timestampHeader = (0, webhookSecurity_1.extractWebhookTimestamp)(req.headers);
    if (!(0, webhookSecurity_1.verifyWebhookTimestamp)(timestampHeader)) {
        res.status(401).json({
            error: 'WEBHOOK_TIMESTAMP_EXPIRED',
            message: 'La marca de tiempo del webhook expiró o es inválida.',
        });
        return;
    }
    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body || {}));
    // Verificación obligatoria de integridad HMAC-SHA256 sobre X-Hub-Signature-256
    if (!verifyHubSignature256(rawBody, req.headers, secret)) {
        res.status(401).json({
            error: 'INVALID_WEBHOOK_SIGNATURE',
            message: 'Encabezado X-Hub-Signature-256 inválido o ausente contra PAYMENT_WEBHOOK_SECRET.',
        });
        return;
    }
    try {
        const rawText = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
        let parsedJson;
        try {
            const candidate = JSON.parse(rawText);
            if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
                throw new Error('NOT_OBJECT');
            }
            parsedJson = candidate;
        }
        catch {
            throw new webhookSecurity_1.WebhookHttpError(400, 'INVALID_WEBHOOK_JSON', 'El payload del webhook no contiene un JSON válido.');
        }
        // Flujo 1: Solicitud de recarga en `topups/{topupId}` (acredita billetera + ledger)
        if (parsedJson.topupId) {
            const event = (0, webhookSecurity_1.parsePaymentWebhookPayload)(rawBody);
            const result = await (0, paymentWebhookProcessor_1.processPaymentWebhookEvent)(createAdminWebhookAdapter(db), event);
            res.status(200).json({ ...result, verified: true });
            return;
        }
        // Flujo 2: Actualización de estado de transacción existente en `transactions/{transactionId}`
        const txResult = await processTransactionStatusWebhook(db, parsedJson, rawBody);
        res.status(200).json({ ...txResult, verified: true });
    }
    catch (err) {
        if (err instanceof webhookSecurity_1.WebhookHttpError) {
            res.status(err.statusCode).json({ error: err.code, message: err.message });
            return;
        }
        const message = err instanceof Error ? err.message : 'Error procesando webhook financiero.';
        res.status(500).json({ error: 'WEBHOOK_INTERNAL_ERROR', message });
    }
});
async function handleBanproWebhookHttp(req, res, options) {
    if (req.method !== 'POST') {
        res.status(405).json({
            error: 'METHOD_NOT_ALLOWED',
            message: 'El endpoint /api/finance/webhooks/banpro solo acepta peticiones POST.',
        });
        return;
    }
    const secret = options?.secret ?? process.env.PAYMENT_WEBHOOK_SECRET ?? '';
    if (!secret.trim()) {
        res.status(503).json({
            error: 'PAYMENT_WEBHOOK_NOT_CONFIGURED',
            message: 'El secreto PAYMENT_WEBHOOK_SECRET no está configurado en Cloud Functions.',
        });
        return;
    }
    const timestampHeader = (0, webhookSecurity_1.extractWebhookTimestamp)(req.headers);
    if (!(0, webhookSecurity_1.verifyWebhookTimestamp)(timestampHeader)) {
        res.status(401).json({
            error: 'WEBHOOK_TIMESTAMP_EXPIRED',
            message: 'La marca de tiempo del webhook Banpro expiró o es inválida.',
        });
        return;
    }
    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body || {}));
    if (!verifyHubSignature256(rawBody, req.headers, secret)) {
        res.status(401).json({
            error: 'INVALID_WEBHOOK_SIGNATURE',
            message: 'Firma HMAC-SHA256 inválida o ausente contra PAYMENT_WEBHOOK_SECRET.',
        });
        return;
    }
    try {
        const result = await processBanproWebhook(options?.adapter ?? createAdminBanproAdapter(db), rawBody);
        res.status(200).json({ ...result, verified: true });
    }
    catch (err) {
        if (err instanceof webhookSecurity_1.WebhookHttpError) {
            res.status(err.statusCode).json({ error: err.code, message: err.message });
            return;
        }
        const message = err instanceof Error
            ? err.message
            : 'Error procesando notificación de Billetera Móvil Banpro.';
        res.status(500).json({ error: 'BANPRO_WEBHOOK_INTERNAL_ERROR', message });
    }
}
async function routeFinanceHttpRequest(req, res, options) {
    const cleanPath = String(req.path || req.url || '')
        .split('?')[0]
        .replace(/\/+$/, '');
    if (cleanPath === exports.BANPRO_WEBHOOK_ROUTE ||
        cleanPath === '/finance/webhooks/banpro') {
        await handleBanproWebhookHttp(req, res, options);
        return;
    }
    res.status(404).json({
        error: 'NOT_FOUND',
        message: `Ruta financiera no encontrada: ${cleanPath || '/'}`,
    });
}
/**
 * Endpoint HTTP dedicado `/api/finance/webhooks/banpro` (vía Hosting rewrite o router `/api`)
 * para recibir notificaciones firmadas desde Billetera Móvil Banpro.
 */
exports.api = (0, https_1.onRequest)(async (req, res) => {
    await routeFinanceHttpRequest(req, res);
});
/**
 * Función directa dedicada para el webhook de Billetera Móvil Banpro.
 */
exports.banproWebhook = (0, https_1.onRequest)(async (req, res) => {
    await handleBanproWebhookHttp(req, res);
});
//# sourceMappingURL=index.js.map