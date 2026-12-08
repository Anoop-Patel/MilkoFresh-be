import type { Clock } from './lib/clock.js';
import type { Config } from './config.js';
import type { Db } from './db/client.js';
import type { RazorpayGateway } from './modules/payments/razorpay.js';

/** Dependencies every service gets. Tests swap the clock, the Razorpay gateway and the RNG. */
export interface Ctx {
  db: Db;
  clock: Clock;
  config: Config;
  razorpay: RazorpayGateway;
  /** Random number in [0, 1), used for scratch card prizes */
  random: () => number;
}

export type ActorType = 'admin' | 'system' | 'rider' | 'customer';
export interface Actor {
  type: ActorType;
  id: string;
  name: string;
}
export const SYSTEM_ACTOR: Actor = { type: 'system', id: 'system', name: 'System' };
