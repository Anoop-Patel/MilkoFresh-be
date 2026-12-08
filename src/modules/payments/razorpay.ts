/**
 * Thin Razorpay client (test mode). Keys come from env only. Tests inject a fake gateway.
 */
import type { Config } from '../../config.js';

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
}
export interface RazorpayPayment {
  id: string;
  order_id: string;
  method: string;
  status: string;
  amount: number;
}

export interface RazorpayGateway {
  keyId: string | null;
  keySecret: string | null;
  webhookSecret: string | null;
  createOrder(amount: number, receipt: string, notes: Record<string, string>): Promise<RazorpayOrder>;
  /** Best effort: used to learn the payment method after checkout */
  fetchPayment(paymentId: string): Promise<RazorpayPayment | null>;
}

const API = 'https://api.razorpay.com/v1';

export function httpRazorpay(cfg: Config['razorpay']): RazorpayGateway {
  const auth = () => 'Basic ' + Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString('base64');
  return {
    keyId: cfg.keyId,
    keySecret: cfg.keySecret,
    webhookSecret: cfg.webhookSecret,
    async createOrder(amount, receipt, notes) {
      const res = await fetch(`${API}/orders`, {
        method: 'POST',
        headers: { Authorization: auth(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount, currency: 'INR', receipt, notes }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`Razorpay order failed: ${res.status} ${await res.text()}`);
      return (await res.json()) as RazorpayOrder;
    },
    async fetchPayment(paymentId) {
      try {
        const res = await fetch(`${API}/payments/${encodeURIComponent(paymentId)}`, {
          headers: { Authorization: auth() },
          signal: AbortSignal.timeout(5_000),
        });
        return res.ok ? ((await res.json()) as RazorpayPayment) : null;
      } catch {
        return null;
      }
    },
  };
}
