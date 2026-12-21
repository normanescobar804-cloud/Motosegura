import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import * as webpush from 'web-push';
import type { ViteDevServer } from 'vite';
import {
  FIREBASE_CONFIG,
  hasAdminSdkWriteAccess,
  provisionAdminCustomClaim,
  verifyCallerFromAuthHeader,
} from './server/firebaseAdmin.ts';
import {
  claimRewardTransaction,
  createFinanceStoreForCaller,
  createTopupRequestTransaction,
  FinanceHttpError,
  handlePaymentProviderWebhook,
  queryFinancialLedger,
  reviewTopupTransaction,
  settleDeliveryTransaction,
  updateDeliveryFareTransaction,
} from './server/financeService.ts';
import type { FinancialOperationType } from './src/types.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolvePort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return Number(process.env.PORT) || 3000;
}

const app = express();
const PORT = resolvePort();

app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  })
);

function sendFinanceError(res: express.Response, err: unknown) {
  if (err instanceof FinanceHttpError) {
    res.status(err.statusCode).json({ error: err.code, message: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : 'Error interno financiero';
  if (msg === 'MISSING_BEARER_TOKEN' || msg.includes('token') || msg.includes('JWT') || msg.includes('expired')) {
    res.status(401).json({ error: 'UNAUTHORIZED', message: 'Sesión inválida o expirada. Inicia sesión nuevamente.' });
    return;
  }
  res.status(500).json({ error: 'FINANCE_INTERNAL_ERROR', message: msg });
}

function getMapsApiKey(): string {
  return (
    process.env.GOOGLE_MAPS_API_KEY ||
    process.env.VITE_GOOGLE_MAPS_API_KEY ||
    ''
  );
}

// --- Web Push (VAPID) Configuration & Subscription Store ---
const VAPID_FILE = path.resolve(__dirname, '.vapid-keys.json');
const SUBSCRIPTIONS_FILE = path.resolve(__dirname, '.push-subscriptions.json');

interface StoredPushSubscription {
  uid: string;
  departmentId: string;
  userMode: 'driver' | 'passenger';
  urgentEnabled: boolean;
  dailyEarningsEnabled?: boolean;
  dailyEarningsTime?: string;
  timezoneOffsetMinutes?: number;
  dailySummaryText?: string;
  lastDailySentKey?: string;
  subscription: webpush.PushSubscription;
  updatedAt: number;
}

function loadOrCreateVapidKeys(): { publicKey: string; privateKey: string } {
  const envPublic = process.env.VAPID_PUBLIC_KEY?.trim();
  const envPrivate = process.env.VAPID_PRIVATE_KEY?.trim();
  if (envPublic && envPrivate) {
    return { publicKey: envPublic, privateKey: envPrivate };
  }

  try {
    if (fs.existsSync(VAPID_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf-8')) as {
        publicKey?: string;
        privateKey?: string;
      };
      if (parsed.publicKey && parsed.privateKey) {
        return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
      }
    }
  } catch {
    // Regenerate if unreadable
  }

  const generated = webpush.generateVAPIDKeys();
  try {
    fs.writeFileSync(VAPID_FILE, JSON.stringify(generated, null, 2), 'utf-8');
  } catch {
    // Non-fatal in read-only filesystem
  }
  return generated;
}

const vapidKeys = loadOrCreateVapidKeys();
webpush.setVapidDetails(
  'mailto:soporte@motomandados.app',
  vapidKeys.publicKey,
  vapidKeys.privateKey
);

function loadSubscriptions(): Map<string, StoredPushSubscription> {
  const map = new Map<string, StoredPushSubscription>();
  try {
    if (fs.existsSync(SUBSCRIPTIONS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(SUBSCRIPTIONS_FILE, 'utf-8')) as StoredPushSubscription[];
      if (Array.isArray(raw)) {
        raw.forEach((item) => {
          if (item?.subscription?.endpoint) {
            map.set(item.subscription.endpoint, item);
          }
        });
      }
    }
  } catch {
    // Ignore corrupt cache file
  }
  return map;
}

const pushSubscriptions = loadSubscriptions();

function persistSubscriptions() {
  try {
    fs.writeFileSync(
      SUBSCRIPTIONS_FILE,
      JSON.stringify(Array.from(pushSubscriptions.values()), null, 2),
      'utf-8'
    );
  } catch {
    // Ignore non-fatal write errors
  }
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'moto-mandados-api' });
});

app.get('/api/finance/health', (_req, res) => {
  res.json({
    ok: true,
    projectId: FIREBASE_CONFIG.projectId,
    databaseId: FIREBASE_CONFIG.firestoreDatabaseId,
    adminSdkConfigured: hasAdminSdkWriteAccess(),
    webhookConfigured: Boolean(process.env.PAYMENT_WEBHOOK_SECRET?.trim()),
    authoritativeFeePct: 3,
  });
});

app.post('/api/finance/admin/sync-claims', async (req, res) => {
  try {
    const caller = await verifyCallerFromAuthHeader(req.headers.authorization);
    if (!caller.isAdmin) {
      res.status(403).json({ error: 'ADMIN_REQUIRED', message: 'Solo administradores pueden sincronizar claims.' });
      return;
    }
    const result = await provisionAdminCustomClaim(caller.uid);
    res.json({ ok: true, ...result });
  } catch (err) {
    sendFinanceError(res, err);
  }
});

app.post('/api/finance/trips/:deliveryId/settle', async (req, res) => {
  try {
    const caller = await verifyCallerFromAuthHeader(req.headers.authorization);
    const store = createFinanceStoreForCaller(caller);
    const body = (req.body || {}) as { idempotencyKey?: string };
    const result = await settleDeliveryTransaction(store, caller, {
      deliveryId: req.params.deliveryId,
      idempotencyKey: body.idempotencyKey,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    sendFinanceError(res, err);
  }
});

app.post('/api/finance/trips/:deliveryId/fare', async (req, res) => {
  try {
    const caller = await verifyCallerFromAuthHeader(req.headers.authorization);
    const store = createFinanceStoreForCaller(caller);
    const body = (req.body || {}) as { totalFare?: number };
    const delivery = await updateDeliveryFareTransaction(store, caller, {
      deliveryId: req.params.deliveryId,
      newTotalFare: Number(body.totalFare),
    });
    res.json({ ok: true, delivery });
  } catch (err) {
    sendFinanceError(res, err);
  }
});

app.post('/api/finance/topups', async (req, res) => {
  try {
    const caller = await verifyCallerFromAuthHeader(req.headers.authorization);
    const store = createFinanceStoreForCaller(caller);
    const body = (req.body || {}) as {
      amount?: number;
      method?: 'qr' | 'bank_transfer' | 'banpro_wallet';
      bankName?: string;
      accountHolder?: string;
      accountLast4?: string;
      transferReference?: string;
      destinationBank?: string;
    };
    const topup = await createTopupRequestTransaction(store, caller, {
      amount: Number(body.amount),
      method: body.method,
      bankName: body.bankName,
      accountHolder: body.accountHolder,
      accountLast4: body.accountLast4,
      transferReference: body.transferReference,
      destinationBank: body.destinationBank,
    });
    res.status(201).json({ ok: true, topup });
  } catch (err) {
    sendFinanceError(res, err);
  }
});

app.post('/api/finance/topups/:topupId/review', async (req, res) => {
  try {
    const caller = await verifyCallerFromAuthHeader(req.headers.authorization);
    const store = createFinanceStoreForCaller(caller);
    const body = (req.body || {}) as {
      action?: 'approve' | 'reject';
      reviewNote?: string;
    };
    const result = await reviewTopupTransaction(store, caller, {
      topupId: req.params.topupId,
      action: body.action === 'reject' ? 'reject' : 'approve',
      reviewNote: body.reviewNote,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    sendFinanceError(res, err);
  }
});

app.post('/api/finance/rewards/claim', async (req, res) => {
  try {
    const caller = await verifyCallerFromAuthHeader(req.headers.authorization);
    const store = createFinanceStoreForCaller(caller);
    const body = (req.body || {}) as { rewardId?: string };
    const result = await claimRewardTransaction(store, caller, {
      rewardId: String(body.rewardId || ''),
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    sendFinanceError(res, err);
  }
});

app.get('/api/finance/admin/summary', async (req, res) => {
  try {
    const caller = await verifyCallerFromAuthHeader(req.headers.authorization);
    if (!caller.isAdmin) {
      res.status(403).json({
        error: 'ADMIN_REQUIRED',
        message: 'Solo administradores pueden consultar el resumen financiero global.',
      });
      return;
    }

    const store = createFinanceStoreForCaller(caller);
    const [ledgerDocs, topupDocs, walletDocs] = await Promise.all([
      store.listCollection('financialLedger'),
      store.listCollection('topups'),
      store.listCollection('wallets'),
    ]);

    const toMs = (value: unknown): number => {
      if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
      if (typeof value === 'string') {
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? parsed : 0;
      }
      if (value instanceof Date) return value.getTime();
      if (value && typeof value === 'object') {
        const timestamp = value as { toMillis?: () => number; seconds?: number; _seconds?: number };
        if (typeof timestamp.toMillis === 'function') return timestamp.toMillis();
        if (typeof timestamp.seconds === 'number') return timestamp.seconds * 1000;
        if (typeof timestamp._seconds === 'number') return timestamp._seconds * 1000;
      }
      return 0;
    };
    const money = (value: unknown) => {
      const amount = Number(value || 0);
      return Number.isFinite(amount) ? Math.round((amount + Number.EPSILON) * 100) / 100 : 0;
    };

    const now = Date.now();
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const weekStart = new Date(dayStart);
    weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
    const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const confirmedTrips = ledgerDocs.filter((doc) =>
      doc.data.operationType === 'trip_settlement' && doc.data.status === 'confirmed'
    );
    const feeInPeriod = (start: number) =>
      money(confirmedTrips.reduce((sum, doc) =>
        toMs(doc.data.createdAt) >= start && toMs(doc.data.createdAt) <= now
          ? sum + Number(doc.data.platformFee || 0)
          : sum, 0
      ));
    const pendingTopups = topupDocs.filter((doc) => doc.data.status === 'pending');
    const approvedTopups = topupDocs.filter((doc) => doc.data.status === 'approved');
    const pendingFees = walletDocs.reduce((sum, doc) => sum + Math.max(0, Number(doc.data.pendingFees || 0)), 0);

    res.json({
      ok: true,
      currency: 'NIO',
      commissionRatePct: 3,
      trips: {
        completed: confirmedTrips.length,
        today: confirmedTrips.filter((doc) => toMs(doc.data.createdAt) >= dayStart.getTime()).length,
        thisWeek: confirmedTrips.filter((doc) => toMs(doc.data.createdAt) >= weekStart.getTime()).length,
        thisMonth: confirmedTrips.filter((doc) => toMs(doc.data.createdAt) >= monthStart.getTime()).length,
      },
      commissions: {
        totalCollected: money(confirmedTrips.reduce((sum, doc) => sum + Number(doc.data.platformFee || 0), 0)),
        today: feeInPeriod(dayStart.getTime()),
        thisWeek: feeInPeriod(weekStart.getTime()),
        thisMonth: feeInPeriod(monthStart.getTime()),
        pendingFromDrivers: money(pendingFees),
      },
      topups: {
        approvedCount: approvedTopups.length,
        approvedAmount: money(approvedTopups.reduce((sum, doc) => sum + Number(doc.data.amount || 0), 0)),
        pendingCount: pendingTopups.length,
        pendingAmount: money(pendingTopups.reduce((sum, doc) => sum + Number(doc.data.amount || 0), 0)),
      },
      generatedAt: new Date(now).toISOString(),
    });
  } catch (err) {
    sendFinanceError(res, err);
  }
});

app.get('/api/finance/ledger', async (req, res) => {
  try {
    const caller = await verifyCallerFromAuthHeader(req.headers.authorization);
    const store = createFinanceStoreForCaller(caller);
    const riderUid = typeof req.query.riderUid === 'string' ? req.query.riderUid : undefined;
    const operationType =
      typeof req.query.operationType === 'string'
        ? (req.query.operationType as FinancialOperationType)
        : undefined;
    const fromMs = typeof req.query.fromMs === 'string' ? Number(req.query.fromMs) : undefined;
    const toMs = typeof req.query.toMs === 'string' ? Number(req.query.toMs) : undefined;

    const report = await queryFinancialLedger(store, caller, {
      riderUid,
      operationType,
      fromMs: Number.isFinite(fromMs) ? fromMs : undefined,
      toMs: Number.isFinite(toMs) ? toMs : undefined,
    });
    res.json({ ok: true, ...report });
  } catch (err) {
    sendFinanceError(res, err);
  }
});

app.post('/api/finance/webhooks/payment-provider', async (req, res) => {
  try {
    const rawBody =
      (req as express.Request & { rawBody?: Buffer }).rawBody ||
      JSON.stringify(req.body || {});
    const signature =
      req.header('x-hub-signature-256') ||
      req.header('x-payment-signature') ||
      req.header('x-webhook-signature') ||
      undefined;
    const store = createFinanceStoreForCaller();
    const result = await handlePaymentProviderWebhook(
      store,
      rawBody,
      signature,
      process.env.PAYMENT_WEBHOOK_SECRET
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    sendFinanceError(res, err);
  }
});

app.post('/api/finance/webhooks/banpro', async (req, res) => {
  try {
    const rawBody =
      (req as express.Request & { rawBody?: Buffer }).rawBody ||
      JSON.stringify(req.body || {});
    const signature =
      req.header('x-hub-signature-256') ||
      req.header('x-banpro-signature') ||
      req.header('x-payment-signature') ||
      req.header('x-webhook-signature') ||
      undefined;
    const store = createFinanceStoreForCaller();
    const result = await handlePaymentProviderWebhook(
      store,
      rawBody,
      signature,
      process.env.PAYMENT_WEBHOOK_SECRET
    );
    res.json({ ok: true, provider: 'banpro', ...result });
  } catch (err) {
    sendFinanceError(res, err);
  }
});

app.get('/api/config/maps', (_req, res) => {
  const apiKey = getMapsApiKey();
  res.json({ apiKey });
});

app.get('/api/push/vapid-public-key', (_req, res) => {
  res.json({
    enabled: true,
    publicKey: vapidKeys.publicKey,
    subscriberCount: pushSubscriptions.size,
  });
});

app.post('/api/push/subscribe', (req, res) => {
  const body = req.body as {
    uid?: string;
    departmentId?: string;
    userMode?: 'driver' | 'passenger';
    urgentEnabled?: boolean;
    dailyEarningsEnabled?: boolean;
    dailyEarningsTime?: string;
    timezoneOffsetMinutes?: number;
    dailySummaryText?: string;
    subscription?: webpush.PushSubscription;
  };

  const endpoint = body?.subscription?.endpoint;
  const keys = body?.subscription?.keys;
  if (
    !body?.uid ||
    typeof body.uid !== 'string' ||
    !endpoint ||
    typeof endpoint !== 'string' ||
    !endpoint.startsWith('https://') ||
    !keys?.p256dh ||
    !keys?.auth
  ) {
    res.status(400).json({ error: 'INVALID_PUSH_SUBSCRIPTION' });
    return;
  }

  const prev = pushSubscriptions.get(endpoint);
  const validTime =
    typeof body.dailyEarningsTime === 'string' &&
    /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(body.dailyEarningsTime)
      ? body.dailyEarningsTime
      : prev?.dailyEarningsTime || '20:00';
  const keepLastSent =
    prev?.dailyEarningsTime === validTime ? prev?.lastDailySentKey : undefined;

  pushSubscriptions.set(endpoint, {
    uid: body.uid.slice(0, 128),
    departmentId: String(body.departmentId || 'all').slice(0, 64),
    userMode: body.userMode === 'passenger' ? 'passenger' : 'driver',
    urgentEnabled: body.urgentEnabled !== false,
    dailyEarningsEnabled: Boolean(body.dailyEarningsEnabled),
    dailyEarningsTime: validTime,
    timezoneOffsetMinutes:
      typeof body.timezoneOffsetMinutes === 'number' &&
      Number.isFinite(body.timezoneOffsetMinutes)
        ? body.timezoneOffsetMinutes
        : prev?.timezoneOffsetMinutes ?? 0,
    dailySummaryText:
      typeof body.dailySummaryText === 'string'
        ? body.dailySummaryText.slice(0, 240)
        : prev?.dailySummaryText || '',
    lastDailySentKey: keepLastSent,
    subscription: {
      endpoint,
      keys: {
        p256dh: String(keys.p256dh),
        auth: String(keys.auth),
      },
    },
    updatedAt: Date.now(),
  });
  persistSubscriptions();
  res.json({ ok: true, subscriberCount: pushSubscriptions.size });
});

app.post('/api/push/unsubscribe', (req, res) => {
  const body = req.body as { endpoint?: string; uid?: string };
  let removed = 0;
  if (body?.endpoint && pushSubscriptions.has(body.endpoint)) {
    pushSubscriptions.delete(body.endpoint);
    removed += 1;
  }
  if (body?.uid) {
    for (const [ep, entry] of pushSubscriptions.entries()) {
      if (entry.uid === body.uid) {
        pushSubscriptions.delete(ep);
        removed += 1;
      }
    }
  }
  if (removed > 0) persistSubscriptions();
  res.json({ ok: true, removed });
});

app.post('/api/push/urgent-broadcast', async (req, res) => {
  const body = req.body as {
    deliveryId?: string;
    title?: string;
    body?: string;
    departmentId?: string;
    senderUid?: string;
    testOnlyForUid?: string;
  };

  const cleanTitle = String(body?.title || 'Entrega Urgente · Moto Mandados').slice(0, 120);
  const cleanBody = String(
    body?.body || 'Nueva solicitud urgente disponible para tu motocicleta.'
  ).slice(0, 240);
  const deliveryId = String(body?.deliveryId || '').slice(0, 128);
  const targetDept = String(body?.departmentId || 'all').slice(0, 64);

  const payload = JSON.stringify({
    title: cleanTitle,
    body: cleanBody,
    tag: deliveryId ? `urgent-${deliveryId}` : `urgent-test-${Date.now()}`,
    deliveryId,
    isUrgent: true,
    url: '/',
  });

  const targets: Array<[string, StoredPushSubscription]> = [];
  for (const [ep, entry] of pushSubscriptions.entries()) {
    if (body?.testOnlyForUid) {
      if (entry.uid === body.testOnlyForUid) {
        targets.push([ep, entry]);
      }
      continue;
    }
    if (!entry.urgentEnabled) continue;
    if (entry.userMode !== 'driver') continue;
    if (body?.senderUid && entry.uid === body.senderUid) continue;
    if (
      targetDept !== 'all' &&
      entry.departmentId !== 'all' &&
      entry.departmentId !== targetDept
    ) {
      continue;
    }
    targets.push([ep, entry]);
  }

  let sent = 0;
  let pruned = 0;
  await Promise.all(
    targets.map(async ([ep, entry]) => {
      try {
        await webpush.sendNotification(entry.subscription, payload, {
          urgency: 'high',
          TTL: 120,
        });
        sent += 1;
      } catch (err: unknown) {
        const statusCode =
          typeof err === 'object' && err !== null && 'statusCode' in err
            ? Number((err as { statusCode: number }).statusCode)
            : 0;
        if (statusCode === 404 || statusCode === 410) {
          pushSubscriptions.delete(ep);
          pruned += 1;
        }
      }
    })
  );

  if (pruned > 0) persistSubscriptions();
  res.json({ ok: true, sent, pruned, matchedTargets: targets.length });
});

// Scheduled daily earnings summary Web Push dispatcher (checks every 30 seconds)
setInterval(() => {
  if (pushSubscriptions.size === 0) return;
  const nowUtcMs = Date.now();
  let dirty = false;

  for (const [ep, entry] of pushSubscriptions.entries()) {
    if (!entry.dailyEarningsEnabled || !entry.dailyEarningsTime) continue;
    const match = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(entry.dailyEarningsTime);
    if (!match) continue;

    const schedMin = Number(match[1]) * 60 + Number(match[2]);
    const offsetMin = entry.timezoneOffsetMinutes ?? 0;
    const localDate = new Date(nowUtcMs - offsetMin * 60_000);
    const localMin = localDate.getUTCHours() * 60 + localDate.getUTCMinutes();
    const diff = localMin - schedMin;

    if (diff >= 0 && diff <= 2) {
      const y = localDate.getUTCFullYear();
      const m = String(localDate.getUTCMonth() + 1).padStart(2, '0');
      const d = String(localDate.getUTCDate()).padStart(2, '0');
      const sentKey = `${y}-${m}-${d}@${entry.dailyEarningsTime}`;
      if (entry.lastDailySentKey === sentKey) continue;

      entry.lastDailySentKey = sentKey;
      dirty = true;

      const payload = JSON.stringify({
        title: '💰 Resumen Diario de Ganancias · Moto Mandados',
        body:
          entry.dailySummaryText ||
          'Tu resumen diario de ganancias y saldo operativo está disponible.',
        tag: `daily-summary-${y}-${m}-${d}`,
        isUrgent: false,
        url: '/',
      });

      void webpush
        .sendNotification(entry.subscription, payload, {
          urgency: 'normal',
          TTL: 300,
        })
        .catch((err: unknown) => {
          const statusCode =
            typeof err === 'object' && err !== null && 'statusCode' in err
              ? Number((err as { statusCode: number }).statusCode)
              : 0;
          if (statusCode === 404 || statusCode === 410) {
            pushSubscriptions.delete(ep);
            persistSubscriptions();
          }
        });
    }
  }

  if (dirty) persistSubscriptions();
}, 30_000);

interface WaypointInput {
  lat: number;
  lng: number;
  label?: string;
}

interface OptimizeRouteBody {
  origin: WaypointInput;
  destination: WaypointInput;
  intermediates?: WaypointInput[];
  travelMode?: 'TWO_WHEELER' | 'DRIVE';
  routingPreference?: 'TRAFFIC_AWARE' | 'TRAFFIC_AWARE_OPTIMAL' | 'TRAFFIC_UNAWARE';
  includeAlternatives?: boolean;
}

app.post('/api/routes/optimize', async (req, res) => {
  const apiKey = getMapsApiKey();
  if (!apiKey) {
    res.status(503).json({
      error: 'GOOGLE_MAPS_API_KEY_MISSING',
      message: 'Google Maps API key is not configured on the server.',
    });
    return;
  }

  const body = req.body as OptimizeRouteBody;
  if (
    !body?.origin ||
    typeof body.origin.lat !== 'number' ||
    typeof body.origin.lng !== 'number' ||
    !body?.destination ||
    typeof body.destination.lat !== 'number' ||
    typeof body.destination.lng !== 'number'
  ) {
    res.status(400).json({ error: 'INVALID_WAYPOINTS' });
    return;
  }

  const intermediates = Array.isArray(body.intermediates)
    ? body.intermediates.slice(0, 15).map((pt) => ({
        location: {
          latLng: { latitude: pt.lat, longitude: pt.lng },
        },
      }))
    : [];

  const requestedPreference =
    body.routingPreference === 'TRAFFIC_AWARE_OPTIMAL' ||
    body.routingPreference === 'TRAFFIC_UNAWARE'
      ? body.routingPreference
      : 'TRAFFIC_AWARE';

  const callComputeRoutes = async (
    travelMode: 'TWO_WHEELER' | 'DRIVE',
    options: {
      routingPreference: 'TRAFFIC_AWARE' | 'TRAFFIC_AWARE_OPTIMAL' | 'TRAFFIC_UNAWARE';
      withTrafficPolyline: boolean;
      withAlternatives: boolean;
    }
  ) => {
    const payload: Record<string, unknown> = {
      origin: {
        location: {
          latLng: { latitude: body.origin.lat, longitude: body.origin.lng },
        },
      },
      destination: {
        location: {
          latLng: { latitude: body.destination.lat, longitude: body.destination.lng },
        },
      },
      travelMode,
      routingPreference: options.routingPreference,
    };

    if (intermediates.length > 0) {
      payload.intermediates = intermediates;
      payload.optimizeWaypointOrder = true;
    } else if (options.withAlternatives) {
      // computeAlternativeRoutes cannot be combined with optimizeWaypointOrder
      payload.computeAlternativeRoutes = true;
    }

    if (
      options.withTrafficPolyline &&
      options.routingPreference !== 'TRAFFIC_UNAWARE'
    ) {
      payload.extraComputations = ['TRAFFIC_ON_POLYLINE'];
    }

    const fieldMask = [
      'routes.duration',
      'routes.staticDuration',
      'routes.distanceMeters',
      'routes.routeLabels',
      'routes.polyline.encodedPolyline',
      'routes.legs.duration',
      'routes.legs.staticDuration',
      'routes.legs.distanceMeters',
      ...(options.withTrafficPolyline &&
      options.routingPreference !== 'TRAFFIC_UNAWARE'
        ? [
            'routes.travelAdvisory.speedReadingIntervals',
            'routes.legs.travelAdvisory.speedReadingIntervals',
          ]
        : []),
      ...(intermediates.length > 0 ? ['routes.optimizedIntermediateWaypointIndex'] : []),
    ].join(',');

    return fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-Maps-Solution-ID': 'gmp_mcp_codeassist_v1_aistudio',
        'X-Goog-FieldMask': fieldMask,
      },
      body: JSON.stringify(payload),
    });
  };

  try {
    const preferredMode = body.travelMode || 'TWO_WHEELER';
    const wantsAlternatives = Boolean(body.includeAlternatives) && intermediates.length === 0;

    let response = await callComputeRoutes(preferredMode, {
      routingPreference: requestedPreference,
      withTrafficPolyline: true,
      withAlternatives: wantsAlternatives,
    });

    // Fallback to DRIVE if TWO_WHEELER is unsupported in the requested region
    if (!response.ok && preferredMode === 'TWO_WHEELER' && response.status !== 429) {
      response = await callComputeRoutes('DRIVE', {
        routingPreference: requestedPreference,
        withTrafficPolyline: true,
        withAlternatives: wantsAlternatives,
      });
    }

    // Fallback without extraComputations/alternatives if regional road lacks TRAFFIC_ON_POLYLINE support
    if (!response.ok && response.status !== 429) {
      response = await callComputeRoutes('DRIVE', {
        routingPreference: 'TRAFFIC_AWARE',
        withTrafficPolyline: false,
        withAlternatives: false,
      });
    }

    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { raw: text };
    }

    if (!response.ok) {
      res.status(response.status).json(parsed);
      return;
    }

    res.json(parsed);
  } catch (error) {
    res.status(500).json({
      error: 'ROUTES_PROXY_ERROR',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

async function startServer() {
  const httpServer = http.createServer(app);
  let viteInstance: ViteDevServer | null = null;

  if (process.env.NODE_ENV !== 'production') {
    const disableHmr =
      process.env.DISABLE_HMR === 'true' || Boolean(process.env.K_SERVICE);
    const vitePromise = import('vite').then(async ({ createServer: createViteServer }) => {
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          hmr: disableHmr ? false : { server: httpServer },
          ws: disableHmr ? false : undefined,
          watch: disableHmr ? null : {},
        },
        appType: 'spa',
      });
      viteInstance = vite;
      return vite;
    });

    vitePromise.catch((err) => {
      console.error('Failed to initialize Vite dev middleware:', err);
    });

    if (disableHmr) {
      app.get('/@vite/client', (_req, res) => {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(`
const sheetsMap = new Map();
let lastInsertedStyle;
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    if (!lastInsertedStyle) {
      document.head.appendChild(style);
      setTimeout(() => { lastInsertedStyle = undefined; }, 0);
    } else {
      lastInsertedStyle.insertAdjacentElement('afterend', style);
    }
    lastInsertedStyle = style;
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style && style.parentNode) {
    style.parentNode.removeChild(style);
  }
  sheetsMap.delete(id);
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    prune() {},
    dispose() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url) {
  return url;
}
export class ErrorOverlay {}
`);
      });
    }

    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(PORT, '0.0.0.0', () => {
      httpServer.off('error', reject);
      console.log(`Moto Mandados server listening on http://0.0.0.0:${PORT}`);
      resolve();
    });
  });

  const shutdown = async () => {
    try {
      if (viteInstance) {
        await viteInstance.close();
      }
    } catch {
      // Ignore Vite close errors on exit
    }
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.once('SIGTERM', () => {
    void shutdown();
  });
  process.once('SIGINT', () => {
    void shutdown();
  });
}

startServer().catch((err) => {
  console.error('Fatal error starting Moto Mandados server:', err);
  process.exit(1);
});
