import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type App,
  applicationDefault,
  cert,
  getApp,
  getApps,
  initializeApp,
  type ServiceAccount,
} from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { type Firestore, getFirestore } from 'firebase-admin/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId: string;
}

function loadFirebaseAppletConfig(): FirebaseAppletConfig {
  const configPath = path.resolve(ROOT_DIR, 'firebase-applet-config.json');
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as Partial<FirebaseAppletConfig>;
    return {
      projectId: raw.projectId || 'trim-scarab-mdx1j',
      firestoreDatabaseId:
        raw.firestoreDatabaseId || 'ai-studio-684f38db-741a-43bc-a4f3-bd20358b160c',
    };
  } catch {
    return {
      projectId: 'trim-scarab-mdx1j',
      firestoreDatabaseId: 'ai-studio-684f38db-741a-43bc-a4f3-bd20358b160c',
    };
  }
}

export const FIREBASE_CONFIG = loadFirebaseAppletConfig();
export const PRIMARY_ADMIN_EMAIL = (process.env.PRIMARY_ADMIN_EMAIL || '').trim();

let cachedHasExplicitServiceAccount = false;
let cachedAdminApp: App | null = null;
let cachedAdminDb: Firestore | null = null;

function parseServiceAccountFromEnv(): ServiceAccount | null {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY?.trim();
  if (!raw) return null;
  try {
    if (raw.startsWith('{')) {
      return JSON.parse(raw) as ServiceAccount;
    }
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(ROOT_DIR, raw);
    if (fs.existsSync(resolved)) {
      return JSON.parse(fs.readFileSync(resolved, 'utf-8')) as ServiceAccount;
    }
  } catch (err) {
    console.warn('[firebaseAdmin] Invalid FIREBASE_SERVICE_ACCOUNT_KEY format:', err);
  }
  return null;
}

export function getFirebaseAdminApp(): App {
  if (cachedAdminApp) return cachedAdminApp;
  if (getApps().length > 0) {
    cachedAdminApp = getApp();
    return cachedAdminApp;
  }

  const sa = parseServiceAccountFromEnv();
  if (sa) {
    cachedHasExplicitServiceAccount = true;
    cachedAdminApp = initializeApp({
      credential: cert(sa),
      projectId: (sa as { project_id?: string }).project_id || FIREBASE_CONFIG.projectId,
    });
  } else {
    cachedAdminApp = initializeApp({
      credential: applicationDefault(),
      projectId: FIREBASE_CONFIG.projectId,
    });
  }
  return cachedAdminApp;
}

export function getAdminFirestore(): Firestore {
  if (cachedAdminDb) return cachedAdminDb;
  const app = getFirebaseAdminApp();
  cachedAdminDb = getFirestore(app, FIREBASE_CONFIG.firestoreDatabaseId);
  return cachedAdminDb;
}

export function hasAdminSdkWriteAccess(): boolean {
  getFirebaseAdminApp();
  if (cachedHasExplicitServiceAccount) return true;
  const gcpProject =
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GCLOUD_PROJECT ||
    process.env.GCP_PROJECT ||
    '';
  return gcpProject === FIREBASE_CONFIG.projectId;
}

export interface DecodedCaller {
  uid: string;
  email: string;
  emailVerified: boolean;
  isAdminClaim: boolean;
  isAdmin: boolean;
  rawToken: string;
}

interface CertCache {
  certs: Record<string, string>;
  expiresAtMs: number;
}

let googleCertCache: CertCache | null = null;

async function fetchGooglePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (googleCertCache && now < googleCertCache.expiresAtMs) {
    return googleCertCache.certs;
  }

  const res = await fetch(
    'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase public keys (${res.status})`);
  }

  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cacheControl);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
  const certs = (await res.json()) as Record<string, string>;

  googleCertCache = {
    certs,
    expiresAtMs: now + Math.max(60, maxAgeSec) * 1000,
  };
  return certs;
}

function decodeBase64Url(input: string): Buffer {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

export async function verifyFirebaseJwtStandalone(
  idToken: string,
  expectedProjectId = FIREBASE_CONFIG.projectId
): Promise<{
  uid: string;
  email: string;
  email_verified: boolean;
  admin?: boolean;
}> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed Firebase ID token');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(decodeBase64Url(headerB64).toString('utf8')) as {
    alg?: string;
    kid?: string;
  };
  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported token algorithm or missing kid');
  }

  const certs = await fetchGooglePublicCerts();
  const pem = certs[header.kid];
  if (!pem) {
    googleCertCache = null;
    const refreshed = await fetchGooglePublicCerts();
    if (!refreshed[header.kid]) {
      throw new Error('Unknown signing key ID');
    }
    return verifyWithCert(headerB64, payloadB64, sigB64, refreshed[header.kid], expectedProjectId);
  }
  return verifyWithCert(headerB64, payloadB64, sigB64, pem, expectedProjectId);
}

function verifyWithCert(
  headerB64: string,
  payloadB64: string,
  sigB64: string,
  pem: string,
  expectedProjectId: string
) {
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const signature = decodeBase64Url(sigB64);
  if (!verifier.verify(pem, signature)) {
    throw new Error('Invalid Firebase ID token signature');
  }

  const payload = JSON.parse(decodeBase64Url(payloadB64).toString('utf8')) as {
    aud?: string;
    iss?: string;
    sub?: string;
    user_id?: string;
    exp?: number;
    iat?: number;
    email?: string;
    email_verified?: boolean;
    admin?: boolean;
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const expectedIssuer = `https://securetoken.google.com/${expectedProjectId}`;
  if (payload.aud !== expectedProjectId) {
    throw new Error('Invalid token audience');
  }
  if (payload.iss !== expectedIssuer) {
    throw new Error('Invalid token issuer');
  }
  const uid = payload.sub || payload.user_id || '';
  if (!uid || typeof uid !== 'string' || uid.length > 128) {
    throw new Error('Invalid token subject');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Firebase ID token expired');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Invalid token issued-at timestamp');
  }

  return {
    uid,
    email: typeof payload.email === 'string' ? payload.email : '',
    email_verified: payload.email_verified === true,
    admin: payload.admin === true,
  };
}

export async function verifyCallerFromAuthHeader(
  authHeader: string | undefined
): Promise<DecodedCaller> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new Error('MISSING_BEARER_TOKEN');
  }
  const rawToken = authHeader.slice('Bearer '.length).trim();
  if (!rawToken) {
    throw new Error('MISSING_BEARER_TOKEN');
  }

  let uid = '';
  let email = '';
  let emailVerified = false;
  let isAdminClaim = false;

  if (hasAdminSdkWriteAccess()) {
    const decoded = await getAuth(getFirebaseAdminApp()).verifyIdToken(rawToken);
    uid = decoded.uid;
    email = decoded.email || '';
    emailVerified = decoded.email_verified === true;
    isAdminClaim = decoded.admin === true;
  } else {
    const decoded = await verifyFirebaseJwtStandalone(rawToken);
    uid = decoded.uid;
    email = decoded.email;
    emailVerified = decoded.email_verified;
    isAdminClaim = decoded.admin === true;
  }

  let isAdmin =
    emailVerified &&
    (isAdminClaim ||
      (Boolean(PRIMARY_ADMIN_EMAIL) &&
        email.toLowerCase() === PRIMARY_ADMIN_EMAIL.toLowerCase()));

  if (!isAdmin && emailVerified) {
    try {
      if (hasAdminSdkWriteAccess()) {
        const adminDoc = await getAdminFirestore().collection('admins').doc(uid).get();
        if (adminDoc.exists) isAdmin = true;
      } else {
        const restUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
          FIREBASE_CONFIG.projectId
        )}/databases/${encodeURIComponent(
          FIREBASE_CONFIG.firestoreDatabaseId
        )}/documents/admins/${encodeURIComponent(uid)}`;
        const res = await fetch(restUrl, {
          headers: { Authorization: `Bearer ${rawToken}` },
        });
        if (res.ok) isAdmin = true;
      }
    } catch {
      // Non-fatal; default to claim/email check
    }
  }

  return {
    uid,
    email,
    emailVerified,
    isAdminClaim,
    isAdmin,
    rawToken,
  };
}

export async function provisionAdminCustomClaim(uid: string): Promise<{
  applied: boolean;
  reason?: string;
}> {
  if (!hasAdminSdkWriteAccess()) {
    return {
      applied: false,
      reason: 'FIREBASE_SERVICE_ACCOUNT_KEY_REQUIRED',
    };
  }
  const authClient = getAuth(getFirebaseAdminApp());
  const userRecord = await authClient.getUser(uid);
  if (userRecord.customClaims?.admin === true) {
    return { applied: true };
  }
  await authClient.setCustomUserClaims(uid, {
    ...(userRecord.customClaims || {}),
    admin: true,
  });
  return { applied: true };
}
