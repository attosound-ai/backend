import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import Twilio from "twilio";

export interface AvailableNumber {
  phoneNumber: string;
  friendlyName: string;
  locality: string;
  region: string;
}

/** A number bought on the Twilio account, as the admin panel sees it. */
export interface OwnedNumber {
  sid: string;
  phoneNumber: string;
  friendlyName: string;
  voiceUrl: string;
  statusCallback: string;
  boughtAt: string | null;
}

export interface ProvisionResult {
  twilioNumberSid: string;
  phoneNumber: string;
  friendlyName: string;
}

/**
 * Low-level wrapper around Twilio's Phone Number APIs.
 * Single Responsibility: interact with Twilio REST API only.
 */
@Injectable()
export class TwilioNumberService {
  private readonly logger = new Logger(TwilioNumberService.name);
  private readonly twilioClient: Twilio.Twilio;

  constructor(private readonly config: ConfigService) {
    const accountSid = this.config.get<string>("twilio.accountSid", "");
    const authToken = this.config.get<string>("twilio.authToken", "");
    const devMode = this.config.get<boolean>("twilio.devMode", false);

    if (!devMode && (!accountSid || !authToken)) {
      throw new Error(
        "Twilio credentials (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN) are required " +
          "when TWILIO_DEV_MODE is not enabled.",
      );
    }

    this.twilioClient = Twilio(accountSid, authToken);
  }

  /** Search for available local phone numbers in a given country/area. */
  async searchAvailable(
    country = "US",
    options: { areaCode?: string; limit?: number } = {},
  ): Promise<AvailableNumber[]> {
    const { areaCode, limit = 5 } = options;

    const params: Record<string, unknown> = {
      voiceEnabled: true,
      limit,
    };
    if (areaCode) params.areaCode = areaCode;

    const numbers = await this.withRetry(
      () =>
        this.twilioClient
          .availablePhoneNumbers(country)
          .local.list(params),
      "searchAvailable",
    );

    return numbers.map((n) => ({
      phoneNumber: n.phoneNumber,
      friendlyName: n.friendlyName,
      locality: n.locality,
      region: n.region,
    }));
  }

  /**
   * Purchase a phone number and configure its voice webhook.
   * The voiceUrl will point to our incoming call handler.
   */
  async provision(
    phoneNumber: string,
    voiceUrl: string,
    statusCallbackUrl: string,
  ): Promise<ProvisionResult> {
    this.logger.log(`Provisioning number: ${phoneNumber}`);

    const incoming = await this.withRetry(
      () =>
        this.twilioClient.incomingPhoneNumbers.create({
          phoneNumber,
          voiceUrl,
          voiceMethod: "POST",
          statusCallback: statusCallbackUrl,
          statusCallbackMethod: "POST",
        }),
      "provision",
    );

    this.logger.log(
      `Number provisioned: sid=${incoming.sid} number=${incoming.phoneNumber}`,
    );

    return {
      twilioNumberSid: incoming.sid,
      phoneNumber: incoming.phoneNumber,
      friendlyName: incoming.friendlyName,
    };
  }

  /** What is left on the Twilio account; numbers and calls are paid from it. */
  async accountBalance(): Promise<{ balance: number; currency: string }> {
    const b = await this.withRetry(() => this.twilioClient.balance.fetch(), "balance");
    return { balance: Number(b.balance), currency: b.currency };
  }

  /**
   * Twilio's status for the main account: "active", "suspended" or "closed".
   * Read by the hourly balance watch (Dec 21 2026: suspended 02:27 to 20:14 UTC).
   */
  async accountStatus(): Promise<string> {
    const a = await this.withRetry(
      () => this.twilioClient.api.v2010.account.fetch(),
      "accountStatus",
    );
    return String(a.status);
  }

  /** Monthly price of a local number in `country`, null when Twilio has none. */
  async localMonthlyPrice(country = "US"): Promise<{ price: number; currency: string } | null> {
    const c = await this.withRetry(
      () => this.twilioClient.pricing.v1.phoneNumbers.countries(country).fetch(),
      "localMonthlyPrice",
    );
    const local = c.phoneNumberPrices.find((p) => p.numberType === "local");
    const price = Number(local?.currentPrice ?? local?.basePrice);
    return Number.isFinite(price) && price > 0 ? { price, currency: c.priceUnit } : null;
  }

  /**
   * Buy one exact number, already pointed at our call handlers (admin panel,
   * Dec 19 2026). Never retried: a timeout after Twilio charged would buy a
   * second number on the retry, and Twilio answers a repeat of the same
   * number with an error anyway.
   */
  async buy(
    phoneNumber: string,
    voiceUrl: string,
    statusCallbackUrl: string,
    friendlyName: string,
  ): Promise<OwnedNumber> {
    this.logger.log(`ADMIN: buying ${phoneNumber}`);
    const n = await this.twilioClient.incomingPhoneNumbers.create({
      phoneNumber,
      friendlyName,
      voiceUrl,
      voiceMethod: "POST",
      statusCallback: statusCallbackUrl,
      statusCallbackMethod: "POST",
    });
    this.logger.log(`ADMIN: bought ${n.phoneNumber} sid=${n.sid}`);
    return this.toOwned(n);
  }

  /** Release (delete) a provisioned phone number from the Twilio account. */
  async release(twilioNumberSid: string): Promise<void> {
    this.logger.log(`Releasing number: sid=${twilioNumberSid}`);
    await this.twilioClient.incomingPhoneNumbers(twilioNumberSid).remove();
    this.logger.log(`Number released: sid=${twilioNumberSid}`);
  }

  /**
   * Every number bought on the Twilio account (Dec 19 2026, admin panel).
   * Real numbers only: the dev mode placeholders (+1500555xxxx) were never
   * bought, so they are not here.
   */
  async listOwned(): Promise<OwnedNumber[]> {
    const list = await this.withRetry(
      () => this.twilioClient.incomingPhoneNumbers.list({ limit: 1000 }),
      "listOwned",
    );
    return list.map((n) => this.toOwned(n));
  }

  /** One bought number by its SID, or null when the account has no such number. */
  async fetchOwned(twilioNumberSid: string): Promise<OwnedNumber | null> {
    try {
      const n = await this.withRetry(
        () => this.twilioClient.incomingPhoneNumbers(twilioNumberSid).fetch(),
        "fetchOwned",
      );
      return this.toOwned(n);
    } catch (err: unknown) {
      if (err && typeof err === "object" && (err as { status?: number }).status === 404) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Point a bought number at our call handlers exactly like a number bought by
   * provision(): incoming voice and call status, both POST. A number bought by
   * hand in the Twilio console has neither, so it would ring nowhere.
   */
  async configureForCalls(
    twilioNumberSid: string,
    voiceUrl: string,
    statusCallbackUrl: string,
  ): Promise<OwnedNumber> {
    const n = await this.withRetry(
      () =>
        this.twilioClient.incomingPhoneNumbers(twilioNumberSid).update({
          voiceUrl,
          voiceMethod: "POST",
          statusCallback: statusCallbackUrl,
          statusCallbackMethod: "POST",
        }),
      "configureForCalls",
    );
    this.logger.log(`Call webhooks set for sid=${twilioNumberSid}`);
    return this.toOwned(n);
  }

  private toOwned(n: {
    sid: string;
    phoneNumber: string;
    friendlyName: string;
    voiceUrl: string;
    statusCallback: string;
    dateCreated: Date;
  }): OwnedNumber {
    return {
      sid: n.sid,
      phoneNumber: n.phoneNumber,
      friendlyName: n.friendlyName,
      voiceUrl: n.voiceUrl || "",
      statusCallback: n.statusCallback || "",
      boughtAt: n.dateCreated ? new Date(n.dateCreated).toISOString() : null,
    };
  }

  /** Update the voice webhook URL for an existing number. */
  async updateWebhook(
    twilioNumberSid: string,
    voiceUrl: string,
  ): Promise<void> {
    await this.twilioClient
      .incomingPhoneNumbers(twilioNumberSid)
      .update({ voiceUrl, voiceMethod: "POST" });
    this.logger.log(`Webhook updated for sid=${twilioNumberSid}`);
  }

  /**
   * Retry wrapper for Twilio API calls with exponential backoff.
   * Only retries on transient errors (429 rate limit, 503 unavailable, network).
   */
  private async withRetry<T>(
    operation: () => Promise<T>,
    label: string,
    maxAttempts = 3,
  ): Promise<T> {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await operation();
      } catch (err: unknown) {
        if (!this.isTransientError(err) || attempt === maxAttempts) {
          throw err;
        }
        const delayMs = Math.pow(2, attempt - 1) * 1000;
        this.logger.warn(
          `${label} failed (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms: ${err}`,
        );
        await this.sleep(delayMs);
      }
    }
    throw new Error(`${label} failed after ${maxAttempts} attempts`);
  }

  private isTransientError(err: unknown): boolean {
    if (err && typeof err === "object") {
      const status = (err as { status?: number }).status;
      if (status === 429 || status === 503) return true;
      const code = (err as { code?: string }).code;
      if (
        code === "ECONNRESET" ||
        code === "ETIMEDOUT" ||
        code === "ENOTFOUND" ||
        code === "EAI_AGAIN"
      ) {
        return true;
      }
    }
    return false;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
