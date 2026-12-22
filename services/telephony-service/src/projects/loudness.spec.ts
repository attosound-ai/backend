import {
  describeLoudness,
  loudnessFilters,
  parseEbur128Summary,
  planLoudnessGain,
} from "./loudness";

describe("planLoudnessGain", () => {
  it("a quiet mix with room goes up to -16 LUFS with one fixed gain", () => {
    const plan = planLoudnessGain({ integratedLufs: -24, samplePeakDbfs: -12, truePeakDbtp: -11.8 });
    expect(plan).toMatchObject({
      gainDb: 8,
      wantedGainDb: 8,
      reason: "target",
      limitedByPeak: false,
      expectedLufs: -16,
      expectedTruePeakDbtp: -3.8,
      safetyLimiterDb: 0,
    });
  });

  it("a loud mix comes down to -16 LUFS", () => {
    const plan = planLoudnessGain({ integratedLufs: -9, samplePeakDbfs: -0.5, truePeakDbtp: -0.3 });
    expect(plan.gainDb).toBe(-7);
    expect(plan.reason).toBe("target");
    expect(plan.expectedTruePeakDbtp).toBe(-7.3);
  });

  it("the client's mix (f86f1b8f, Dec 22 2026): the peak decides, it stays under -16", () => {
    // Measured on the real float mix: -10.8 LUFS, +7.9 dBTP. Reaching -16
    // would only need -5.2 dB but would leave the peak at +2.7 dBTP.
    const plan = planLoudnessGain({ integratedLufs: -10.8, samplePeakDbfs: 7.9, truePeakDbtp: 7.9 });
    expect(plan.reason).toBe("peak");
    expect(plan.limitedByPeak).toBe(true);
    expect(plan.wantedGainDb).toBe(-5.2);
    expect(plan.gainDb).toBe(-9.45);
    expect(plan.expectedTruePeakDbtp!).toBeLessThanOrEqual(-1.5);
    expect(plan.expectedLufs).toBe(-20.25);
    expect(plan.safetyLimiterDb).toBe(0);
  });

  it("never lets the true peak above -1.5 dBTP, counting the 0.05 dB print rounding", () => {
    for (const lufs of [-40, -30, -20, -16, -12, -8, -3]) {
      for (const tp of [-20, -10, -3, -1.5, 0, 3, 9]) {
        const plan = planLoudnessGain({ integratedLufs: lufs, samplePeakDbfs: tp, truePeakDbtp: tp });
        expect(tp + plan.gainDb + 0.05).toBeLessThanOrEqual(-1.5 + 1e-9);
        // And never goes past the target either.
        expect(lufs + plan.gainDb).toBeLessThanOrEqual(-16 + 1e-9);
      }
    }
  });

  it("does not boost a near silent mix by more than 30 dB", () => {
    const plan = planLoudnessGain({ integratedLufs: -60, samplePeakDbfs: -45, truePeakDbtp: -45 });
    expect(plan.gainDb).toBe(30);
    expect(plan.reason).toBe("max_boost");
    expect(plan.limitedByPeak).toBe(false);
  });

  it("silence or a clip too short to gate: no boost, only the peak is cared for", () => {
    expect(
      planLoudnessGain({ integratedLufs: -70, samplePeakDbfs: null, truePeakDbtp: null }),
    ).toMatchObject({ gainDb: 0, reason: "unmeasured", limitedByPeak: false, expectedLufs: null });
    const hot = planLoudnessGain({ integratedLufs: null, samplePeakDbfs: 2, truePeakDbtp: 2.4 });
    expect(hot.gainDb).toBe(-3.95);
    expect(hot.limitedByPeak).toBe(true);
    const quiet = planLoudnessGain({ integratedLufs: -70, samplePeakDbfs: -20, truePeakDbtp: -20 });
    expect(quiet.gainDb).toBe(0);
  });

  it("the safety limiter is planned only when the sample peak would pass its threshold", () => {
    // A sample peak above the true peak is not possible in a sound
    // measurement, but if the numbers ever disagree the net says by how much.
    const odd = planLoudnessGain({ integratedLufs: -20, samplePeakDbfs: 2, truePeakDbtp: -2 });
    expect(odd.gainDb).toBe(0.45);
    expect(odd.safetyLimiterDb).toBe(3.45);
  });
});

describe("loudnessFilters", () => {
  it("a fixed gain is one volume filter and nothing else", () => {
    const plan = planLoudnessGain({ integratedLufs: -10.8, samplePeakDbfs: 7.9, truePeakDbtp: 7.9 });
    expect(loudnessFilters(plan)).toEqual(["volume=-9.45dB"]);
  });

  it("never uses loudnorm, which levels the mix over time", () => {
    for (const lufs of [-40, -16, -5]) {
      const plan = planLoudnessGain({ integratedLufs: lufs, samplePeakDbfs: 0, truePeakDbtp: 0 });
      expect(loudnessFilters(plan).join(",")).not.toMatch(/loudnorm|dynaudnorm|acompressor/);
    }
  });

  it("a mix already at the target passes untouched", () => {
    const plan = planLoudnessGain({ integratedLufs: -16, samplePeakDbfs: -6, truePeakDbtp: -6 });
    expect(loudnessFilters(plan)).toEqual([]);
  });

  it("adds the limiter at -1 dBFS when the net has work", () => {
    const plan = planLoudnessGain({ integratedLufs: -20, samplePeakDbfs: 2, truePeakDbtp: -2 });
    expect(loudnessFilters(plan)).toEqual([
      "volume=0.45dB",
      "alimiter=limit=0.8913:attack=5:release=50:level=disabled",
    ]);
  });
});

describe("parseEbur128Summary", () => {
  const summary = (i: string, sp: string, tp: string) => `
[Parsed_ebur128_0 @ 0x750b040b40] Summary:

  Integrated loudness:
    I:         ${i} LUFS
    Threshold: -21.1 LUFS

  Loudness range:
    LRA:         6.7 LU
    Threshold: -31.0 LUFS
    LRA low:   -15.0 LUFS
    LRA high:   -8.3 LUFS

  Sample peak:
    Peak:        ${sp} dBFS

  True peak:
    Peak:        ${tp} dBFS
[out#0/null @ 0x750b040180] video:0KiB audio:24601KiB`;

  it("reads loudness and both peaks", () => {
    expect(parseEbur128Summary(summary("-10.8", "7.9", "8.1"))).toEqual({
      integratedLufs: -10.8,
      samplePeakDbfs: 7.9,
      truePeakDbtp: 8.1,
    });
  });

  it("silence reads as no peaks", () => {
    expect(parseEbur128Summary(summary("-70.0", "-inf", "-inf"))).toEqual({
      integratedLufs: -70,
      samplePeakDbfs: null,
      truePeakDbtp: null,
    });
  });

  it("no summary, no measure", () => {
    expect(parseEbur128Summary("Error opening input")).toBeNull();
  });
});

describe("describeLoudness", () => {
  it("one line with what was measured, the gain and whether the peak limited it", () => {
    const m = { integratedLufs: -10.8, samplePeakDbfs: 7.9, truePeakDbtp: 7.9 };
    const line = describeLoudness(m, planLoudnessGain(m));
    expect(line).toContain("measured_lufs=-10.80 LUFS");
    expect(line).toContain("measured_tp=+7.90 dBTP");
    expect(line).toContain("gain=-9.45 dB");
    expect(line).toContain("reason=peak");
    expect(line).toContain("limited_by_peak=true");
    expect(line).toContain("safety_limiter=off");
  });
});
