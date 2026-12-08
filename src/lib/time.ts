/**
 * All business dates are IST (Asia/Kolkata, UTC+05:30, no DST).
 * Calendar dates are "YYYY-MM-DD" strings; instants are JS Dates.
 * Cutoff and lockout are always derived from the server clock with these helpers.
 */
export const IST_TZ = 'Asia/Kolkata';
const IST_OFFSET_MIN = 330;
const DAY_MS = 86_400_000;

/** IST calendar date of an instant */
export function istDate(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MIN * 60_000).toISOString().slice(0, 10);
}

/** IST wall clock "HH:mm" of an instant */
export function istTime(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MIN * 60_000).toISOString().slice(11, 16);
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Whole days from a to b (b - a) */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

/** 0 = Sunday ... 6 = Saturday */
export function weekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Instant of an IST wall clock time ("HH:mm") on an IST date */
export function istInstant(date: string, hhmm: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm) - IST_OFFSET_MIN * 60_000);
}

/** ISO-8601 with +05:30 offset, second precision: "2026-12-08T05:42:00+05:30" */
export function toIstIso(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MIN * 60_000).toISOString().replace(/\.\d{3}Z$/, '+05:30');
}

export function toIstIsoOrNull(d: Date | null | undefined): string | null {
  return d ? toIstIso(d) : null;
}

/** Every date from `from` to `to`, inclusive */
export function dateRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** "20:00" -> "8:00 pm" */
export function to12h(t: string): string {
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}

/** Order cutoff instant for a delivery date: the configured time on the evening before */
export function cutoffInstant(deliveryDate: string, orderCutoffTime: string): Date {
  return istInstant(addDays(deliveryDate, -1), orderCutoffTime);
}

/** Rider lockout instant for a delivery date: the configured time on the morning of delivery */
export function lockoutInstant(deliveryDate: string, riderLockoutTime: string): Date {
  return istInstant(deliveryDate, riderLockoutTime);
}
