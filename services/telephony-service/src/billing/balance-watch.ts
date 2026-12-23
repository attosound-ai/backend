/**
 * Pure rules for the hourly Twilio balance watch.
 *
 * Why: the Twilio account is prepaid. When the balance runs out Twilio
 * suspends it, and while it is suspended every Voice registration fails with
 * 20103 and no inbound call reaches us at all (Twilio keeps no record of
 * them). That took calls down on Sep 12, Oct 24 to 28, Nov 19 and Dec 21 2026,
 * and each time we found out from the client failures, after the fact. This
 * watch reports the balance every hour so an alert fires BEFORE the money runs
 * out, and again if the account is not active for any other reason.
 */

/** Below this balance (account currency, USD for ATTO) the watch raises low. */
export const LOW_BALANCE_THRESHOLD = 10;

/** One check per UTC hour across every replica (the Redis lock key embeds it). */
export const CHECK_EVERY_MS = 60 * 60 * 1000;

/** How often each replica wakes up to try to take the hour's lock. */
export const TICK_MS = 5 * 60 * 1000;

export interface BalanceReading {
  balance: number | null;
  currency: string | null;
  status: string | null;
}

export type LowReason =
  | "below_threshold"
  | "account_not_active"
  | "balance_unknown"
  | "status_unknown";

export interface BalanceAssessment {
  low: boolean;
  reasons: LowReason[];
}

/**
 * Low when the account is not active (suspended, closed), when the balance is
 * below the threshold, or when NEITHER could be read: a suspended account may
 * refuse the reads themselves, and silence must not look like health. One of
 * the two missing alone is reported but does not page (a Twilio blip).
 */
export function assessBalance(
  reading: BalanceReading,
  threshold: number = LOW_BALANCE_THRESHOLD,
): BalanceAssessment {
  const reasons: LowReason[] = [];
  const status = (reading.status ?? "").trim().toLowerCase();
  if (!status) reasons.push("status_unknown");
  else if (status !== "active") reasons.push("account_not_active");
  const balanceKnown = reading.balance !== null && Number.isFinite(reading.balance);
  if (!balanceKnown) reasons.push("balance_unknown");
  else if ((reading.balance as number) < threshold) reasons.push("below_threshold");
  const low =
    reasons.includes("account_not_active") ||
    reasons.includes("below_threshold") ||
    (!status && !balanceKnown);
  return { low, reasons };
}

/** Redis key for the lock of the UTC hour that contains `now`. */
export function hourLockKey(now: Date): string {
  return `telephony:twilio-balance-check:${now.toISOString().slice(0, 13)}`;
}
