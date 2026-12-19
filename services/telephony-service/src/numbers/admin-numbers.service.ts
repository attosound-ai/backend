import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectRepository } from "@nestjs/typeorm";
import { DataSource, EntityManager, In, Not, Repository } from "typeorm";
import { ProvisionedNumber } from "../entities/provisioned-number.entity";
import { PhoneNumberAssignment } from "../entities/phone-number-assignment.entity";
import { OutboxService } from "../outbox/outbox.service";
import { NumberProvisioningService } from "./number-provisioning.service";
import { OwnedNumber, TwilioNumberService } from "./twilio-number.service";

/** How a bought Twilio number stands for the admin panel. */
export type AdminNumberState = "free" | "assigned" | "protected";

export interface AdminNumber extends OwnedNumber {
  state: AdminNumberState;
  /** Owner when `state` is assigned. */
  userId: string | null;
  creatorName: string | null;
  /** True when incoming calls reach our handler (voice URL and status callback). */
  callsReady: boolean;
}

export interface AdminAssignment {
  userId: string;
  phoneNumber: string;
  creatorName: string | null;
  /** False for the dev mode placeholders (+1500555xxxx), which cannot take calls. */
  real: boolean;
}

export interface AdminNumbersOverview {
  numbers: AdminNumber[];
  assignments: AdminAssignment[];
  expectedVoiceUrl: string;
}

export interface AssignResult {
  userId: string;
  phoneNumber: string;
  twilioNumberSid: string;
  /** Numbers the creator held before, and where each one went. */
  previous: { phoneNumber: string; now: "pool" | "held" }[];
  unchanged: boolean;
}

/**
 * The operator side of numbers (Dec 19 2026): Anthony gives a creator a real
 * number he already bought on Twilio, from the admin panel, without anyone
 * touching the database.
 *
 * It does through code exactly what the manual recipe did (see the creators
 * 238, 250, 254 and 281): point the Twilio number at our call handlers, mark
 * it assigned to the creator in provisioned_numbers, route it to them in
 * phone_number_assignments, take the creator's old number off them, and tell
 * payment-service through the outbox (number.provisioned) so the
 * subscription's bridge_number, which the app shows, follows.
 */
@Injectable()
export class AdminNumbersService {
  private readonly logger = new Logger(AdminNumbersService.name);

  constructor(
    @InjectRepository(ProvisionedNumber)
    private readonly numberRepo: Repository<ProvisionedNumber>,
    @InjectRepository(PhoneNumberAssignment)
    private readonly assignmentRepo: Repository<PhoneNumberAssignment>,
    private readonly twilioNumbers: TwilioNumberService,
    private readonly provisioning: NumberProvisioningService,
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
    private readonly outbox: OutboxService,
  ) {}

  private webhookUrls(): { voiceUrl: string; statusUrl: string } {
    const base = this.config
      .get<string>("webhookBaseUrl", "http://localhost:3009")
      .replace(/\/$/, "");
    return {
      voiceUrl: `${base}/telephony/webhooks/voice/incoming`,
      statusUrl: `${base}/telephony/webhooks/voice/status`,
    };
  }

  /** Every bought number with its owner, plus every active route. */
  async overview(): Promise<AdminNumbersOverview> {
    const [owned, active] = await Promise.all([
      this.twilioNumbers.listOwned(),
      this.assignmentRepo.find({ where: { status: "active" } }),
    ]);
    const { voiceUrl, statusUrl } = this.webhookUrls();
    const protectedSet = NumberProvisioningService.protectedNumbers();
    const byPhone = new Map(active.map((a) => [a.phoneNumber, a]));

    const numbers: AdminNumber[] = owned
      .map((n) => {
        const route = byPhone.get(n.phoneNumber) ?? null;
        const state: AdminNumberState = protectedSet.has(n.phoneNumber)
          ? "protected"
          : route
            ? "assigned"
            : "free";
        return {
          ...n,
          state,
          userId: route?.userId ?? null,
          creatorName: route?.creatorName ?? null,
          callsReady: n.voiceUrl === voiceUrl && n.statusCallback === statusUrl,
        };
      })
      .sort((a, b) => a.phoneNumber.localeCompare(b.phoneNumber));

    const assignments: AdminAssignment[] = active.map((a) => ({
      userId: a.userId,
      phoneNumber: a.phoneNumber,
      creatorName: a.creatorName,
      real: NumberProvisioningService.isRealTwilioNumber(a.phoneNumber),
    }));

    return { numbers, assignments, expectedVoiceUrl: voiceUrl };
  }

  /**
   * Give `userId` the bought number `twilioNumberSid`.
   *
   * Refuses a number another user holds (take it off them first, so nobody
   * loses their line by a slip of the mouse) and the platform's own numbers.
   * The creator's previous number leaves them: a placeholder goes back to the
   * pool, a real one stays bought as `held` and shows as free in the panel.
   */
  async assign(
    userIdRaw: string,
    twilioNumberSidRaw: string,
    creatorNameRaw?: string | null,
  ): Promise<AssignResult> {
    const userId = String(userIdRaw ?? "").trim();
    const sid = String(twilioNumberSidRaw ?? "").trim();
    const creatorName = (creatorNameRaw ?? "").toString().trim().slice(0, 100) || null;
    if (!/^\d+$/.test(userId)) {
      throw new BadRequestException("userId must be the numeric id of the creator");
    }
    if (!/^PN[0-9a-fA-F]{32}$/.test(sid)) {
      throw new BadRequestException("phoneNumberSid must be a Twilio number SID (PN...)");
    }

    const owned = await this.twilioNumbers.fetchOwned(sid);
    if (!owned) {
      throw new NotFoundException("That number is not on the Twilio account");
    }
    const phoneNumber = owned.phoneNumber;
    if (NumberProvisioningService.protectedNumbers().has(phoneNumber)) {
      throw new ConflictException(
        `${phoneNumber} is a platform number (bridge or SMS sender) and cannot be given to a creator`,
      );
    }

    const route = await this.assignmentRepo.findOne({ where: { phoneNumber } });
    if (route && route.status === "active" && route.userId !== userId) {
      throw new ConflictException(
        `${phoneNumber} already belongs to user ${route.userId}. Take it off them first.`,
      );
    }

    // Twilio first: if it fails nothing in the database has changed, and a
    // number that is routed to the creator but rings nowhere never exists.
    const { voiceUrl, statusUrl } = this.webhookUrls();
    if (owned.voiceUrl !== voiceUrl || owned.statusCallback !== statusUrl) {
      await this.twilioNumbers.configureForCalls(sid, voiceUrl, statusUrl);
    }

    const result = await this.dataSource.transaction(async (manager) => {
      // Lock the number's row (if any) and every row the creator holds, so two
      // clicks or two operators cannot hand the same number out twice.
      const row = await manager.findOne(ProvisionedNumber, {
        where: [{ phoneNumber }, { twilioNumberSid: sid }],
        lock: { mode: "pessimistic_write" },
      });
      if (row && row.status === "assigned" && row.userId && row.userId !== userId) {
        throw new ConflictException(
          `${phoneNumber} already belongs to user ${row.userId}. Take it off them first.`,
        );
      }

      const held = await manager.find(ProvisionedNumber, {
        where: { userId, status: "assigned" },
        lock: { mode: "pessimistic_write" },
      });
      const others = held.filter((h) => h.phoneNumber !== phoneNumber);
      const alreadyTheirs =
        !!row && row.status === "assigned" && row.userId === userId &&
        others.length === 0 &&
        !!route && route.status === "active" && route.userId === userId;
      if (alreadyTheirs) {
        return { previous: [], unchanged: true, subscriptionId: row.subscriptionId };
      }

      const userRoutes = await manager.find(PhoneNumberAssignment, {
        where: { userId, status: "active" },
      });
      const subscriptionId =
        others.find((h) => h.subscriptionId)?.subscriptionId ??
        userRoutes.find((r) => r.subscriptionId)?.subscriptionId ??
        row?.subscriptionId ??
        null;
      const name =
        creatorName ?? userRoutes.find((r) => r.creatorName)?.creatorName ?? null;

      const previous = await this.takeOff(manager, others, phoneNumber, userId);

      const now = new Date();
      const target =
        row ??
        manager.create(ProvisionedNumber, {
          twilioNumberSid: sid,
          phoneNumber,
        });
      target.twilioNumberSid = sid;
      target.phoneNumber = phoneNumber;
      target.userId = userId;
      target.subscriptionId = subscriptionId;
      target.status = "assigned";
      target.assignedAt = now;
      target.releasedAt = null;
      await manager.save(ProvisionedNumber, target);

      // phoneNumber is unique on the routes table: reuse the row when the
      // number was routed before (to this creator or to someone long gone).
      const targetRoute =
        (await manager.findOne(PhoneNumberAssignment, { where: { phoneNumber } })) ??
        manager.create(PhoneNumberAssignment, { phoneNumber });
      targetRoute.userId = userId;
      targetRoute.subscriptionId = subscriptionId;
      targetRoute.creatorName = name;
      targetRoute.status = "active";
      await manager.save(PhoneNumberAssignment, targetRoute);

      await this.outbox.enqueue(manager, "number.provisioned", "phone_number", userId, {
        userId,
        subscriptionId,
        phoneNumber,
        twilioNumberSid: sid,
        source: "admin",
      });

      return { previous, unchanged: false, subscriptionId };
    });

    this.logger.log(
      `ADMIN: ${phoneNumber} assigned to user ${userId}` +
        (result.previous.length
          ? ` (before: ${result.previous.map((p) => `${p.phoneNumber}->${p.now}`).join(", ")})`
          : "") +
        (result.unchanged ? " (already theirs)" : ""),
    );

    return {
      userId,
      phoneNumber,
      twilioNumberSid: sid,
      previous: result.previous,
      unchanged: result.unchanged,
    };
  }

  /**
   * Take the real number off a creator. It stays bought (`held`, free in the
   * panel) and the creator gets a placeholder from the pool through the normal
   * path, which also updates their subscription's bridge number.
   *
   * Only while TWILIO_DEV_MODE is on: with it off the normal path BUYS a new
   * number, which is not something a click on "remove" should do.
   */
  async unassign(userIdRaw: string): Promise<{ userId: string; removed: string[]; placeholder: string | null }> {
    const userId = String(userIdRaw ?? "").trim();
    if (!/^\d+$/.test(userId)) {
      throw new BadRequestException("userId must be the numeric id of the creator");
    }
    if (!this.config.get<boolean>("twilio.devMode", false)) {
      throw new ConflictException(
        "Removing a number is only available while the service hands out placeholder numbers",
      );
    }

    const done = await this.dataSource.transaction(async (manager) => {
      const held = await manager.find(ProvisionedNumber, {
        where: { userId, status: "assigned" },
        lock: { mode: "pessimistic_write" },
      });
      const real = held.filter((h) => NumberProvisioningService.isRealTwilioNumber(h.phoneNumber));
      if (real.length === 0) {
        throw new ConflictException("This creator has no real number to remove");
      }
      const routes = await manager.find(PhoneNumberAssignment, {
        where: { userId, status: "active" },
      });
      const subscriptionId =
        real.find((h) => h.subscriptionId)?.subscriptionId ??
        routes.find((r) => r.subscriptionId)?.subscriptionId ??
        null;
      const creatorName = routes.find((r) => r.creatorName)?.creatorName ?? null;
      const previous = await this.takeOff(manager, real, null, userId);
      return { removed: previous.map((p) => p.phoneNumber), subscriptionId, creatorName };
    });

    // Outside the transaction: the normal path opens its own, and with the
    // real number gone it hands out a pool placeholder and enqueues
    // number.provisioned, so the app stops showing the removed number.
    const placeholder = await this.provisioning.assignNumberToUser(
      userId,
      // The column is nullable; the method's type predates that.
      done.subscriptionId as string,
      done.creatorName ?? undefined,
    );

    this.logger.log(
      `ADMIN: real number(s) ${done.removed.join(", ")} taken off user ${userId}; placeholder ${placeholder}`,
    );
    return { userId, removed: done.removed, placeholder };
  }

  /**
   * Take `rows` off `userId`: placeholders back to the pool, real numbers
   * held. Their routes stop. `keepPhone` is the number being given, whose
   * route the caller rewrites.
   */
  private async takeOff(
    manager: EntityManager,
    rows: ProvisionedNumber[],
    keepPhone: string | null,
    userId: string,
  ): Promise<{ phoneNumber: string; now: "pool" | "held" }[]> {
    const now = new Date();
    const previous: { phoneNumber: string; now: "pool" | "held" }[] = [];
    for (const old of rows) {
      const real = NumberProvisioningService.isRealTwilioNumber(old.phoneNumber);
      old.status = real ? "held" : "available";
      old.userId = null;
      old.subscriptionId = null;
      old.releasedAt = now;
      await manager.save(ProvisionedNumber, old);
      previous.push({ phoneNumber: old.phoneNumber, now: real ? "held" : "pool" });
    }
    const stop = rows.map((r) => r.phoneNumber).filter((p) => p !== keepPhone);
    if (stop.length > 0) {
      await manager.update(
        PhoneNumberAssignment,
        { phoneNumber: In(stop) },
        { status: "inactive" },
      );
    }
    // A route left active for this creator on a number with no provisioned
    // row (hand made rows) would keep ringing them: stop those too.
    const stray = { userId, status: "active", ...(keepPhone ? { phoneNumber: Not(keepPhone) } : {}) };
    await manager.update(PhoneNumberAssignment, stray, { status: "inactive" });
    return previous;
  }
}
