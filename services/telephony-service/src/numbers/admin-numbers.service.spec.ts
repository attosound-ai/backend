import { ConflictException, NotFoundException, BadRequestException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DataSource, Repository } from "typeorm";
import { AdminNumbersService } from "./admin-numbers.service";
import { requireAdmin } from "./admin-numbers.controller";
import { NumberProvisioningService } from "./number-provisioning.service";
import { OwnedNumber, TwilioNumberService } from "./twilio-number.service";
import { ProvisionedNumber } from "../entities/provisioned-number.entity";
import { PhoneNumberAssignment } from "../entities/phone-number-assignment.entity";
import { OutboxService } from "../outbox/outbox.service";

const BASE = "https://telephony.example";
const VOICE = `${BASE}/telephony/webhooks/voice/incoming`;
const STATUS = `${BASE}/telephony/webhooks/voice/status`;
const SID = "PN" + "a".repeat(32);
const REAL = "+18605550101";

function owned(over: Partial<OwnedNumber> = {}): OwnedNumber {
  return {
    sid: SID,
    phoneNumber: REAL,
    friendlyName: "ATTO",
    voiceUrl: "",
    statusCallback: "",
    boughtAt: null,
    ...over,
  };
}

/** A tiny in memory stand in for the two tables, used through the manager. */
class Tables {
  numbers: ProvisionedNumber[] = [];
  routes: PhoneNumberAssignment[] = [];

  private matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([k, v]) => {
      if (v && typeof v === "object" && "_type" in (v as object)) {
        const op = v as { _type: string; _value: unknown };
        if (op._type === "in") return (op._value as unknown[]).includes(row[k]);
        if (op._type === "not") return row[k] !== op._value;
      }
      return row[k] === v;
    });
  }

  private table(entity: unknown): Record<string, unknown>[] {
    return (entity === ProvisionedNumber ? this.numbers : this.routes) as unknown as Record<string, unknown>[];
  }

  manager() {
    return {
      findOne: jest.fn(async (entity: unknown, opts: { where: unknown }) => {
        const wheres = Array.isArray(opts.where) ? opts.where : [opts.where];
        return this.table(entity).find((r) => wheres.some((w) => this.matches(r, w as Record<string, unknown>))) ?? null;
      }),
      find: jest.fn(async (entity: unknown, opts: { where: Record<string, unknown> }) =>
        this.table(entity).filter((r) => this.matches(r, opts.where)),
      ),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      save: jest.fn(async (entity: unknown, row: Record<string, unknown>) => {
        const t = this.table(entity);
        if (!t.includes(row)) t.push(row);
        return row;
      }),
      update: jest.fn(async (entity: unknown, where: Record<string, unknown>, set: Record<string, unknown>) => {
        for (const r of this.table(entity)) if (this.matches(r, where)) Object.assign(r, set);
      }),
    };
  }
}

describe("AdminNumbersService", () => {
  let tables: Tables;
  let twilio: jest.Mocked<TwilioNumberService>;
  let provisioning: jest.Mocked<NumberProvisioningService>;
  let outbox: jest.Mocked<OutboxService>;
  let config: { get: jest.Mock };
  let service: AdminNumbersService;
  const prevBridge = process.env.TWILIO_BRIDGE_NUMBER;
  const prevProtected = process.env.PROTECTED_PHONE_NUMBERS;

  beforeEach(() => {
    process.env.TWILIO_BRIDGE_NUMBER = "+16825550000";
    process.env.PROTECTED_PHONE_NUMBERS = "+14755550000";
    tables = new Tables();
    twilio = {
      listOwned: jest.fn(),
      fetchOwned: jest.fn(),
      configureForCalls: jest.fn(async () => owned({ voiceUrl: VOICE, statusCallback: STATUS })),
    } as unknown as jest.Mocked<TwilioNumberService>;
    provisioning = {
      assignNumberToUser: jest.fn(async () => "+15005551234"),
    } as unknown as jest.Mocked<NumberProvisioningService>;
    outbox = { enqueue: jest.fn(async () => ({})) } as unknown as jest.Mocked<OutboxService>;
    config = {
      get: jest.fn((key: string, def?: unknown) =>
        key === "webhookBaseUrl" ? BASE : key === "twilio.devMode" ? true : def,
      ),
    };
    const dataSource = {
      transaction: jest.fn(async (fn: (m: unknown) => unknown) => fn(tables.manager())),
    } as unknown as DataSource;
    const routeRepo = {
      find: jest.fn(async (opts: { where: Record<string, unknown> }) =>
        tables.routes.filter((r) => r.status === opts.where.status),
      ),
      findOne: jest.fn(async (opts: { where: { phoneNumber: string } }) =>
        tables.routes.find((r) => r.phoneNumber === opts.where.phoneNumber) ?? null,
      ),
    } as unknown as Repository<PhoneNumberAssignment>;
    service = new AdminNumbersService(
      {} as Repository<ProvisionedNumber>,
      routeRepo,
      twilio,
      provisioning,
      config as unknown as ConfigService,
      dataSource,
      outbox,
    );
  });

  afterAll(() => {
    process.env.TWILIO_BRIDGE_NUMBER = prevBridge;
    process.env.PROTECTED_PHONE_NUMBERS = prevProtected;
  });

  function hold(userId: string, phoneNumber: string, extra: Partial<ProvisionedNumber> = {}) {
    tables.numbers.push({
      id: `n-${phoneNumber}`,
      twilioNumberSid: `PN${phoneNumber.replace(/\D/g, "").padEnd(32, "0")}`,
      phoneNumber,
      userId,
      subscriptionId: "sub-1",
      status: "assigned",
      assignedAt: new Date(0),
      releasedAt: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      ...extra,
    } as ProvisionedNumber);
    tables.routes.push({
      id: `r-${phoneNumber}`,
      phoneNumber,
      userId,
      creatorName: "Kerwin",
      subscriptionId: "sub-1",
      status: "active",
      createdAt: new Date(0),
      updatedAt: new Date(0),
    } as PhoneNumberAssignment);
  }

  describe("assign", () => {
    it("swaps a placeholder for the real number, exactly like the manual recipe", async () => {
      hold("250", "+15005553811");
      twilio.fetchOwned.mockResolvedValue(owned());

      const out = await service.assign("250", SID, "Kerwin j Wilkins");

      expect(twilio.configureForCalls).toHaveBeenCalledWith(SID, VOICE, STATUS);
      expect(out.previous).toEqual([{ phoneNumber: "+15005553811", now: "pool" }]);
      const placeholder = tables.numbers.find((n) => n.phoneNumber === "+15005553811")!;
      expect(placeholder).toMatchObject({ status: "available", userId: null, subscriptionId: null });
      const real = tables.numbers.find((n) => n.phoneNumber === REAL)!;
      expect(real).toMatchObject({ status: "assigned", userId: "250", subscriptionId: "sub-1", twilioNumberSid: SID });
      const routes = tables.routes.filter((r) => r.status === "active");
      expect(routes).toHaveLength(1);
      expect(routes[0]).toMatchObject({ phoneNumber: REAL, userId: "250", creatorName: "Kerwin j Wilkins" });
      expect(outbox.enqueue).toHaveBeenCalledWith(
        expect.anything(),
        "number.provisioned",
        "phone_number",
        "250",
        expect.objectContaining({ userId: "250", phoneNumber: REAL, twilioNumberSid: SID, subscriptionId: "sub-1" }),
      );
    });

    it("keeps a replaced REAL number bought, as held, out of the automatic pool", async () => {
      hold("250", "+18605550999");
      twilio.fetchOwned.mockResolvedValue(owned());

      const out = await service.assign("250", SID);

      expect(out.previous).toEqual([{ phoneNumber: "+18605550999", now: "held" }]);
      expect(tables.numbers.find((n) => n.phoneNumber === "+18605550999")!.status).toBe("held");
      expect(tables.routes.find((r) => r.phoneNumber === "+18605550999")!.status).toBe("inactive");
    });

    it("gives a number to a creator who had none and reuses an old route row", async () => {
      tables.routes.push({
        id: "r-old", phoneNumber: REAL, userId: "99", creatorName: null,
        subscriptionId: null, status: "inactive",
        createdAt: new Date(0), updatedAt: new Date(0),
      } as PhoneNumberAssignment);
      twilio.fetchOwned.mockResolvedValue(owned({ voiceUrl: VOICE, statusCallback: STATUS }));

      await service.assign("300", SID, "Book5");

      expect(twilio.configureForCalls).not.toHaveBeenCalled();
      expect(tables.routes).toHaveLength(1);
      expect(tables.routes[0]).toMatchObject({ userId: "300", status: "active", creatorName: "Book5" });
      expect(tables.numbers[0]).toMatchObject({ userId: "300", status: "assigned", subscriptionId: null });
    });

    it("refuses a number another creator holds", async () => {
      hold("238", REAL);
      twilio.fetchOwned.mockResolvedValue(owned());

      await expect(service.assign("250", SID)).rejects.toBeInstanceOf(ConflictException);
      expect(twilio.configureForCalls).not.toHaveBeenCalled();
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });

    it("refuses the platform numbers (bridge and SMS sender)", async () => {
      twilio.fetchOwned.mockResolvedValue(owned({ phoneNumber: "+14755550000" }));
      await expect(service.assign("250", SID)).rejects.toBeInstanceOf(ConflictException);
      twilio.fetchOwned.mockResolvedValue(owned({ phoneNumber: "+16825550000" }));
      await expect(service.assign("250", SID)).rejects.toBeInstanceOf(ConflictException);
    });

    it("refuses a SID that is not on the account and malformed input", async () => {
      twilio.fetchOwned.mockResolvedValue(null);
      await expect(service.assign("250", SID)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.assign("abc", SID)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.assign("250", "PN123")).rejects.toBeInstanceOf(BadRequestException);
    });

    it("does nothing when the creator already has exactly that number", async () => {
      hold("250", REAL, { twilioNumberSid: SID });
      twilio.fetchOwned.mockResolvedValue(owned({ voiceUrl: VOICE, statusCallback: STATUS }));

      const out = await service.assign("250", SID);

      expect(out.unchanged).toBe(true);
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });

    it("leaves the database untouched when Twilio fails", async () => {
      hold("250", "+15005553811");
      twilio.fetchOwned.mockResolvedValue(owned());
      twilio.configureForCalls.mockRejectedValue(new Error("Twilio down"));

      await expect(service.assign("250", SID)).rejects.toThrow("Twilio down");
      expect(tables.numbers[0]).toMatchObject({ status: "assigned", userId: "250" });
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });
  });

  describe("unassign", () => {
    it("holds the real number and hands a placeholder through the normal path", async () => {
      hold("250", REAL);

      const out = await service.unassign("250");

      expect(out.removed).toEqual([REAL]);
      expect(tables.numbers[0]).toMatchObject({ status: "held", userId: null });
      expect(tables.routes[0].status).toBe("inactive");
      expect(provisioning.assignNumberToUser).toHaveBeenCalledWith("250", "sub-1", "Kerwin");
      expect(out.placeholder).toBe("+15005551234");
    });

    it("refuses when there is no real number, and when dev mode is off", async () => {
      hold("250", "+15005553811");
      await expect(service.unassign("250")).rejects.toBeInstanceOf(ConflictException);
      config.get.mockImplementation((key: string, def?: unknown) => (key === "twilio.devMode" ? false : def));
      await expect(service.unassign("250")).rejects.toBeInstanceOf(ConflictException);
      expect(provisioning.assignNumberToUser).not.toHaveBeenCalled();
    });
  });

  describe("overview", () => {
    it("marks each bought number free, assigned or protected, and whether it rings", async () => {
      hold("250", REAL);
      tables.routes.push({
        id: "r-p", phoneNumber: "+15005553811", userId: "281", creatorName: "westcol",
        subscriptionId: null, status: "active", createdAt: new Date(0), updatedAt: new Date(0),
      } as PhoneNumberAssignment);
      twilio.listOwned.mockResolvedValue([
        owned({ voiceUrl: VOICE, statusCallback: STATUS }),
        owned({ sid: "PN" + "b".repeat(32), phoneNumber: "+18605550202" }),
        owned({ sid: "PN" + "c".repeat(32), phoneNumber: "+16825550000" }),
      ]);

      const out = await service.overview();

      const by = Object.fromEntries(out.numbers.map((n) => [n.phoneNumber, n]));
      expect(by[REAL]).toMatchObject({ state: "assigned", userId: "250", callsReady: true });
      expect(by["+18605550202"]).toMatchObject({ state: "free", userId: null, callsReady: false });
      expect(by["+16825550000"].state).toBe("protected");
      expect(out.assignments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ userId: "250", real: true }),
          expect.objectContaining({ userId: "281", real: false }),
        ]),
      );
    });
  });
});

describe("requireAdmin", () => {
  it("is closed when the secret is unset, and checks the header otherwise", () => {
    expect(() => requireAdmin("x", "")).toThrow(ServiceUnavailableException);
    expect(() => requireAdmin(undefined, "secret")).toThrow(UnauthorizedException);
    expect(() => requireAdmin("secreT", "secret")).toThrow(UnauthorizedException);
    expect(() => requireAdmin("secret", "secret")).not.toThrow();
  });
});
