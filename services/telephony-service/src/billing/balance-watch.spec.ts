import { assessBalance, hourLockKey, LOW_BALANCE_THRESHOLD } from "./balance-watch";

describe("assessBalance", () => {
  it("is fine with an active account above the threshold", () => {
    expect(assessBalance({ balance: 37.55, currency: "USD", status: "active" })).toEqual({
      low: false,
      reasons: [],
    });
  });

  it("is low just below the threshold", () => {
    const r = assessBalance({ balance: 9.99, currency: "USD", status: "active" });
    expect(r.low).toBe(true);
    expect(r.reasons).toEqual(["below_threshold"]);
  });

  it("is not low exactly at the threshold", () => {
    expect(
      assessBalance({ balance: LOW_BALANCE_THRESHOLD, currency: "USD", status: "active" }).low,
    ).toBe(false);
  });

  it("is low with a negative balance (what precedes a suspension)", () => {
    expect(assessBalance({ balance: -0.42, currency: "USD", status: "active" }).low).toBe(true);
  });

  it("is low when Twilio suspended the account, even with money on it", () => {
    const r = assessBalance({ balance: 50, currency: "USD", status: "suspended" });
    expect(r.low).toBe(true);
    expect(r.reasons).toEqual(["account_not_active"]);
  });

  it("treats status case and spaces loosely", () => {
    expect(assessBalance({ balance: 50, currency: "USD", status: " Active " }).low).toBe(false);
    expect(assessBalance({ balance: 50, currency: "USD", status: "CLOSED" }).low).toBe(true);
  });

  it("does not page on an unreadable balance alone", () => {
    const r = assessBalance({ balance: null, currency: null, status: "active" });
    expect(r).toEqual({ low: false, reasons: ["balance_unknown"] });
  });

  it("still pages on a suspended account whose balance could not be read", () => {
    const r = assessBalance({ balance: null, currency: null, status: "suspended" });
    expect(r.low).toBe(true);
    expect(r.reasons).toEqual(["account_not_active", "balance_unknown"]);
  });

  it("does not page on an unreadable status alone", () => {
    expect(assessBalance({ balance: 30, currency: "USD", status: null })).toEqual({
      low: false,
      reasons: ["status_unknown"],
    });
  });

  it("pages when neither the balance nor the status could be read", () => {
    const r = assessBalance({ balance: null, currency: null, status: null });
    expect(r.low).toBe(true);
    expect(r.reasons).toEqual(["status_unknown", "balance_unknown"]);
  });

  it("treats NaN as unknown", () => {
    expect(assessBalance({ balance: Number.NaN, currency: "USD", status: "active" }).reasons).toEqual([
      "balance_unknown",
    ]);
  });

  it("accepts a custom threshold", () => {
    expect(assessBalance({ balance: 15, currency: "USD", status: "active" }, 20).low).toBe(true);
  });
});

describe("hourLockKey", () => {
  it("is the same for every moment of one UTC hour and changes with the next", () => {
    const a = hourLockKey(new Date("2026-12-21T02:00:00Z"));
    const b = hourLockKey(new Date("2026-12-21T02:59:59Z"));
    const c = hourLockKey(new Date("2026-12-21T03:00:00Z"));
    expect(a).toBe("telephony:twilio-balance-check:2026-12-21T02");
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });
});
