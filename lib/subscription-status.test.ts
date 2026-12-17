import assert from "node:assert/strict"
import test from "node:test"
import {
  CARD_TRIAL_ENABLED,
  MESSAGE_LIMITS,
  describeSignup,
  messageLimitFor,
  type SignupStatusInput,
} from "./subscription-status"

const verified = new Date("2026-12-01T00:00:00Z")

function check(name: string, input: SignupStatusInput, status: string, cancellation: string | null) {
  const result = describeSignup(input)
  console.log(`${name}: ${result.status}${result.cancellation ? ` / ${result.cancellation}` : ""}`)
  assert.equal(result.status, status, name)
  assert.equal(result.cancellation, cancellation, name)
}

test("signup labels match the plan", () => {
  assert.equal(CARD_TRIAL_ENABLED, false)

  check("unverified", { emailVerified: null, plan: "Free", subscriptionStatus: "active" }, "Registered", null)
  check(
    "no plan",
    { emailVerified: verified, plan: "Free", subscriptionStatus: "active" },
    "No plan",
    null,
  )
  check(
    "trialing",
    {
      emailVerified: verified,
      plan: "Premium",
      subscriptionStatus: "trialing",
      stripeSubscriptionId: "sub_trial",
    },
    "Trial",
    null,
  )
  check(
    "active",
    {
      emailVerified: verified,
      plan: "Premium",
      subscriptionStatus: "active",
      stripeSubscriptionId: "sub_paid",
      totalRevenuePence: 799,
    },
    "Paying",
    null,
  )
  check(
    "past_due",
    {
      emailVerified: verified,
      plan: "Premium",
      subscriptionStatus: "past_due",
      stripeSubscriptionId: "sub_due",
    },
    "Payment failed",
    null,
  )
  check(
    "canceled with £0",
    {
      emailVerified: verified,
      plan: "Premium",
      subscriptionStatus: "canceled",
      stripeSubscriptionId: "sub_dead_trial",
      totalRevenuePence: 0,
    },
    "Cancelled",
    "Trial cancelled",
  )
  check(
    "canceled with revenue",
    {
      emailVerified: verified,
      plan: "Elite",
      subscriptionStatus: "cancelled",
      stripeSubscriptionId: "sub_dead_paid",
      totalRevenuePence: 1499,
    },
    "Cancelled",
    "Subscription cancelled",
  )
  check("VIP", { role: "vip", emailVerified: null, plan: "VIP" }, "VIP", null)
  check("Admin", { role: "admin", emailVerified: null, plan: "admin" }, "Admin", null)
})

test("message numbers live in one place", () => {
  assert.equal(MESSAGE_LIMITS.trial, 100)
  assert.equal(MESSAGE_LIMITS.premium, 100)
  assert.equal(MESSAGE_LIMITS.elite, 500)
  assert.equal(MESSAGE_LIMITS.free, 20)
  assert.equal(MESSAGE_LIMITS.unlimited, 999999)
  assert.equal(
    messageLimitFor({
      emailVerified: verified,
      plan: "Premium",
      subscriptionStatus: "trialing",
      stripeSubscriptionId: "sub_trial",
    }),
    100,
  )
  assert.equal(
    messageLimitFor({
      emailVerified: verified,
      plan: "Elite",
      subscriptionStatus: "active",
      stripeSubscriptionId: "sub_elite",
    }),
    500,
  )
  assert.equal(messageLimitFor({ plan: "Free", subscriptionStatus: "active" }), 20)
  assert.equal(messageLimitFor({ role: "admin" }), 999999)
})
