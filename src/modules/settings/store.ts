import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { appSettings } from '../../db/schema.js';
import type { GrowthSettings, Settings } from '../../types/api.js';

export const DEFAULT_SETTINGS: Settings = {
  orderCutoffTime: '20:00',
  riderLockoutTime: '07:00',
  deliveryWindowStart: '05:00',
  lowBalanceDays: 2,
  timezone: 'Asia/Kolkata',
  offlineSyncGraceMinutes: 30,
  procurementBufferPct: 5,
  festivals: [],
};

export const DEFAULT_GROWTH: GrowthSettings = {
  referral: { enabled: true, referrerCredit: 10000, refereeCredit: 5000, maxPerReferrer: 10 },
  levels: [],
  scratchCard: { enabled: false, minRecharge: 100000, monthlyBudget: 0, prizes: [] },
};

export async function getSettings(db: Db): Promise<Settings> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.id, 'settings'));
  return { ...DEFAULT_SETTINGS, ...((row?.data as Partial<Settings>) ?? {}), timezone: 'Asia/Kolkata' };
}

export async function saveSettings(db: Db, s: Settings, at: Date) {
  await db
    .insert(appSettings)
    .values({ id: 'settings', data: s, updatedAt: at })
    .onConflictDoUpdate({ target: appSettings.id, set: { data: s, updatedAt: at } });
}

export async function getGrowthSettings(db: Db): Promise<GrowthSettings> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.id, 'growth'));
  return (row?.data as GrowthSettings) ?? DEFAULT_GROWTH;
}

export async function saveGrowthSettings(db: Db, g: GrowthSettings, at: Date) {
  await db
    .insert(appSettings)
    .values({ id: 'growth', data: g, updatedAt: at })
    .onConflictDoUpdate({ target: appSettings.id, set: { data: g, updatedAt: at } });
}
