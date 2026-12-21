export const DEFAULT_DAILY_EARNINGS_TIME = '20:00';

export const DAILY_EARNINGS_TIME_PRESETS = [
  '18:00',
  '20:00',
  '21:00',
  '22:00',
] as const;

export const DAILY_EARNINGS_TIME_REGEX = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

export function isValidDailyEarningsTime(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 5 &&
    DAILY_EARNINGS_TIME_REGEX.test(value)
  );
}

export function normalizeDailyEarningsTime(
  value: unknown,
  fallback: string = DEFAULT_DAILY_EARNINGS_TIME
): string {
  if (isValidDailyEarningsTime(value)) {
    return value;
  }
  return isValidDailyEarningsTime(fallback)
    ? fallback
    : DEFAULT_DAILY_EARNINGS_TIME;
}

export function getMinutesFromDailyTime(timeStr: string): number | null {
  const match = DAILY_EARNINGS_TIME_REGEX.exec(timeStr);
  if (!match) return null;
  const hours = Number(timeStr.slice(0, 2));
  const mins = Number(timeStr.slice(3, 5));
  return hours * 60 + mins;
}
