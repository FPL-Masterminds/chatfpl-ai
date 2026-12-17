import { isSiteOwner } from "./god-mode"

/**
 * Off until the production step in subscriptionplanupdate.md.
 * While this is false, signup, chat, and checkout keep today's behaviour.
 */
export const CARD_TRIAL_ENABLED = false

export const MESSAGE_LIMITS = {
  trial: 100,
  premium: 100,
  elite: 500,
  free: 20,
  unlimited: 999999,
} as const

export type SignupStatusLabel =
  | "Registered"
  | "Trial"
  | "Paying"
  | "Payment failed"
  | "Cancelled"
  | "No plan"
  | "VIP"
  | "Admin"

export type SignupStatusInput = {
  role?: string | null
  email?: string | null
  emailVerified?: Date | null
  plan?: string | null
  subscriptionStatus?: string | null
  stripeSubscriptionId?: string | null
  cancelAtPeriodEnd?: boolean | null
  totalRevenuePence?: number | null
}

export type SignupStatusResult = {
  status: SignupStatusLabel
  cancellation: string | null
}

type StripeBucket = "trialing" | "active" | "past_due" | "unpaid" | "canceled" | "none"

function normalized(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase()
}

function stripeBucket(status: string | null | undefined): StripeBucket {
  const value = normalized(status)
  if (value === "trialing") return "trialing"
  if (value === "active") return "active"
  if (value === "past_due") return "past_due"
  if (value === "unpaid") return "unpaid"
  if (value === "canceled" || value === "cancelled") return "canceled"
  return "none"
}

function statusFromBucket(bucket: StripeBucket): SignupStatusLabel {
  switch (bucket) {
    case "trialing":
      return "Trial"
    case "active":
      return "Paying"
    case "past_due":
    case "unpaid":
      return "Payment failed"
    case "canceled":
      return "Cancelled"
    case "none":
      return "No plan"
    default: {
      const neverBucket: never = bucket
      return neverBucket
    }
  }
}

function isAdminAccount(input: SignupStatusInput): boolean {
  return (
    isSiteOwner(input.email) ||
    normalized(input.role) === "admin" ||
    normalized(input.plan) === "admin"
  )
}

function isVipAccount(input: SignupStatusInput): boolean {
  return normalized(input.role) === "vip" || normalized(input.plan) === "vip"
}

function hasStripeSubscription(input: SignupStatusInput): boolean {
  return Boolean(input.stripeSubscriptionId?.trim())
}

function cancellationNote(input: SignupStatusInput, bucket: StripeBucket): string | null {
  if (!hasStripeSubscription(input)) return null

  if (input.cancelAtPeriodEnd && bucket === "trialing") return "Trial ends"
  if (input.cancelAtPeriodEnd && bucket === "active") return "Subscription ends"

  if (bucket === "canceled") {
    return (input.totalRevenuePence ?? 0) > 0 ? "Subscription cancelled" : "Trial cancelled"
  }

  return null
}

export function describeSignup(input: SignupStatusInput): SignupStatusResult {
  if (isAdminAccount(input)) {
    return { status: "Admin", cancellation: null }
  }
  if (isVipAccount(input)) {
    return { status: "VIP", cancellation: null }
  }
  if (!input.emailVerified) {
    return { status: "Registered", cancellation: null }
  }

  const bucket = hasStripeSubscription(input) ? stripeBucket(input.subscriptionStatus) : "none"
  return {
    status: statusFromBucket(bucket),
    cancellation: cancellationNote(input, bucket),
  }
}

export function messageLimitFor(input: SignupStatusInput): number {
  if (isAdminAccount(input) || isVipAccount(input)) return MESSAGE_LIMITS.unlimited

  const bucket = hasStripeSubscription(input) ? stripeBucket(input.subscriptionStatus) : "none"
  if (bucket === "trialing") return MESSAGE_LIMITS.trial

  const plan = normalized(input.plan)
  if (plan === "elite") return MESSAGE_LIMITS.elite
  if (plan === "premium") return MESSAGE_LIMITS.premium
  return MESSAGE_LIMITS.free
}
