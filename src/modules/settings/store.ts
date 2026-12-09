import type { Models } from '../../db/models.js';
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

export async function getSettings(db: Models): Promise<Settings> {
  const row = await db.Setting.findById('settings').lean();
  return { ...DEFAULT_SETTINGS, ...((row?.data as Partial<Settings>) ?? {}), timezone: 'Asia/Kolkata' };
}

export async function saveSettings(db: Models, s: Settings, at: Date) {
  await db.Setting.updateOne({ _id: 'settings' }, { $set: { data: s, updatedAt: at } }, { upsert: true });
}

export async function getGrowthSettings(db: Models): Promise<GrowthSettings> {
  const row = await db.Setting.findById('growth').lean();
  return (row?.data as GrowthSettings) ?? DEFAULT_GROWTH;
}

export async function saveGrowthSettings(db: Models, g: GrowthSettings, at: Date) {
  await db.Setting.updateOne({ _id: 'growth' }, { $set: { data: g, updatedAt: at } }, { upsert: true });
}
