import { z } from 'zod';
import type { Actor, Ctx } from '../../context.js';
import { badRequest } from '../../lib/errors.js';
import { HHMM, ISO_DATE } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { diff, writeAudit } from '../audit/service.js';
import { ensureLocks } from '../orders/locks.js';
import { getSettings, saveSettings } from './store.js';
import { withTx } from '../../db/mongo.js';
import type { Settings } from '../../types/api.js';

const hhmm = (field: string) => z.string().regex(HHMM, `${field} must be HH:mm`);

const patchSchema = z
  .object({
    orderCutoffTime: hhmm('orderCutoffTime'),
    riderLockoutTime: hhmm('riderLockoutTime'),
    deliveryWindowStart: hhmm('deliveryWindowStart'),
    lowBalanceDays: z.number().int().min(1).max(60),
    timezone: z.literal('Asia/Kolkata'),
    offlineSyncGraceMinutes: z.number().int().min(0).max(240),
    procurementBufferPct: z.number().min(0).max(100),
    festivals: z.array(
      z.object({
        date: z.string().regex(ISO_DATE, 'festival date must be YYYY-MM-DD'),
        name: z.string().trim().min(1, 'festival name is required'),
        upliftPct: z.number().min(-100).max(500),
      }),
    ),
  })
  .partial();

/** Cross-field rules (same as the admin mock) */
export function validateSettings(next: Settings) {
  if (next.deliveryWindowStart >= next.riderLockoutTime) throw badRequest('Rider lockout must be after the delivery window starts');
  if (next.orderCutoffTime <= next.riderLockoutTime) throw badRequest('Order cutoff must be later in the day than the rider lockout');
  const dates = next.festivals.map((f) => f.date);
  if (new Set(dates).size !== dates.length) throw badRequest('Only one festival per date');
}

export async function updateSettings(ctx: Ctx, body: unknown, actor: Actor): Promise<Settings> {
  const patch = parse(patchSchema, body ?? {});
  // Lock any date whose cutoff already passed under the old settings, so moving the cutoff
  // later can never unlock a sheet that is already being packed.
  await ensureLocks(ctx);
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    const current = await getSettings(tx);
    const next: Settings = { ...current, ...patch, timezone: 'Asia/Kolkata' };
    next.festivals = [...next.festivals].sort((a, b) => a.date.localeCompare(b.date));
    validateSettings(next);
    const now = ctx.clock.now();
    await saveSettings(tx, next, now);
    const changes = diff(current as unknown as Record<string, unknown>, patch as Record<string, unknown>);
    await writeAudit(tx, now, actor, {
      action: 'settings.update',
      entity: { type: 'settings', id: 'settings', label: 'Operations settings' },
      summary: changes.length ? `Changed ${changes.map((c) => c.field).join(', ')}` : 'Saved settings (no change)',
      changes,
    });
    return next;
  });
}
