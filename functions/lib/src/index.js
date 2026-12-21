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
exports.paymentProviderWebhook = exports.syncAdminCustomClaims = exports.reviewTopup = exports.settleDelivery = void 0;
exports.verifyHubSignature256 = verifyHubSignature256;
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
const DEFAULT_FEE_PCT = 5;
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
        : (0, webhookSecurity_1.sanitizeWebhookId)(`evt_tx_${txIdCandidate}_${rawStatus}_${bodyHash}`, 'evt');
    return firestoreDb.runTransaction(async (tx) => {
        const now = firestore_1.Timestamp.now();
        const txRef = firestoreDb.collection('transactions').doc(txIdCandidate);
        const eventRef = firestoreDb.collection('paymentWebhookEvents').doc(eventId);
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
        const auditLedgerId = (0, webhookSecurity_1.sanitizeWebhookId)(`led_wh_${txIdCandidate}_${eventId}`, 'led');
        if (!isRejectedPayment && txData.status !== nextStatus) {
            tx.update(txRef, {
                status: nextStatus,
                settlementId: txData.settlementId || auditLedgerId,
            });
        }
        if (!isRejectedPayment && deliveryId) {
            const delRef = firestoreDb.collection('deliveries').doc(deliveryId);
            const delSnap = await tx.get(delRef);
            if (delSnap.exists) {
                tx.update(delRef, {
                    settlementStatus: nextStatus === 'settled' ? 'settled' : 'unsettled',
                    settledAt: delSnap.data()?.settledAt || now,
                    updatedAt: now,
                });
            }
        }
        const riderUid = String(txData.riderUid || '');
        let currentBalance = 0;
        if (riderUid) {
            const walletSnap = await tx.get(firestoreDb.collection('wallets').doc(riderUid));
            currentBalance = roundMoney(Number(walletSnap.data()?.balance || 0));
        }
        tx.set(eventRef, {
            eventId,
            provider: ['banpro', 'lafise', 'bac', 'card_gateway'].includes(provider)
                ? provider
                : 'generic',
            topupId: deliveryId || txIdCandidate,
            uid: riderUid || 'system',
            status: isRejectedPayment
                ? 'rejected'
                : nextStatus === 'settled'
                    ? 'approved'
                    : 'pending',
            outcome: isRejectedPayment ? 'rejected' : 'idempotent_duplicate',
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
                note: String(payload.note || '').trim().slice(0, 240) ||
                    `Notificación de fallo desde pasarela (${provider}) para ${txIdCandidate}`,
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
        const balanceBefore = roundMoney(Number(wallet.balance || 0));
        const balanceAfter = useFreeTrip
            ? balanceBefore
            : roundMoney(Math.max(0, balanceBefore - platformFee));
        tx.update(delRef, {
            status: 'delivered',
            usedFreeTrip: useFreeTrip,
            feeRatePct: effectiveRate,
            platformFee,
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
            riderName: riderSnap.data()?.displayName || del.assignedRiderName || 'Conductor',
            motoName: riderSnap.data()?.motoName || del.assignedMotoName || 'Moto Mandados',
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
            riderNetAmount: riderNet,
            feeRatePct: effectiveRate,
            balanceBefore,
            balanceAfter,
            status: 'confirmed',
            sourceRef: `deliveries/${deliveryId}`,
            idempotencyKey,
            actorUid: callerUid,
            createdAt: now,
        });
        tx.set(db.collection('wallets').doc(driverUid), {
            uid: driverUid,
            balance: balanceAfter,
            totalTopups: Number(wallet.totalTopups || 0),
            totalEarned: roundMoney(Number(wallet.totalEarned || 0) + riderNet),
            totalFeesDeducted: useFreeTrip
                ? Number(wallet.totalFeesDeducted || 0)
                : roundMoney(Number(wallet.totalFeesDeducted || 0) + platformFee),
            freeTripsBalance: useFreeTrip ? freeBalance - 1 : freeBalance,
            freeTripsUsed: useFreeTrip
                ? Math.round(Number(wallet.freeTripsUsed || 0)) + 1
                : Math.round(Number(wallet.freeTripsUsed || 0)),
            xpPoints: Math.round(Number(wallet.xpPoints || 0)) + 60,
            currency: 'NIO',
            updatedAt: now,
        }, { merge: true });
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
            currency: 'NIO',
        };
        const exactAmount = roundMoney(Number(topup.amount || 0));
        const balanceBefore = roundMoney(Number(wallet.balance || 0));
        const balanceAfter = action === 'approve'
            ? roundMoney(balanceBefore + exactAmount)
            : balanceBefore;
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
                balance: balanceAfter,
                totalTopups: roundMoney(Number(wallet.totalTopups || 0) + exactAmount),
                updatedAt: now,
            }, { merge: true });
        }
        tx.set(ledgerRef, {
            uid: topup.uid,
            operationType: action === 'approve' ? 'topup_credit' : 'topup_rejected',
            referenceId: topupId,
            grossAmount: exactAmount,
            platformFee: 0,
            riderNetAmount: action === 'approve' ? exactAmount : 0,
            feeRatePct: 0,
            balanceBefore,
            balanceAfter,
            status: action === 'approve' ? 'confirmed' : 'rejected',
            sourceRef: `topups/${topupId}`,
            idempotencyKey: ledgerId,
            actorUid: request.auth.uid,
            createdAt: now,
        });
        return { ok: true, alreadyProcessed: false, balanceAfter };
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
//# sourceMappingURL=index.js.map