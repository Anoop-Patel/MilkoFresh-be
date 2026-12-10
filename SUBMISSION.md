# MilkoFresh: take-home submission (Dairy Delivery App)

MilkoFresh is a daily milk subscription service with three roles (Consumer, Rider and Admin) on one hosted backend. Everything below runs on dummy data and Razorpay **test mode**: no real money, no real customers.

## 1. Links

| What | Link |
| --- | --- |
| Android APK (Consumer + Rider, one app) | https://expo.dev/accounts/anoop18/projects/milkofresh/builds/57893811-bdea-4d41-b671-ed8f89c10d98 (open on the phone → **Install**). A copy is also in the Drive folder as `MilkoFresh.apk` |
| Admin panel (web) | https://milkofreshadmin.vercel.app |
| Backend API (hosted) | https://milko-fresh-be.vercel.app/api/health |
| Mobile app repo (Expo React Native) | https://github.com/Anoop-Patel/MilkoFresh-app |
| Backend repo (Node, Fastify, MongoDB) | https://github.com/Anoop-Patel/MilkoFresh-be |
| Admin panel repo (React, Vite) | https://github.com/Anoop-Patel/MilkoFresh-admin-fe |
| Screen recording | `<recording link>` |

All three clients use the same backend and database. A change in one role shows up in the other two.

## 2. Logins

The OTP for **every** phone number is **`123456`**. It is a fixed mock OTP; there is no SMS provider.

| Role | Account state | Login (phone or email) | Password or OTP |
| --- | --- | --- | --- |
| Consumer | Active subscription, wallet balance, a running streak, 7+ days of history | `9000000101` | OTP `123456` |
| Consumer | New account with no subscription | `9000000119` | OTP `123456` |
| Rider | Has a route assigned for today | `9000000201` | OTP `123456` |
| Admin | Full access | `admin@milkofresh.test` | `admin123` |

More test accounts, all OTP `123456`:

| Phone | What it shows |
| --- | --- |
| `9000000103` | Consumer with a low-balance warning (less than 2 days left) |
| `9000000106` | Cash-on-delivery consumer (the rider sees cash to collect) |
| `9000000120` | New consumer who signed up with a referral code |
| Any other 10-digit number | Creates a brand-new consumer account |
| `9000000202` | Second rider: Suresh Gowda, Prabhadevi to Lower Parel |

**Razorpay test payments** (test mode only):

- Card: `4111 1111 1111 1111`, any future expiry, any CVV, then the OTP Razorpay shows on its test page.
- UPI: `success@razorpay` (or `failure@razorpay` to see a failed payment).

## 3. How to install and use the app (Consumer and Rider)

### Install the APK

1. Open the APK link on an Android phone and tap **Install** (or download `MilkoFresh.apk` from the Drive folder).
2. Open it. If Android asks, allow **Install unknown apps** for your browser or Files app.
3. Open **MilkoFresh**. The app already points to the hosted backend, so any network works.
4. Allow **camera** (proof-of-delivery and complaint photos) and **location** (GPS proof) when asked. Location is used only while the rider marks a stop, never in the background.

### Sign in

1. On the welcome screen, choose **I'm a customer** or **I'm a rider**.
2. Enter a phone number from the table above, then the OTP `123456`.

### Consumer: what to try (`9000000101`)

| Screen | What to check |
| --- | --- |
| **Home** | Delivery streak, tomorrow's order, low-balance warning (when under 2 days), milestone progress, bottles due for return |
| **Home → Browse products** | Catalogue with unit and price; start a subscription (product, quantity, daily / alternate days / chosen weekdays, start date) |
| **Plans → a subscription** | Skip tomorrow, pause for a date range (vacation), change quantity, resume, cancel. Before confirming, the sheet says when the change applies: *"Applies from tomorrow"* before 8:00 PM IST, or *"Applies from <day after tomorrow>, tomorrow's order is already locked"* after it |
| **Home → Add-on** | One-time extra for tomorrow (for example 1 curd) |
| **Calendar** | Each day marked delivered, skipped or not delivered, with the reason |
| **Wallet** | Balance, a line for every deduction, credit, offer and refund, monthly statement, **Recharge** |
| **Wallet → Recharge** | Pick an amount and an offer. The server-calculated bonus is shown **before** paying. Pay with the test card or UPI above. The credit and bonus appear as separate lines, and a scratch card can be revealed after paying |
| **Profile** | Delivery instructions (ring the bell, leave at the door, hang on the gate, or custom text), referral code, level (Silver or Gold), badges, complaints with a photo |

### Rider: what to try (`9000000201`)

| Screen | What to check |
| --- | --- |
| **Today** | Ordered list of stops: address, items, quantity and delivery instructions. Load summary at the top: total units of each product to pick up from the hub |
| **Tomorrow's route** | Read-only preview of tomorrow's stops and load. Until 8:00 PM IST it follows customers' skips, pauses and add-ons live; after the cutoff it shows the locked list |
| **A stop → Navigate** | Opens Google Maps (or the phone's maps app) at the customer's location |
| **A stop → Delivered** | Proof of delivery: photo, or timestamp + GPS. Also empty bottles collected and, for cash customers, cash collected |
| **A stop → Not delivered** | A reason is required: customer unavailable, gate locked or address not found |
| **Offline** | Turn on airplane mode and mark a few stops. They show *Waiting to sync*. Turn the network back on: they sync once, with no duplicate charge |
| **After 7:00 AM IST** | The route is locked. Open stops show *Not delivered: missed delivery window* and the customer is not charged. This check is done on the server, so changing the phone clock does not get around it |
| **Shift summary, Reorder stops** | End-of-shift totals; move stops up or down into your own order |

> **Testing the rider flow during the day.** After 7:00 AM IST today's route is correctly locked. To try marking stops during the day, open **Admin → Settings**, move the *rider lockout* to a later time (and the *order cutoff* if needed), save, then use the rider app. Put the times back afterwards.

## 4. How to use the admin panel

1. Open https://milkofreshadmin.vercel.app on a laptop.
2. Sign in with `admin@milkofresh.test` / `admin123`.

| Menu | What it does (brief requirement) |
| --- | --- |
| **Dashboard** | Ops cockpit: collections, wallet float, offers and refunds, revenue at risk from low balances, an action queue, route progress and charts |
| **Products** | Add and edit products, set the price, mark active or inactive |
| **Customers** | List with subscription details and wallet balance. Open a customer for a **manual wallet credit or debit (reason required)**, orders, rewards and the activity log |
| **Tomorrow's demand** | Total quantity of each product: the procurement and packing sheet. Shows **Locked** after the cutoff. **CSV export**. Also a forecast (expected late add-ons and skips, festivals, buffer) |
| **Riders & routes** | Add riders, assign customers to a rider's route and order the stops |
| **Today's deliveries** | Delivered / pending / not-delivered counts per route, refreshed as riders work, with proof of delivery for each stop |
| **Rider performance** | Shifts, cash and bottles collected, offline syncs (accepted, late or rejected), leaderboard for routes finished well before the lockout |
| **Offers** | Create, edit, schedule and switch off offers: type, value, eligibility, start and end dates, usage limit per customer. Shows customers who used each offer and the total discount |
| **Rewards & growth** | Milestones (badges and rewards), levels, referrals, scratch cards |
| **Complaints** | Complaint queue with photo, **resolve** and **refund to wallet** |
| **Reports / Finance** | Daily revenue, not-delivered rate, wastage, payments |
| **Settings** | **Order cutoff (default 8:00 PM)** and **rider lockout (default 7:00 AM)**, offline-sync grace period, procurement buffer, festivals |
| **Audit log** | Who changed what, with before and after values |

## 5. The flow in the screen recording

1. **Admin → Tomorrow's demand**: note the quantity of the customer's milk.
2. **Rider app** (`9000000201`) → **Tomorrow's route**: customer `9000000101` (Aarav) is on it.
3. **Consumer app** (`9000000101`): **Skip tomorrow** before 8:00 PM IST. The app says it applies from tomorrow.
4. Pull to refresh **Tomorrow's route** in the rider app: the stop is gone. Refresh **Admin → Tomorrow's demand**: the quantity has dropped.
5. **Consumer → Wallet → Recharge ₹2,000** with the **₹100 bonus on ₹2,000** offer. The saving shows before paying. Pay with the test card. The wallet statement shows the recharge and the ₹100 offer line.

## 6. Architecture

```
 Android app (Expo RN)          Admin panel (React + Vite)
  Consumer + Rider roles          on Vercel
        │   HTTPS + JWT                 │
        └──────────────┬────────────────┘
                       ▼
        Backend: Node 22 + Fastify + zod (Vercel serverless)
          auth · products · subscriptions · orders · wallet ledger
          rider sync · payments · offers · loyalty · reports · audit
                       │                         │
                       ▼                         ▼
          MongoDB Atlas (replica set,        Razorpay test mode
          transactions + unique indexes)     (orders, signature, webhook)
```

- **One source of truth.** Subscriptions, skips, pauses and add-ons live only on the server. The rider route and the admin demand sheet are both read from them, so a skip before the cutoff drops the stop from the route and the quantity from the sheet at once.
- **Server clock and IST.** Every date is an IST `YYYY-MM-DD`; the cutoff and lockout are computed from the server clock with a fixed +05:30 offset. The app shows countdowns from the server time, so the phone's time zone and clock never matter.
- **Cutoff without a cron job.** The first request after the cutoff for date D writes a permanent lock for D and creates D's orders from the subscriptions. This is safe to repeat (orders are unique per customer per day).
- **Money is safe to retry.** The wallet changes only through ledger entries with a unique idempotency key. Each delivery has exactly one deduction (unique index), each Razorpay payment is credited once (unique payment id, whether signature verify or webhook arrives first), and each milestone reward is granted once per customer.
- **Offline rider sync.** Every rider action gets a UUID `actionId` and the phone's time when it was tapped, and is saved in a queue on the phone before the screen updates. On reconnect the queue is replayed; the server ignores an `actionId` it has already seen and decides late actions as in Q3 below.
- **Offers, streaks and rewards are computed on the server.** The app only shows the numbers it receives.
- **Protection.** JWT per role, rate limiting stored in MongoDB (OTP verify: 8 tries per phone per 10 minutes; admin login: 8 per email per 15 minutes; 300 requests per minute per IP), and the Razorpay key secret only in the server's environment.
- **Tests.** Backend: 55 tests on an in-memory MongoDB replica set: order cutoff, rider lockout and offline sync, wallet deductions, offer calculations, Razorpay idempotency, loyalty, concurrency and rate limits. The mobile app has its own unit tests (offline queue, IST helpers, applies-from).

### Offers and gamification in the seed data

| Offer | Type | Rule |
| --- | --- | --- |
| `TRY3`: 3 days of milk for ₹99 | Trial price | New customers only, once per customer |
| `RECHARGE2K`: ₹100 bonus on ₹2,000 | Recharge bonus | Recharge ₹2,000 or more, up to 3 times per customer |
| `MONTH10`: 10% off a 1-month plan | Percent of recharge | Prepay ₹1,800 or more, capped at ₹200. Scheduled to start in a week |

- **Streak:** consecutive days with a successful delivery, shown on the consumer home screen.
- **Milestones:** 7 days → *Week Warrior* (₹20 wallet credit), 30 days → *Monthly Regular* (a free curd add-on), 100 days → *Century Club* (₹200 credit). Each one can be earned only once per customer.
- **Levels:** Silver (14 days with the dairy and a 7-day streak, 1% cashback) and Gold (45 days and a 30-day streak, 2% cashback and a free curd every month).
- **Referrals:** both customers get credit after the friend's first paid delivery; referrals from the same address are blocked.
- **Scratch card:** one after each successful recharge.

### What a vacation pause does to a streak

**A pause neither breaks nor grows the streak.** The streak counts back over days that had an order: delivered days add 1, and days with no order (pause, skip, a weekday the plan does not deliver) are passed over. We chose this because a pause is the customer telling us *in advance*, which is exactly the behaviour we want to keep. Resetting the streak would punish planning and push people to cancel instead of pausing. Not adding to it keeps the streak honest: it measures milk actually delivered. A stop the rider failed to reach before the lockout (*missed delivery window*) is our fault, so it does not break the streak either. Any other not-delivered day (customer unavailable, gate locked, address not found) ends it.

## 7. Assumptions

- Deliveries are paid from the prepaid wallet. A delivery is charged when the rider marks it **Delivered**, never earlier, and never for a not-delivered stop. The wallet may go below zero after a delivery, because the milk was already handed over. The low-balance warning and the admin's *revenue at risk* are there to get a top-up before that happens.
- Cash-on-delivery customers are not charged from the wallet; the rider records the cash collected.
- A change made after the cutoff applies from the first open date, which is the day after tomorrow. The app shows this before the customer confirms.
- One hub, two fixed routes. Stop order is set by the admin; the rider can reorder stops on the phone for their own use.
- Phone + fixed OTP stands in for SMS. With the demo mode off, the backend refuses OTP login rather than accepting a fake code.
- Photos (proof of delivery, complaints) are sent as small compressed images inside the request; there is no file storage service.
- The demo data replays the last 60 days of history relative to when it was loaded, so streaks, history and routes look real.

## 8. Business questions

**1. A customer taps "skip tomorrow" at 8:05 PM, 5 minutes after cutoff. What should the app do, and why?**

It should not skip tomorrow, and it should say so before the customer confirms: *"Tomorrow's order is already locked. This skip applies from <day after tomorrow>."* At 8:00 PM the dairy's demand sheet is locked and procurement and packing are based on it; tomorrow's milk is already bought for this customer. Quietly accepting the skip would leave a packed bag with no home and a wasted unit. Quietly refusing would make the customer think it worked. So the server decides (the phone's clock is never used): the app shows the effective date from the server before confirming, and the server returns the actual effective date afterwards. Customers who need a real exception can raise a complaint; the admin can then credit the wallet manually with a reason, which is logged.

**2. A rider marks a stop Not delivered. What should happen to the customer's wallet, the unsold milk, and the customer's notifications?**

Wallet: nothing is deducted. The charge happens only on *Delivered*, and there is never a deduction for a not-delivered order, so there is nothing to refund. The streak is not broken if the failure was ours (missed delivery window). Milk: the rider brings it back to the hub; it is counted as returned stock in the *wastage* report, so the dairy can see waste by route and reason and adjust procurement. Customer: they see *Not delivered: gate locked* (or the reason) on the calendar and home screen straight away, and can raise a complaint from that day. The admin sees the stop in today's not-delivered count, and repeated reasons (for example "address not found") show which customers need fixing.

**3. A rider marks a stop Delivered while offline at 6:55 AM, and the phone syncs at 7:20 AM, after the lockout. How does your system decide whether to accept it, without trusting the phone's clock blindly?**

Every request sends the phone's current time in a header, so the server measures how far off that phone's clock is (*skew* = phone time − server time). The action's recorded time is corrected by that skew: if the phone says 6:55 but runs 2 minutes fast, the action really happened at 6:53. Then:

- corrected time before 7:00 and received within the grace period (default 30 minutes, set in Settings) → **accepted late**, charged once, flagged for the admin;
- corrected time at or after 7:00, or received after the grace period → **rejected late**; the stop stays *missed delivery window* and the customer is not charged;
- an `actionId` already seen → **duplicate**, ignored.

Moving the phone clock back does not help: the skew header exposes it. Every decision is shown in *Admin → Rider performance → Offline sync log*.

**4. Beyond adding up subscriptions, how would you estimate tomorrow's demand more accurately?**

The forecast on the demand page starts from orders already committed (subscriptions plus add-ons) and adds what usually happens between now and the cutoff: for the last four same weekdays, the average late add-ons and skips made at the same distance before the cutoff. New sign-ups are shown separately, because their first-day volume is uncertain. Vacations are already in the number, since pauses remove those days. Festivals are entered in Settings with an expected percentage change (for example +25% around a local festival) and scale the forecast. A procurement buffer (a percentage, rounded up) covers breakage. Next steps: learn per-product weekday seasonality, weather and school holidays, and compare forecast with actual each day to tune the buffer.

**5. Milk spoils within hours. Which feature in your app does most to reduce wastage?**

The **hard 8:00 PM cutoff with a locked demand sheet**. Procurement and packing use exact numbers, not guesses: every skip, pause and add-on before 8:00 PM changes the sheet, and nothing changes it afterwards. The customer is told clearly when a change applies, so last-minute changes go to the day after tomorrow instead of becoming a wasted bag. Two features back it up: the **low-balance warning**, which gets customers to top up before a delivery is at risk, and the **wastage report** (returned and not-delivered units by route and reason), which shows which routes or customers cause returns, so the dairy can fix addresses, call habitual no-shows or trim the buffer.

**6. Which single metric would you put at the top of the admin home screen, and why?**

**Delivery success rate today** (delivered ÷ planned, per route, live until the 7:00 AM lockout). It is the one number that combines the whole promise: the milk was bought, packed, routed and handed over before the customer's morning. Every not-delivered stop is wasted milk, lost revenue (we only charge for delivered stops) and a customer at risk of cancelling. In the early morning it is actionable: a lagging route can be called while there is still time. The dashboard puts this next to the money strip (collections, wallet float, *revenue at risk* from low balances), because the second biggest risk is customers whose wallet runs out.

**7. Which offer or game mechanic in your app will do most to keep customers subscribed, and how do you stop people abusing it?**

The **delivery streak with milestone rewards** (7, 30 and 100 days). It rewards exactly what the business needs, which is continuous paid deliveries, and makes cancelling feel like losing something. A vacation pause does not break it, so customers pause instead of cancelling. Abuse controls: streaks and rewards are calculated only on the server from delivered orders; each milestone can be earned once per customer (unique index); trial offers are for new customers only, once per customer; a referral credits both sides only after the friend's **first paid delivery**, and referrals from the same address are blocked. New accounts need an OTP to a real phone number, and OTP attempts are rate limited per phone and per IP. Next: limit trials per address and per device.

**8. What did you cut, and what would you build next with one more week?**

Cut: real SMS OTP (fixed demo OTP), push notifications (the app polls and shows an in-app *Delivered* banner instead), file storage for photos (small images inside the request), iOS build, a dark theme for customers, localisation, an address map picker, saving the rider's stop order on the server, and breaking the streak when a wallet goes below zero after a delivery.

Next week: push notifications for *delivered*, *not delivered* and *low balance*; SMS OTP with per-device limits; photo upload to object storage; automatic wallet top-up through Razorpay subscriptions; route optimisation by GPS; a scheduled lock job so the sheet locks at 8:00 PM even with no traffic; and a forecast-vs-actual report to tune procurement.

## 9. Where AI tools were used

AI coding assistants (Claude) were used to scaffold the three projects, write a large part of the code and tests, and draft documentation. I reviewed the code, ran it, and checked each requirement in the running app. Architecture decisions (server-side rules, idempotent ledger, offline sync decisions, the streak rule) are mine and I can change any part of the code live.

## 10. Running it yourself

Each repository's README has full setup. In short:

- **Backend:** `npm install`, put `MONGODB_URI`, `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in `.env`, then `npm run dev`. An empty database is filled with demo data automatically. `npm test` runs the tests.
- **Admin:** `npm install`, then `npm run dev`. Set `VITE_API_BASE_URL` in `.env` to the backend, or set `VITE_USE_MOCK=true` to run without a backend.
- **App:** `npm install`, put `EXPO_PUBLIC_API_URL` in `.env`, then `npx expo start`. Build the APK with `eas build -p android --profile preview`.
