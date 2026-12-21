export interface PasswordStrengthAssessment {
  minLen: boolean;
  maxLen: boolean;
  hasLower: boolean;
  hasUpper: boolean;
  hasNumber: boolean;
  hasSymbol: boolean;
  notCommon: boolean;
  notContainsEmail: boolean;
  score: number;
  label: 'Muy débil' | 'Débil' | 'Media' | 'Fuerte' | 'Muy fuerte';
  isAcceptable: boolean;
}

export interface AuthLockState {
  attempts: number;
  lockedUntilMs: number;
}

export const AUTH_MAX_FAILED_ATTEMPTS = 5;

const COMMON_WEAK_PASSWORDS = new Set([
  '12345678',
  '123456789',
  '1234567890',
  'password',
  'password123',
  'contraseña',
  'contrasena',
  'qwerty123',
  'admin123',
  'motomandados',
  'nicaragua',
  'nicaragua1',
  'abc12345',
  'letmein1',
]);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isValidAuthEmail(email: string): boolean {
  const clean = email.trim().toLowerCase();
  if (clean.length < 5 || clean.length > 200) return false;
  return EMAIL_PATTERN.test(clean);
}

export function evaluatePasswordStrength(
  password: string,
  email = ''
): PasswordStrengthAssessment {
  const minLen = password.length >= 8;
  const maxLen = password.length <= 128;
  const hasLower = /[a-z]/.test(password);
  const hasUpper = /[A-Z]/.test(password);
  const hasNumber = /[0-9]/.test(password);
  const hasSymbol = /[^a-zA-Z0-9\s]/.test(password);

  const normalized = password.trim().toLowerCase();
  const notCommon =
    normalized.length > 0 && !COMMON_WEAK_PASSWORDS.has(normalized);

  const emailLocal = email.trim().toLowerCase().split('@')[0] || '';
  const notContainsEmail =
    emailLocal.length < 4 || !normalized.includes(emailLocal);

  let score = 0;
  if (minLen) score += 1;
  if (hasLower && hasUpper) score += 1;
  if (hasNumber) score += 1;
  if (hasSymbol || password.length >= 12) score += 1;
  if (!notCommon || !notContainsEmail || !maxLen) {
    score = Math.min(score, 1);
  }

  const label: PasswordStrengthAssessment['label'] =
    score <= 0
      ? 'Muy débil'
      : score === 1
      ? 'Débil'
      : score === 2
      ? 'Media'
      : score === 3
      ? 'Fuerte'
      : 'Muy fuerte';

  const isAcceptable =
    minLen &&
    maxLen &&
    (hasLower || hasUpper) &&
    hasNumber &&
    notCommon &&
    notContainsEmail;

  return {
    minLen,
    maxLen,
    hasLower,
    hasUpper,
    hasNumber,
    hasSymbol,
    notCommon,
    notContainsEmail,
    score,
    label,
    isAcceptable,
  };
}

export function getLockoutDurationMs(failedAttempts: number): number {
  if (failedAttempts < AUTH_MAX_FAILED_ATTEMPTS) return 0;
  if (failedAttempts >= 8) return 180_000;
  return 60_000;
}

function getStorageKey(scopeKey: string): string {
  const safe = scopeKey.trim().toLowerCase().replace(/[^a-z0-9_@.-]/g, '_');
  return `mm_auth_guard_${safe || 'default'}`;
}

export function readAuthLockState(
  scopeKey: string,
  nowMs = Date.now()
): AuthLockState {
  if (typeof window === 'undefined') {
    return { attempts: 0, lockedUntilMs: 0 };
  }
  try {
    const raw = window.sessionStorage.getItem(getStorageKey(scopeKey));
    if (!raw) return { attempts: 0, lockedUntilMs: 0 };
    const parsed = JSON.parse(raw) as Partial<AuthLockState>;
    const attempts =
      typeof parsed.attempts === 'number' && Number.isFinite(parsed.attempts)
        ? Math.max(0, Math.floor(parsed.attempts))
        : 0;
    const lockedUntilMs =
      typeof parsed.lockedUntilMs === 'number' &&
      Number.isFinite(parsed.lockedUntilMs)
        ? Math.max(0, parsed.lockedUntilMs)
        : 0;
    if (lockedUntilMs > 0 && lockedUntilMs <= nowMs) {
      return { attempts, lockedUntilMs: 0 };
    }
    return { attempts, lockedUntilMs };
  } catch {
    return { attempts: 0, lockedUntilMs: 0 };
  }
}

export function recordAuthFailure(
  scopeKey: string,
  nowMs = Date.now()
): AuthLockState {
  const current = readAuthLockState(scopeKey, nowMs);
  const attempts = current.attempts + 1;
  const duration = getLockoutDurationMs(attempts);
  const next: AuthLockState = {
    attempts,
    lockedUntilMs: duration > 0 ? nowMs + duration : 0,
  };
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(getStorageKey(scopeKey), JSON.stringify(next));
    } catch {
      // Ignore storage quota restrictions
    }
  }
  return next;
}

export function clearAuthFailure(scopeKey: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(getStorageKey(scopeKey));
  } catch {
    // Ignore storage errors
  }
}

export function formatCountdownSeconds(msRemaining: number): string {
  const secs = Math.max(1, Math.ceil(msRemaining / 1000));
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins > 0) {
    return `${mins}m ${String(remSecs).padStart(2, '0')}s`;
  }
  return `${secs}s`;
}
