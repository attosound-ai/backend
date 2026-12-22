import {
  describeLoudness,
  LimiterMeter,
  loudnessFilters,
  parseEbur128Summary,
  planLoudnessGain,
  truePeakLimiterFilters,
} from "./loudness";

describe("planLoudnessGain", () => {
  it("a quiet mix with room goes up to -16 LUFS with one fixed gain, no limiter", () => {
    const plan = planLoudnessGain({ integratedLufs: -24, samplePeakDbfs: -12, truePeakDbtp: -11.8 });
    expect(plan).toEqual({
      gainDb: 8,
      wantedGainDb: 8,
      reason: "target",
      expectedLufs: -16,
      expectedTruePeakDbtp: -3.8,
      limiter: false,
    });
  });

  it("a loud mix comes down to -16 LUFS", () => {
    const plan = planLoudnessGain({ integratedLufs: -9, samplePeakDbfs: -0.5, truePeakDbtp: -0.3 });
    expect(plan.gainDb).toBe(-7);
    expect(plan.limiter).toBe(false);
  });

  it("the client's mix (f86f1b8f, Dec 22 2026): reaches -16, the limiter takes the peaks", () => {
    // Measured on the real float mix: -10.8 LUFS, +7.9 dBTP. The gain is not
    // cut back for the peak (that left the post at -20.3 LUFS).
    const plan = planLoudnessGain({ integratedLufs: -10.8, samplePeakDbfs: 7.9, truePeakDbtp: 7.9 });
    expect(plan).toMatchObject({
      gainDb: -5.2,
      reason: "target",
      expectedLufs: -16,
      expectedTruePeakDbtp: 2.7,
      limiter: true,
    });
  });

  it("the gain always aims at -16, whatever the peak; the limiter is on exactly when the peak passes its -1.8 dBFS threshold", () => {
    for (const lufs of [-35, -30, -20, -16, -12, -8, -3]) {
      for (const tp of [-20, -10, -3, -1.5, 0, 3, 9]) {
        const plan = planLoudnessGain({ integratedLufs: lufs, samplePeakDbfs: tp, truePeakDbtp: tp });
        expect(lufs + plan.gainDb).toBeCloseTo(-16, 5);
        expect(plan.limiter).toBe(tp + plan.gainDb + 0.05 > -1.8);
      }
    }
  });

  it("counts the 0.05 dB print rounding: a peak printed at the threshold gets the limiter", () => {
    expect(planLoudnessGain({ integratedLufs: -16, samplePeakDbfs: -1.9, truePeakDbtp: -1.8 }).limiter).toBe(true);
    expect(planLoudnessGain({ integratedLufs: -16, samplePeakDbfs: -2, truePeakDbtp: -1.9 }).limiter).toBe(false);
  });

  it("the 8 kHz calls measured on Dec 22 all reach -16 under the +20 dB cap", () => {
    for (const [lufs, tp] of [[-27.7, -5.5], [-29.6, -7.0], [-29.4, -6.3], [-14.7, -2.6], [-12.1, 0.1]]) {
      const plan = planLoudnessGain({ integratedLufs: lufs, samplePeakDbfs: tp, truePeakDbtp: tp });
      expect(plan.reason).toBe("target");
      expect(plan.expectedLufs).toBe(-16);
    }
  });

  it("does not boost a near silent take by more than 20 dB", () => {
    const plan = planLoudnessGain({ integratedLufs: -60, samplePeakDbfs: -45, truePeakDbtp: -45 });
    expect(plan).toMatchObject({ gainDb: 20, wantedGainDb: 44, reason: "max_boost", expectedLufs: -40, limiter: false });
    // -38 LUFS is the quietest take that still ends at -18, where loudnorm left calls.
    expect(planLoudnessGain({ integratedLufs: -38, samplePeakDbfs: -20, truePeakDbtp: -20 }).expectedLufs).toBe(-18);
  });

  it("silence or a clip too short to gate: no gain, the limiter only if the peak is hot", () => {
    expect(
      planLoudnessGain({ integratedLufs: -70, samplePeakDbfs: null, truePeakDbtp: null }),
    ).toMatchObject({ gainDb: 0, reason: "unmeasured", expectedLufs: null, limiter: false });
    const hot = planLoudnessGain({ integratedLufs: null, samplePeakDbfs: 2, truePeakDbtp: 2.4 });
    expect(hot).toMatchObject({ gainDb: 0, reason: "unmeasured", limiter: true });
    expect(planLoudnessGain({ integratedLufs: -70, samplePeakDbfs: -20, truePeakDbtp: -20 }).gainDb).toBe(0);
  });
});

describe("loudnessFilters", () => {
  it("without a hot peak it is one volume filter and nothing else", () => {
    const plan = planLoudnessGain({ integratedLufs: -24, samplePeakDbfs: -12, truePeakDbtp: -11.8 });
    expect(loudnessFilters(plan, 48000)).toEqual(["volume=8.00dB"]);
  });

  it("with a hot peak: the gain, then the limiter at 4x the mix rate and back", () => {
    const plan = planLoudnessGain({ integratedLufs: -10.8, samplePeakDbfs: 7.9, truePeakDbtp: 7.9 });
    expect(loudnessFilters(plan, 48000)).toEqual([
      "volume=-5.20dB",
      "aresample=192000",
      "alimiter=limit=0.81283:attack=5:release=100:asc=1:level=0:latency=1",
      "aresample=48000",
    ]);
    // A phone mix stays at its 8 kHz after the limiter.
    expect(truePeakLimiterFilters(8000)).toEqual([
      "aresample=32000",
      "alimiter=limit=0.81283:attack=5:release=100:asc=1:level=0:latency=1",
      "aresample=8000",
    ]);
  });

  it("never uses loudnorm or a compressor, which level the mix over time", () => {
    for (const lufs of [-40, -16, -5]) {
      const plan = planLoudnessGain({ integratedLufs: lufs, samplePeakDbfs: 3, truePeakDbtp: 3 });
      expect(loudnessFilters(plan, 48000).join(",")).not.toMatch(/loudnorm|dynaudnorm|acompressor/);
    }
  });

  it("the limiter never auto levels and always compensates its lookahead", () => {
    const lim = truePeakLimiterFilters(44100)[1];
    expect(lim).toContain("level=0");
    expect(lim).toContain("latency=1");
  });

  it("a mix already at the target with room passes untouched", () => {
    const plan = planLoudnessGain({ integratedLufs: -16, samplePeakDbfs: -6, truePeakDbtp: -6 });
    expect(loudnessFilters(plan, 48000)).toEqual([]);
  });
});

describe("LimiterMeter", () => {
  /** Frames intercalados [antes..., después...] en f32le. */
  const frames = (pairs: Array<[number, number]>, channels: number): Buffer => {
    const f = new Float32Array(pairs.length * channels * 2);
    pairs.forEach(([pre, post], i) => {
      for (let c = 0; c < channels; c++) {
        f[i * channels * 2 + c] = pre;
        f[i * channels * 2 + channels + c] = post;
      }
    });
    return Buffer.from(f.buffer);
  };

  it("counts the blocks that lost more than 0.5 dB and the largest loss", () => {
    // 1000 Hz: 100 frames per 100 ms block.
    const m = new LimiterMeter(2, 1000);
    const untouched = Array.from({ length: 100 }, () => [0.5, 0.5] as [number, number]);
    const lightly = Array.from({ length: 100 }, () => [0.5, 0.5 * 10 ** (-0.3 / 20)] as [number, number]);
    const hard = Array.from({ length: 100 }, () => [1.6, 0.83] as [number, number]);
    m.push(frames([...untouched, ...lightly, ...hard, ...untouched], 2));
    const r = m.result();
    expect(r.blocks).toBe(4);
    expect(r.limitedBlocks).toBe(1);
    expect(r.limitedPercent).toBe(25);
    expect(r.maxReductionDb).toBeCloseTo(20 * Math.log10(1.6 / 0.83), 1);
  });

  it("silent blocks are not counted, and chunks cut mid frame are joined", () => {
    const m = new LimiterMeter(1, 1000);
    const silent = frames(Array.from({ length: 100 }, () => [0, 0] as [number, number]), 1);
    const loud = frames(Array.from({ length: 100 }, () => [1, 0.5] as [number, number]), 1);
    const all = Buffer.concat([silent, loud]);
    // Trozos de 7 bytes: ninguno cae en el borde de una muestra.
    for (let i = 0; i < all.length; i += 7) m.push(all.subarray(i, i + 7));
    const r = m.result();
    expect(r.blocks).toBe(1);
    expect(r.limitedBlocks).toBe(1);
    expect(r.maxReductionDb).toBeCloseTo(6.02, 1);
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
  const m = { integratedLufs: -10.8, samplePeakDbfs: 7.9, truePeakDbtp: 7.9 };

  it("one line with what was measured, the gain and how much the limiter worked", () => {
    const line = describeLoudness(m, planLoudnessGain(m), {
      blocks: 1312,
      limitedBlocks: 81,
      limitedPercent: 6.17,
      maxReductionDb: 4.7,
    });
    expect(line).toContain("measured_lufs=-10.80 LUFS");
    expect(line).toContain("measured_tp=+7.90 dBTP");
    expect(line).toContain("gain=-5.20 dB");
    expect(line).toContain("reason=target");
    expect(line).toContain("tp_after_gain=+2.70 dBTP");
    expect(line).toContain("limiter=on max_reduction=4.70 dB blocks_over_0.5dB=6.17% (81/1312)");
  });

  it("says off when the limiter was not needed", () => {
    const quiet = { integratedLufs: -24, samplePeakDbfs: -12, truePeakDbtp: -11.8 };
    expect(describeLoudness(quiet, planLoudnessGain(quiet), null)).toContain("limiter=off");
  });
});
