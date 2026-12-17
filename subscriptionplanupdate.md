# Subscription plan update

Working plan for the card-up-front free month. One step at a time. Do not start the next step until the current step has been checked on the dev site and John says to continue.

Nothing in this plan changes customers on https://www.chatfpl.ai until step 12. Owner-only pages, the same kind as https://www.chatfpl.ai/devlandingpage, can be pushed earlier. The customer signup change waits for one normal merge.

## 1. What we are changing

People sign up, verify their email, and save a card. They are not charged that day. They get 30 days and 100 messages. On day 31 Stripe charges the plan they picked, unless they cancelled. Cancel during the 30 days and the card is not charged.

This replaces the current new-user offer: 20 messages, no card, then they leave.

Prices stay as they are.

- Premium: £7.99 per month, 100 messages after the first charge.
- Elite: £14.99 per month, 500 messages after the first charge.
- VIP and Admin stay complimentary. No card. Unlimited or the existing VIP grant. Do not make those people enter a card.

The free month is 100 messages for every new card trial, including someone who picks Elite. When the first charge succeeds, the limit becomes the plan they are paying for: 100 on Premium, 500 on Elite.

Existing accounts are left alone. A person who already has the old 20-message Free plan keeps it. We do not ask them for a card and we do not delete their account.

## 2. How FPL Elite Insights actually does this

Source: local checkout of https://github.com/FPL-Masterminds/fpleivercel-ta (latest commit seen: `5483048`). The signups table John screenshotted is `components/owner/owner-users-signups-table.tsx` fed by `lib/owner-users-signups-service.ts`.

The mechanism we copy:

1. Signup creates an account and sends a verify-email link. It does not start a trial by itself.
2. After the email is verified, the person opens Stripe Checkout in subscription mode.
3. Checkout always collects a card. Elite Insights does not set a special "card optional" flag. Stripe's subscription checkout collects a payment method by default.
4. A trial is added only when that user has never had a Stripe subscription id. `lib/stripe-subscribe.ts` sets `trial_period_days` only in that case. A second subscription for the same user is charged immediately.
5. While Stripe status is `trialing` or `active`, the person can use the product. Any other status cannot. That rule is `lib/subscription-access.ts`.
6. Cancel while `trialing` calls `stripe.subscriptions.cancel` immediately. Access stops. The card is not charged. Cancel while `active` sets `cancel_at_period_end` and they keep access until the period they already paid for ends.
7. At the end of the trial Stripe charges the card and moves the subscription from `trialing` to `active`. No second checkout.
8. The owner table is the at-a-glance view. Filters: All, Today, 7d, 14d, 30d, 60d, 120d, 365d, 365d+. Columns: registered, name, email, status, next charge, Stripe yes/no, cancelled, plan, last login, revenue. Dates are Europe/London.

One difference, on purpose. Elite Insights uses `trial_period_days: 14`. ChatFPL will use 30. John asked for a month free and a charge in month 2. Stripe trials are a number of days, not "the same calendar date next month". 30 days is the rule.

Elite Insights prices (£4.99 monthly, £39.99 annual) are not copied.

## 3. Where ChatFPL is today

New signup in `app/api/signup/route.ts` writes plan `Free`, status `active`, and `messages_limit: 20`. No Stripe customer. After email verification they can chat.

`app/api/chat/route.ts` and `app/api/devchat/route.ts` treat plan `free` as a lifetime 20. They do not look at Stripe status. Paid plans get a fresh usage row every calendar month: Premium 100, Elite 500, VIP and Admin 999999.

`app/api/stripe/create-checkout-session/route.ts` starts a subscription with no trial. The first invoice is charged straight away.

`app/api/stripe/webhook/route.ts` listens for checkout completed, subscription updated, and subscription deleted. On checkout it sets the plan from the price id and sets `messages_limit` to 100 or 500, and it resets `messages_used` to 0. It does not know about a trial month.

There is no owner signups table. `/admin` is the customer's own account page. ChatFPL has no `last_login` column. Elite Insights does.

The public site says no card is required in the places listed in section 8. Those lines stay on https://www.chatfpl.ai until step 11.

Local `.env.local` has been pointed at the live app database before. A signup test on that database would create a real user. Step 1 checks this before any code runs.

## 4. Status names

These are the labels on the owner table and in our own notes. Stripe's own status stays in the database (`trialing`, `active`, `past_due`, `canceled`, and so on). The label is derived, the same way Elite Insights derives it.

| Label | When |
| --- | --- |
| Registered | Account exists, email not verified |
| Trial | Email verified, Stripe status `trialing`, card saved, not charged yet |
| Paying | Stripe status `active` |
| Payment failed | Stripe status `past_due` |
| Cancelled | Stripe status `canceled` |
| No plan | Email verified, no Stripe subscription |
| VIP | Complimentary VIP role or plan |
| Admin | Site owner / admin role |

Order a new person moves through: Registered, then Trial, then Paying. They can stop at Registered (never verified) or No plan (verified, never added a card). They can go from Trial to Cancelled with no charge.

Next charge cell, same idea as Elite Insights:

- Trial: `First charge` plus the trial end, London time.
- Paying: `Renews` plus the period end.
- Payment failed: `Retry` plus Stripe's next payment attempt, or `No further attempts`.

Cancelled cell:

- Trial cancelled immediately: `Trial cancelled` plus the time.
- Paying, cancel at period end: `Subscription ends` plus the period end.
- Paying, already ended: `Subscription cancelled` plus the time. If they never paid a penny, the cell says `Trial cancelled` even if the status is Cancelled. That matches Elite Insights, which uses revenue to tell a dead trial from a dead paid sub.

Plan cell: Premium, Elite, VIP, or Admin. Blank when they have no plan.

Stripe cell: Yes only when both a Stripe customer id and a Stripe subscription id are stored. No otherwise.

Revenue cell: sum of paid Stripe invoices for that customer, formatted as GBP. A trial that has not been charged shows £0.00.

## 5. Message rules

One number, used by both `/api/chat` and `/api/devchat`.

- New account, before a card: limit 0. Chat returns the upgrade error. They cannot spend the old 20.
- Trial: limit 100 for the whole 30 days. Do not open a new monthly row when the calendar month changes during the trial. A trial that starts on 20 December does not get another 100 on 1 January.
- First successful charge (`trialing` to `active`): set the limit to the paid plan (100 or 500) and set `messages_used` back to 0 once. That is the start of the paid allowance.
- After that, paying users keep today's calendar-month reset.
- Existing Free users: still lifetime 20, including the bonus-reset behaviour in `lib/reset-free-messages.ts`. The new trial code must not treat them as Trial or as limit 0.
- VIP and Admin: unchanged.
- Social and referral bonuses still add on top of whatever the current limit is. They do not remove the card requirement, and they do not turn a No plan user into a Trial.
- A second trial is not allowed. If this user already has a `stripe_subscription_id`, checkout has no `trial_period_days`.

Chat access for a new-style account requires Stripe status `trialing` or `active`, or VIP, or Admin. Plan name alone is not enough. A Cancelled or Payment failed account cannot send messages. Existing Free accounts are the only exception, and only when the row was created before this feature is turned on.

## 6. Dev until production

"Dev" here means the same thing as https://www.chatfpl.ai/devlandingpage and https://www.chatfpl.ai/devchat. A page in this app, gated to johnmcdermott1979@gmail.com, not linked in the public menu. The signups table will be one of those pages. Pushing it is the same as pushing any other dev page. Customers never see it.

The customer change (card required, 100 messages, charge on day 31) is not a separate site. It is the real signup, the real chat counter, and the real Stripe webhook. That stays off https://www.chatfpl.ai until step 12. The code keeps today's behaviour unless a constant in the repo, `CARD_TRIAL_ENABLED`, is turned on. John does not set an environment variable for this. The production step turns that constant on in the same commit that ships.

The Neon branch `card-trial-dev` is a private copy of the database for test signups. https://www.chatfpl.ai stays on the `main` database. The copy is never the production database. When the work is finished the copy can be deleted. Local http://localhost:3456 is pointed at the copy so a test signup cannot land in the live user list. The live site was not pointed at it.

Stripe on the local machine is already test mode. Test checkouts cannot charge a real card. The live Stripe keys on Vercel are left alone until step 12, and even then they stay the same keys. The new code just adds a 30 day trial to checkout.

Step 12 is one merge to `main`. Vercel deploys it the way every other push deploys. Production keeps its database and its Stripe account. The only database change is a new `last_login_at` column.

## 7. Numbered steps

### Step 1. Confirm dev is not production

No product code yet.

1. Read `DATABASE_URL` in `.env.local` enough to see which database it is. Do not print the connection string.
2. If it is the production database, create a Neon branch for this work and point only the local dev server at it.
3. Read `STRIPE_SECRET_KEY` enough to see the prefix. Dev work needs `sk_test_`. If the local key is live, stop and switch the local key to test mode before any checkout.
4. Confirm `CARD_TRIAL_ENABLED` is absent in Vercel production.
5. Write the result in this file under a short "Step 1 result" note: which database, test or live Stripe, flag off in production.

Done when John can see that a local signup cannot touch live customers or live charges.

### Step 2. Add the flag and the status helper

Add `CARD_TRIAL_ENABLED` and one shared helper, for example `lib/subscription-status.ts`.

The helper takes the user role, email verified time, and the subscription row, and returns one of the labels in section 4. It does not call Stripe. The signups table and the chat gate both use it later.

Also export the message limits in one place, so chat, devchat, signup, and the webhook stop hardcoding 20, 100, and 500 in separate files:

- Trial allowance: 100.
- Premium paid allowance: 100.
- Elite paid allowance: 500.
- Old Free allowance: 20. Still used when the flag is off, and for grandfathered Free rows when the flag is on.
- VIP and Admin: 999999.

Done when a small unit test or a node script prints the right label for each fixture: unverified, no plan, trialing, active, past_due, canceled with £0, canceled with revenue, VIP, Admin. No page changes yet.

### Step 3. Schema for last login

Add `last_login_at` on `User`. Nullable. No backfill.

Set it when a credentials login succeeds in `lib/auth.ts`. Do not set it on a failed password.

This column is safe to ship later because nothing reads it until the signups table. On the dev database, run the migration there only.

Done when a local login writes a London-formattable timestamp and a failed login does not.

### Step 4. Signup behind the flag

In `app/api/signup/route.ts`, when the flag is on:

- Still create the user, the verify token, the abuse fingerprint, and the admin "someone registered" mail.
- Subscription row: plan `None`, status `incomplete`. Not `Free` / `active`.
- Usage row: `messages_limit` 0, `messages_used` 0.
- Do not tell the verification email they already have 20 messages. The dev copy says the account is created and the card step comes after they verify. Exact sentences are in section 8.
- When the flag is off, the route stays byte-for-byte the current Free / 20 behaviour.

`app/api/account/route.ts` must not default a `None` user to Free / 20. A missing usage row is limit 0 when the flag is on.

Done when a local signup (flag on) cannot open chat, and a signup with the flag off still gets 20.

### Step 5. Checkout: card now, charge in 30 days

In `app/api/stripe/create-checkout-session/route.ts`, when the flag is on:

- Still require a logged-in, verified user. If they are not verified, send them back to the verify step. Do not open Checkout.
- Mode stays `subscription`.
- Set `payment_method_collection` to `always`.
- If this user has no `stripe_subscription_id`, set `subscription_data.trial_period_days` to 30.
- If they already have a subscription id, do not set a trial. Checkout charges as it does today.
- Metadata keeps the user id and the plan name (`Premium` or `Elite`).
- Success URL on dev returns to the local account page, not a live charge.
- An already-active paid subscription still switches price in place, as today. Do not put a second trial on an upgrade from Premium to Elite.
- Flag off: no trial, no behaviour change.

Done when a Stripe test clock checkout shows status `trialing`, a card on the customer, amount paid £0.00, and a first charge about 30 days out. A second checkout for the same test user does not get another trial.

### Step 6. Webhook understands the trial

In `app/api/stripe/webhook/route.ts`, when the flag is on:

- `checkout.session.completed` with Stripe status `trialing`: save customer, subscription, price, period end, plan Premium or Elite, status `trialing`. Set the usage row to limit 100 and used 0. Do not send the "new paying customer, plus £7.99" admin mail. Send a "trial started, card saved, first charge on {date}" mail instead.
- `customer.subscription.updated` from `trialing` to `active`: this is the first charge. Set status `active`, set the limit to 100 or 500 from the price, set used to 0 once. Send the paying-customer admin mail here, not at checkout.
- Later `subscription.updated` events for an already active sub update status, period end, cancel flag, and plan. They do not reset `messages_used`.
- `past_due` only updates status. Chat will refuse. Do not zero the usage row.
- `customer.subscription.deleted`: status `canceled`. Chat refuses.
- Flag off: current webhook behaviour, including the current admin mail on checkout.

Use the Stripe CLI against the local server (`stripe listen`). Do not point the live webhook at localhost.

Done when one test customer can be walked through: checkout (Trial, 100, £0), trial end (Paying, plan limit, used 0), and a failed invoice (Payment failed, chat blocked).

### Step 7. Chat counters

In `app/api/chat/route.ts` and `app/api/devchat/route.ts`, when the flag is on, use section 5.

- Grandfathered Free: lifetime 20, current code path.
- Trial: one row, limit 100, no calendar reset.
- Paying: current monthly reset, 100 or 500.
- None, incomplete, canceled, past_due: refuse before the model is called.
- Flag off: current code.

`lib/reset-free-messages.ts` keeps resetting bonus messages back to 20 for Free only. It must ignore Trial and Paying.

`app/api/rewards/verify/route.ts` must not write `messages_limit: 20 + bonus` for a Trial or Paying user. Add the bonus on top of their real limit.

The usage toast and the account page show "100" during the trial and the paid limit after. They do not say "20" for a new trial user.

Done when a local trial user can send 100 messages and the 101st is refused, and a grandfathered Free user is still refused at 20.

### Step 8. Cancel like Elite Insights

ChatFPL cancel today is the Stripe billing portal (`app/api/stripe/create-portal-session/route.ts`). Portal settings can cancel at period end, which is wrong for a trial: the person would stay in the trial until day 30 and might still be charged if the portal is mis-set.

When the flag is on, the account page gets an explicit control, same rule as Elite Insights `app/api/stripe/cancel/route.ts`:

- Trial: button ends the trial now. `stripe.subscriptions.cancel`. Status becomes canceled. Chat stops. Email says the card will not be charged.
- Paying: button schedules cancel at period end. Access continues until `current_period_end`. They can turn renewal back on.
- Copy on the trial button: the trial ends now and the card is not charged. No em dash.

The billing portal can stay for updating the card. It is not the trial-cancel path.

Done when a test trial cancel shows Cancelled, revenue £0.00, and no upcoming invoice. A test paying cancel shows Subscription ends on the period end, and chat still works until that time.

### Step 9. Owner signups table

New owner-only page at `/devadmin/signups`. Gate: johnmcdermott1979@gmail.com. Anyone else goes to login. Do not add it to the public nav.

Match the Elite Insights table John already uses.

- Title: Signups.
- Lead: Registered members in the selected period (UK dates). Next charge is the renewal, or the next Stripe retry when a payment has failed.
- Filters: All, Today, 7d, 14d, 30d, 60d, 120d, 365d, 365d+.
- Columns: Registered, Name, Email, Status, Next charge, Stripe, Cancelled, Plan, Last login, Revenue.
- Newest first.
- Dates in Europe/London, same shape as the screenshot (`17 Dec 26, 22:12`).
- Revenue from paid invoices, cached per request the same way Elite Insights does (concurrency limit, do not fan out one Stripe call per row on the client).
- Retry time is loaded only for Payment failed rows.

API: `app/api/devadmin/signups/route.ts`. Owner email check on the server, not only in the page.

This page reads the dev database. It is not wired to production data in this step.

Done when the local table, with a handful of test users, shows one row of each label in section 4 and the filters change the set.

### Step 10. Dev copy only

Change the sentences in section 8 on the dev server with the flag on. Where a component is also the production homepage (`app/page.tsx`, `components/pricing-slider.tsx`, and the other shared components), the new sentence is behind the flag. Flag off keeps today's "no card" sentence, so a production deploy of this code would not change the live wording.

The pricing block loses the £0 / 20-message / no-card plan for new visitors when the flag is on. The two paid plans stay. Each says 30 days free, card required, then the real price. The trial allowance line is 100 messages. Elite's paid line stays 500 messages a month after the first charge.

Signup chat copy in `app/signup/page.tsx` no longer says "20 free messages - no card needed".

Do not change the VIP grant email. "No card required. This is complimentary." is true for VIP.

Do not change the old apology email that granted 20 messages as a one-off. That was a specific incident, not the signup offer.

Done when a logged-out local browse of the homepage, pricing, signup, FAQ, and about page shows no "no card" and no "20 free messages" for the new offer, and the VIP email template still says complimentary.

### Step 11. Walk the whole dev path

Still not production. One scripted pass on the local site, Stripe test mode, dev database.

1. New email. Status Registered. Chat blocked. Limit 0.
2. Verify email. Status No plan. Chat blocked.
3. Choose Premium. Checkout. Test card. Status Trial. Stripe Yes. Next charge is First charge. Revenue £0.00. Limit 100.
4. Send messages until the meter moves.
5. Cancel. Status Cancelled. Cell says Trial cancelled. Chat blocked. Stripe shows no paid invoice.
6. Second new email. Choose Elite. Trial limit is still 100. End the trial with a test clock. Status Paying. Limit 500. Used 0. Revenue £14.99. Admin mail says a paying customer, not a free signup.
7. Fail the next invoice. Status Payment failed. Chat blocked. Next charge says Retry or No further attempts.
8. An old Free fixture still chats until 20 and still sees the old account page.
9. Flag off in a second local process: signup still creates Free / 20 and checkout has no trial.

Fix whatever that pass shows. Then stop.

### Step 12. Production, only when John says so

Not part of the earlier steps. When John says the dev pass is good:

1. Turn `CARD_TRIAL_ENABLED` on in code and merge to `main`. No new Vercel environment variable.
2. Run the migration on the production database (`last_login_at` only). The app keeps using the production database.
3. Vercel deploys that merge the usual way. Live Stripe keys stay as they are. Checkout gains the 30 day trial.
4. Confirm the live webhook still points at https://www.chatfpl.ai/api/stripe/webhook and that the new events are the ones the handler already accepts (`checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`). No new endpoint.
5. Move the signups table from `/devadmin/signups` to an owner URL John can open on https://www.chatfpl.ai without a public link. Same email gate.
6. Watch the first real trial in the table: Stripe Yes, revenue £0.00, First charge about 30 days out, limit 100.
7. Do not convert existing Free users in this step.

After this step, run `node scripts/chat-production-status.mjs` and report production chat.

## 8. Copy to change when the flag is on

Replace the no-card / 20-message offer. Suggested wording, no em dashes:

- Homepage hero and the matching dev landing lines: "30 days free. Card required. 100 messages, then £7.99 a month unless you cancel."
- Pricing free card: remove it when the flag is on. Premium tagline: "30 days free, then £7.99 a month. Card required." Features keep "100 messages per month". Elite tagline: "30 days free, then £14.99 a month. Card required." Features keep "500 messages per month" and add one line: "100 messages during the free month."
- Signup first line: "You'll add a card next. You will not be charged for 30 days. You get 100 messages in that month."
- FAQ and about answers that say 20 messages and no credit card: say the 30-day card trial, then Premium £7.99 / 100 and Elite £14.99 / 500.
- Terms answer: trial is 100 messages for the free month. Paid limits reset on the renewal date. Unused messages do not roll over.
- Upgrade panel subline: drop "No credit card required."
- Shared heroes that say "No credit card required": `components/fpl-player-hero.tsx`, `components/transfer-hero.tsx`, `components/comparison-hero.tsx`, `components/hub-hero.tsx`, `components/chat-showcase.tsx`, `components/deadline-cta.tsx`, `app/page.tsx`, `app/devlandingpage/page.tsx`.
- Verification email: verify, then add a card. Do not promise 20 messages before the card exists.
- Admin notify on bare signup: "Registered. Card not added yet." The paying mail stays on the first real charge.
- Trial-abuse reason text in `lib/trial-abuse.ts` and `lib/email-content.ts`: stop saying they are after another 20 free messages. Say they may be starting another card trial.

Leave alone:

- VIP email line "No card required. This is complimentary."
- The one-off "20 free messages on the house" apology.
- `lib/social-screenshot-admin.ts` ("No card data for this slot today"). That is not the offer.

## 9. Files the later steps will touch

Not edited in this planning step.

- `app/api/signup/route.ts`
- `app/api/verify-email/route.ts` (only if it still assumes a Free / 20 row)
- `app/api/stripe/create-checkout-session/route.ts`
- `app/api/stripe/webhook/route.ts`
- `app/api/stripe/create-portal-session/route.ts` (card updates only)
- New cancel route, modelled on Elite Insights
- `app/api/chat/route.ts`
- `app/api/devchat/route.ts`
- `app/api/account/route.ts`
- `app/api/rewards/verify/route.ts`
- `lib/reset-free-messages.ts`
- `lib/auth.ts` (last login)
- `lib/email-content.ts`
- `lib/trial-abuse.ts`
- `prisma/schema.prisma`
- `app/signup/page.tsx`
- `app/admin/page.tsx` (trial cancel control and the meter copy)
- `components/pricing-slider.tsx` and the hero components in section 8
- New `app/devadmin/signups/page.tsx` and `app/api/devadmin/signups/route.ts`

## Step 1 result

Checked 17 Dec 2026.

- Local `.env.local` was pointed at the production Neon branch `main` (endpoint `ep-misty-wave-ahrmctsj`, database `chatfpl`, project `chatfpl-ai`).
- Created Neon branch `card-trial-dev` (`br-polished-math-ahjzklqx`) as a copy of `main`. Local `DATABASE_URL` now uses endpoint `ep-dark-cake-ahjthzyj`. A query from this machine reached that branch. The previous production URL is only in `.env.local.production-db`, which git ignores.
- The dev server that was still running on port 3456 was stopped, because it had loaded the production database. It was started again so http://localhost:3456 uses the branch.
- Local Stripe secret is test mode (`sk_test_`). A local checkout cannot create a live charge.
- `CARD_TRIAL_ENABLED` is not set in `.env.local` and is not in the Vercel project `v0-chat-fpl-ai`.
- Local env has `STRIPE_PRICE_ID_PREMIUM` and does not have `STRIPE_PRICE_ID_ELITE`. That does not block this step. Step 5 needs a test-mode Elite price before an Elite checkout.

Production data was not written to. Live Stripe was not called.

## 10. Locked defaults

These are the choices this plan will follow unless John changes them before step 2.

1. Trial length is 30 days, not Elite Insights' 14.
2. Trial allowance is 100 messages for Premium and Elite. Paid Elite becomes 500 only after the first charge.
3. Prices stay £7.99 and £14.99.
4. Existing Free users are grandfathered. No forced card, no deletion.
5. One trial per user, ever, keyed off an existing Stripe subscription id.
6. Status labels are Registered, Trial, Paying, Payment failed, Cancelled, No plan, VIP, Admin.
7. All build and test work stays on the dev server with `CARD_TRIAL_ENABLED=1`, a test Stripe key, and a non-production database. Production stays on the old offer until step 12.
