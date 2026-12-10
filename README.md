# MilkoFresh backend

> **Reviewers:** links, logins, how to use each role, architecture and the business answers are in [SUBMISSION.md](SUBMISSION.md).


Admin, rider and consumer APIs for a daily milk-subscription business.

- Stack: Node 22, TypeScript (strict, ESM), Fastify 5, MongoDB via mongoose, zod and vitest.
- Money is stored as integer paise.
- Delivery dates are `YYYY-MM-DD` strings in Asia/Kolkata time.

## Setup in 3 steps

1. **Create your `.env`.** Run `cp .env.example .env`, then paste in four values:
   - `MONGODB_URI`:
     1. Create a free M0 cluster on [MongoDB Atlas](https://cloud.mongodb.com).
     2. Under **Database Access**, add a database user.
     3. Under **Network Access**, add your IP address. For local testing only, you can use `0.0.0.0/0`.
     4. Go to **Connect → Drivers** and copy the `mongodb+srv://...` string.
     - If the URI has no database name, the `milkofresh` database is used.
     - A local `mongodb://127.0.0.1:27017` also works.
   - `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`: in the Razorpay Dashboard, switch to **Test mode**, then open **Account & Settings → API Keys → Generate Test Key**. Use test keys only.
   - `RAZORPAY_WEBHOOK_SECRET`:
     1. In the Razorpay Dashboard (Test mode), go to **Webhooks → Add New Webhook**.
     2. Set the URL to `https://<your-public-host>/api/webhooks/razorpay`. For local development, tunnel port 4000 with ngrok or cloudflared.
     3. Select the events `payment.captured` and `payment.failed`.
     4. Type a secret, and put the same secret in `.env`.
2. **Install dependencies:** `npm install`
3. **Start the server:** `npm run dev`

On first boot the server does the following:

- Connects to MongoDB and creates all indexes.
- Logs whether multi-document transactions are available. They are available on Atlas and on any replica set, but not on a standalone `mongod`.
- In development, writes a random JWT secret to `.jwt-secret`. This file is gitignored.
- Seeds demo data if the products collection is empty, when `DEMO_MODE` is on (default outside production).

The demo admin login is `admin@milkofresh.test` / `admin123`.

The server listens on `http://localhost:4000`. Check it with `curl http://localhost:4000/api/health`:

```json
{ "ok": true, "db": "up", "razorpay": "configured", "transactions": true, "serverTime": "..." }
```

What happens when settings are missing:

- **No `MONGODB_URI`:** the server prints what to add to `.env` and exits with code 1.
- **Missing Razorpay keys:** the server logs one warning. `/api/health` reports `razorpay: "missing"`, and payment endpoints return `503 payments_not_configured`. Everything else keeps working.

### Point the admin panel at this server

In `MilkoFresh-admin-fe/.env.local`:

```
VITE_API_BASE_URL=http://localhost:4000/api
VITE_USE_MOCK=false
```

Run the admin with `npm run dev` (port 5173). CORS allows `http://localhost:5173` by default.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Watch mode, loads `.env` |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm run db:seed` | Seed demo data if the database is empty |
| `npm run db:seed -- --reset` | Wipe all collections and reseed. Refused when `DEMO_MODE` is off. |
| `npm test` | Run the vitest suite against an in-memory MongoDB replica set |
| `npm run typecheck` | Run `tsc --noEmit` |

## Environment

| Variable | Default | Notes |
| --- | --- | --- |
| `MONGODB_URI` | none (required) | Atlas or local |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` / `RAZORPAY_WEBHOOK_SECRET` | none | Test mode. If missing, payments return 503. |
| `PORT` | `4000` | |
| `HOST` | `0.0.0.0` | |
| `CORS_ORIGIN` | `http://localhost:5173` | Comma separated |
| `NODE_ENV` | `development` | |
| `JWT_SECRET` | auto-generated in dev (`.jwt-secret`) | Required in production |
| `DEMO_MODE` | `true` outside production, `false` in production | Fixed test OTP and auto demo data. Set `true` on the hosted take-home so reviewers can log in. |
| `JWT_EXPIRES_IN` | `12h` | |
| `RATE_LIMIT` | `true` (off only when `NODE_ENV=test`) | Counters are stored in MongoDB (`ratelimits`, TTL) so they hold across serverless instances. Every IP: 300 requests/min. Admin login: 20 per IP and 8 per email per 15 min. OTP request: 20 per IP and 5 per phone per 10 min. OTP verify: 30 per IP and 8 per phone per 10 min. Over the limit the API returns 429 `rate_limited` with `Retry-After`. |
| `TRUST_PROXY` | `true` on Vercel, otherwise `false` | Read the client IP from `X-Forwarded-For`. Turn on only behind a proxy you control. |

## Deploy on Vercel

`api/index.js` wraps the same app as a serverless function and `vercel.json` sends every path to it. Vercel runs `npm run build` before deploying.

1. Under Project → Settings → Environment Variables, set `MONGODB_URI`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `JWT_SECRET` (a long random string), `DEMO_MODE=true` and `CORS_ORIGIN` (the admin URL plus `http://localhost:5173`).
2. In MongoDB Atlas → Network Access, allow `0.0.0.0/0`. Vercel has no fixed IP.
3. Load demo data once from your computer with `npm run db:seed`, using the same `MONGODB_URI`. The function never seeds, because seeding takes longer than a function is allowed to run.
4. Redeploy, then open `/api/health`.

## Architecture

```
src/
  server.ts            boot: config, connect, indexes, auto-seed, listen
  app.ts               Fastify app, /api prefix, error handler, /api/health
  config.ts            env parsing and defaults
  context.ts           Ctx = { db models, mongo, clock, config, razorpay }
  db/models.ts         mongoose schemas and indexes (UUID string _id)
  db/mongo.ts          connect, transaction detection, withTx()
  db/seed-data.ts      60-day demo history replayed through the real services
  lib/time.ts          IST date helpers, cutoff and lockout instants
  lib/idempotency.ts   idempotency-key store
  plugins/auth.ts      JWT auth with roles admin | rider | customer
  modules/<area>/      routes.ts (HTTP + zod) and service.ts (business logic)
  types/api.ts         copy of the admin contract (MilkoFresh-admin-fe/src/api/types.ts)
```

### Consistency

- `withTx()` runs a unit of work in a MongoDB transaction when the server supports one, i.e. a replica set or Atlas.
- On a standalone `mongod` it falls back to ordered writes. The active mode is logged at boot and shown in `/api/health`.
- In both modes, unique indexes enforce idempotency. On a duplicate-key error (E11000), the original result is returned. The unique indexes are:
  - Wallet ledger `idempotencyKey`, plus one `deduction` per order (`charge_once_per_order`)
  - Payments `razorpayPaymentId`, and `razorpayOrderId`
  - Rider actions `actionId`
  - Reward grants `(customerId, milestoneId)`
  - Referrals, one per referee
  - Orders, one per `(customerId, date)`
  - Scratch cards, one per payment
- The wallet balance changes only through ledger entries. An entry is inserted first, then the balance is moved with an atomic `$inc`.

## Business rules

- **Cutoff:** changes for date D are accepted until 20:00 IST on D-1.
  - The first request after the cutoff writes a sticky demand lock for D and generates that day's orders. This is resumable if the process is interrupted.
  - Later changes take effect from the first open date.
- **Rider actions:**
  - Rider actions carry a client `actionId` and a device timestamp.
  - The sync endpoint replays offline actions and checks them in this order:
    1. Duplicates return `duplicate`.
    2. Clock skew is checked.
    3. The lockout is checked, with a grace period for actions recorded before it.
    4. Conflicts with an outcome that is already set return `conflict`.
  - A delivered order is charged to the wallet exactly once.
- **Payments:**
  - `POST /api/app/wallet/recharge` creates a Razorpay order.
  - `/verify` checks the checkout signature (HMAC SHA256).
  - `POST /api/webhooks/razorpay` checks `X-Razorpay-Signature` against the raw body.
  - Verify and webhook can race: the wallet is credited once.
  - Offers, scratch cards and referral rewards are granted on the first successful credit.
- **Loyalty:** streaks, milestones (7/30/100 days), referrals (same-address referrals are blocked), scratch cards and levels.

## Endpoints

All routes are under `/api`.

- **Public:** `GET /health`, `POST /webhooks/razorpay`
- **Admin** (`/admin`, bearer token from `POST /admin/auth/login`). These match the admin panel contract:
  - auth/me, dashboard
  - customers (list, detail, orders, wallet, rewards, actions, wallet adjustments)
  - products, riders (route, shifts, leaderboard)
  - deliveries/today, demand (tomorrow, CSV, forecast)
  - offers (and stats), complaints (resolution)
  - reports (daily, wastage), finance (summary, payments)
  - growth (settings, referrals, scratch cards), milestones, rewards
  - settings, sync-events, audit
- **Rider** (`/rider`):
  - `POST auth/otp/request`, `POST auth/otp/verify`
  - `GET me`, `GET route`
  - `POST actions`, `POST sync`
- **Consumer app** (`/app`):
  - `auth/otp/*`, `me`, `products`, `schedule`, `orders`
  - `subscriptions` (create, patch, pause, resume, skip, unskip, cancel), `add-ons`
  - `wallet`, `wallet/payments`, `wallet/recharge`, `wallet/recharge/verify`
  - `offers`, `loyalty`, `referrals`, `scratch-cards`, `complaints`

OTP for riders and customers is the fixed code `123456` while `DEMO_MODE` is on (the default outside production; set `DEMO_MODE=true` on the hosted demo). With it off, OTP requests return 501 because no SMS provider is wired up.

## Demo data

All demo data is fake:

- 20 customers with phones `90000001xx` and addresses in Worli, Prabhadevi and Lower Parel
- 2 riders (`9000000201`, `9000000202`)
- 8 products
- 60 days of delivery history, offers, milestones, referrals and complaints

## Tests

`npm test` starts an in-memory MongoDB replica set with `mongodb-memory-server`. The first run downloads a `mongod` binary, which is cached afterwards. Each test gets its own database and a fake clock.

The suite covers:

- IST time helpers
- Cutoff and lock rules
- Rider sync: skew, lockout, grace, duplicates and conflicts
- Razorpay signature and idempotent crediting
- Admin endpoint shapes
- Loyalty
- Concurrency in both transaction and fallback mode
- Config handling
