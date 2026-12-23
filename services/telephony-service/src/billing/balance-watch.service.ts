import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AnalyticsService } from "../analytics/analytics.service";
import { CacheService } from "../cache/cache.service";
import { TwilioNumberService } from "../numbers/twilio-number.service";
import {
  assessBalance,
  BalanceReading,
  CHECK_EVERY_MS,
  hourLockKey,
  LOW_BALANCE_THRESHOLD,
  TICK_MS,
} from "./balance-watch";

/**
 * Reads the Twilio balance and account status once per UTC hour and reports
 * them to PostHog: `twilio_balance_checked` always, `twilio_balance_low` when
 * the balance is under the threshold or the account is not active. The alert
 * on `twilio_balance_low` is what tells us before Twilio suspends the account
 * (see balance-watch.ts for the incidents behind it).
 *
 * Every replica wakes every TICK_MS and tries to take the hour's Redis lock,
 * so one check runs per hour even across replicas and restarts, and a fresh
 * deploy checks within minutes when the hour was not checked yet. Without
 * Redis a duplicate check can happen; the events are idempotent in meaning.
 */
@Injectable()
export class BalanceWatchService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BalanceWatchService.name);
  private timer: NodeJS.Timeout | null = null;
  private firstTimer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly threshold: number;

  constructor(
    private readonly config: ConfigService,
    private readonly twilio: TwilioNumberService,
    private readonly cache: CacheService,
    private readonly analytics: AnalyticsService,
  ) {
    const fromEnv = Number(process.env.TWILIO_BALANCE_LOW_THRESHOLD);
    this.threshold = Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : LOW_BALANCE_THRESHOLD;
  }

  onModuleInit(): void {
    const sid = this.config.get<string>("twilio.accountSid", "");
    const token = this.config.get<string>("twilio.authToken", "");
    if (!sid || !token || process.env.NODE_ENV === "test") {
      this.logger.log("Twilio balance watch off (no Twilio credentials)");
      return;
    }
    // First look shortly after boot, then on every tick.
    this.firstTimer = setTimeout(() => void this.tick(), 30_000);
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onModuleDestroy(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.timer) clearInterval(this.timer);
  }

  /** One attempt: only the replica that takes the hour's lock checks. */
  async tick(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const ttl = Math.round((CHECK_EVERY_MS * 2) / 1000);
      if (!(await this.cache.acquireLock(hourLockKey(now), ttl))) return;
      await this.check();
    } catch (err) {
      this.logger.warn(`Twilio balance watch failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.running = false;
    }
  }

  async check(): Promise<void> {
    const [balanceR, statusR] = await Promise.allSettled([
      this.twilio.accountBalance(),
      this.twilio.accountStatus(),
    ]);
    const reading: BalanceReading = {
      balance: balanceR.status === "fulfilled" ? balanceR.value.balance : null,
      currency: balanceR.status === "fulfilled" ? balanceR.value.currency : null,
      status: statusR.status === "fulfilled" ? statusR.value : null,
    };
    const verdict = assessBalance(reading, this.threshold);
    const props = {
      balance: reading.balance,
      currency: reading.currency,
      account_status: reading.status,
      threshold: this.threshold,
      low: verdict.low,
      reasons: verdict.reasons,
      balance_error: balanceR.status === "rejected" ? errText(balanceR.reason) : null,
      status_error: statusR.status === "rejected" ? errText(statusR.reason) : null,
    };
    this.analytics.capture(null, "twilio_balance_checked", props);
    if (verdict.low) {
      this.analytics.capture(null, "twilio_balance_low", props);
      this.logger.warn(
        `Twilio balance LOW: balance=${reading.balance} ${reading.currency ?? ""} status=${reading.status} reasons=${verdict.reasons.join(",")}`,
      );
    } else {
      this.logger.log(
        `Twilio balance ok: balance=${reading.balance} ${reading.currency ?? ""} status=${reading.status}`,
      );
    }
  }
}

function errText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}
