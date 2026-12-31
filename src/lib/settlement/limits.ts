export type Limits = { minimum: number; maximum: number };
export const DEFAULT_LIMITS: Limits = { minimum: -5, maximum: 5 };
export const MAX_TOLERANCE = 40;

export function parseLimits(minimum: unknown, maximum: unknown): Limits | null {
  const read = (n: unknown) =>
    (typeof n === 'string' || typeof n === 'number') && /^[+-]?\d{1,2}(?:\.\d{1,2})?$/.test(String(n))
      ? Number(n)
      : NaN;
  const lo = read(minimum),
    hi = read(maximum);
  if (!(lo >= -MAX_TOLERANCE && lo <= 0 && hi >= 0 && hi <= MAX_TOLERANCE)) return null;
  return { minimum: lo, maximum: hi };
}

// Callers supply a signed USD balance: excess payments and unused credit are negative.
export function withinLimits(balance: number, limits: Limits = DEFAULT_LIMITS) {
  const cents = Math.round(balance * 100);
  return cents >= Math.round(limits.minimum * 100) && cents <= Math.round(limits.maximum * 100);
}
