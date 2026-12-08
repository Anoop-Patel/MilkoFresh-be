import { describe, expect, it } from 'vitest';
import { addDays, cutoffInstant, istDate, istInstant, lockoutInstant, toIstIso, weekday } from '../src/lib/time.js';

describe('IST time helpers', () => {
  it('maps instants to IST calendar dates across UTC midnight', () => {
    expect(istDate(new Date('2026-12-07T18:29:59Z'))).toBe('2026-12-07');
    expect(istDate(new Date('2026-12-07T18:30:00Z'))).toBe('2026-12-08');
  });
  it('builds IST wall clock instants and formats them with +05:30', () => {
    expect(istInstant('2026-12-08', '20:00').toISOString()).toBe('2026-12-08T14:30:00.000Z');
    expect(toIstIso(new Date('2026-12-08T00:12:00Z'))).toBe('2026-12-08T05:42:00+05:30');
  });
  it('puts the cutoff on the evening before and the lockout on the delivery morning', () => {
    expect(toIstIso(cutoffInstant('2026-12-09', '20:00'))).toBe('2026-12-08T20:00:00+05:30');
    expect(toIstIso(lockoutInstant('2026-12-09', '07:00'))).toBe('2026-12-09T07:00:00+05:30');
  });
  it('handles month ends and weekdays', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(weekday('2026-12-08')).toBe(2); // Tuesday
  });
});
