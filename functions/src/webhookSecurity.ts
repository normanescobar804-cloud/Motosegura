import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export type WebhookProvider =
  | 'banpro'
  | 'lafise'
  | 'bac'
  | 'card_gateway'
  | 'generic';

export type WebhookPaymentStatus = 'approved' | 'rejected' | 'pending';

export interface PaymentWebhookEvent {
  eventId: string;
  transactionId?: string;
  provider: WebhookProvider;
  topupId: string;
  status: WebhookPaymentStatus;
  amount?: number;
  currency: string;
  externalProviderRef: string;
  note: string;
  providerTimestampMs?: number;
}

export class WebhookHttpError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const ALLOWED_PROVIDERS = new Set<WebhookProvider>([
  'banpro',
  'lafise',
  'bac',
  'card_gateway',
  'generic',
]);

export function roundMoney(val: number): number {
  return Number(val.toFixed(2));
}

export function sanitizeWebhookId(raw: unknown, prefix: string): string {
  const clean = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean) {
    return `${prefix}_${Date.now()}`.slice(0, 128);
  }
  return clean.slice(0, 128);
}

export function makeBoundedId(prefix: string, seed: string, maxLen = 128): string {
  const cleanSeed = String(seed ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  const candidate = `${prefix}_${cleanSeed || Date.now()}`;
  if (candidate.length <= maxLen) return candidate;
  const hash = crypto
    .createHash('sha256')
    .update(`${prefix}:${seed}`)
    .digest('hex')
    .slice(0, 20);
  const headLen = Math.max(1, maxLen - prefix.length - hash.length - 2);
  return `${prefix}_${cleanSeed.slice(0, headLen)}_${hash}`.slice(0, maxLen);
}

export function extractWebhookSignature(headers: IncomingHttpHeaders): string | undefined {
  const candidate =
    headers['x-hub-signature-256'] ??
    headers['x-payment-signature'] ??
    headers['x-webhook-signature'];

  if (Array.isArray(candidate)) {
    return candidate[0];
  }
  return typeof candidate === 'string' ? candidate : undefined;
}

export function extractWebhookTimestamp(headers: IncomingHttpHeaders): string | undefined {
  const candidate =
    headers['x-payment-timestamp'] ?? headers['x-webhook-timestamp'];
  if (Array.isArray(candidate)) {
    return candidate[0];
  }
  return typeof candidate === 'string' ? candidate : undefined;
}

export function computeWebhookSignature(
  rawBody: string | Buffer,
  secret: string
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
}

export function verifyHmacSha256Signature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  const cleanSecret = secret.trim();
  if (!cleanSecret || !signatureHeader) return false;

  const providedHex = signatureHeader.replace(/^sha256=/i, '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(providedHex)) {
    return false;
  }

  const expectedHex = computeWebhookSignature(rawBody, cleanSecret);
  const providedBuf = Buffer.from(providedHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  return (
    providedBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(providedBuf, expectedBuf)
  );
}

export function verifyWebhookTimestamp(
  timestampHeader: string | undefined,
  maxSkewSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000)
): boolean {
  if (!timestampHeader || !timestampHeader.trim()) {
    return true;
  }

  const raw = timestampHeader.trim();
  let eventSeconds = Number.NaN;

  if (/^\d{10,13}$/.test(raw)) {
    const numeric = Number(raw);
    eventSeconds = raw.length === 13 ? Math.floor(numeric / 1000) : numeric;
  } else {
    const parsedMs = Date.parse(raw);
    if (!Number.isNaN(parsedMs)) {
      eventSeconds = Math.floor(parsedMs / 1000);
    }
  }

  if (!Number.isFinite(eventSeconds)) {
    return false;
  }

  return Math.abs(nowSeconds - eventSeconds) <= maxSkewSeconds;
}

export function parsePaymentWebhookPayload(
  rawBody: string | Buffer
): PaymentWebhookEvent {
  let rawObj: Record<string, unknown>;
  try {
    const text =
      typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('NOT_AN_OBJECT');
    }
    rawObj = parsed as Record<string, unknown>;
  } catch {
    throw new WebhookHttpError(
      400,
      'INVALID_WEBHOOK_JSON',
      'El cuerpo del webhook no contiene un JSON válido.'
    );
  }

  const topupIdRaw = String(rawObj.topupId ?? '').trim();
  if (!VALID_ID_RE.test(topupIdRaw)) {
    throw new WebhookHttpError(
      400,
      'INVALID_WEBHOOK_PAYLOAD',
      'Falta un topupId válido en el payload del webhook.'
    );
  }

  const statusRaw = String(rawObj.status ?? '').trim().toLowerCase();
  if (
    statusRaw !== 'approved' &&
    statusRaw !== 'rejected' &&
    statusRaw !== 'pending'
  ) {
    throw new WebhookHttpError(
      400,
      'INVALID_WEBHOOK_STATUS',
      'El campo status debe ser "approved", "rejected" o "pending".'
    );
  }

  const providerCandidate = String(rawObj.provider ?? 'generic')
    .trim()
    .toLowerCase() as WebhookProvider;
  const provider: WebhookProvider = ALLOWED_PROVIDERS.has(providerCandidate)
    ? providerCandidate
    : 'generic';

  const currency = String(rawObj.currency ?? 'NIO').trim().toUpperCase();
  if (currency !== 'NIO') {
    throw new WebhookHttpError(
      400,
      'UNSUPPORTED_WEBHOOK_CURRENCY',
      `Moneda no soportada (${currency}). Solo se acepta NIO.`
    );
  }

  let amount: number | undefined;
  if (rawObj.amount !== undefined && rawObj.amount !== null) {
    const parsedAmount = Number(rawObj.amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 50000) {
      throw new WebhookHttpError(
        400,
        'INVALID_WEBHOOK_AMOUNT',
        'El monto enviado por la pasarela está fuera de rango válido.'
      );
    }
    amount = roundMoney(parsedAmount);
  }

  const rawTransactionId = String(
    rawObj.transactionId ?? rawObj.transaction_id ?? rawObj.txId ?? rawObj.tx_id ?? ''
  ).trim();
  const transactionId = rawTransactionId
    ? sanitizeWebhookId(rawTransactionId, 'tx')
    : undefined;

  const externalProviderRef = String(
    rawObj.externalProviderRef ?? rawTransactionId ?? ''
  )
    .trim()
    .slice(0, 128);
  const rawBodyHash = crypto
    .createHash('sha256')
    .update(rawBody)
    .digest('hex')
    .slice(0, 16);

  const eventId = rawObj.eventId
    ? sanitizeWebhookId(rawObj.eventId, 'evt')
    : transactionId
      ? makeBoundedId('evt', `${transactionId}_${statusRaw}`)
      : makeBoundedId('evt', `${topupIdRaw}_${statusRaw}_${rawBodyHash}`);

  const note = String(rawObj.note ?? '').trim().slice(0, 240);
  const providerTimestampMs =
    typeof rawObj.timestamp === 'number' && Number.isFinite(rawObj.timestamp)
      ? rawObj.timestamp
      : undefined;

  return {
    eventId,
    transactionId,
    provider,
    topupId: topupIdRaw,
    status: statusRaw,
    amount,
    currency,
    externalProviderRef,
    note,
    providerTimestampMs,
  };
}
