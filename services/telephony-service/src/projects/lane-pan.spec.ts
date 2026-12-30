import { LOUDNESS_TARGET_LUFS } from "./loudness";
import {
  exportLoudnessTarget,
  lanePanFilter,
  lanePansFrom,
  mixNeedsStereoForPan,
  normalizePan,
  panGains,
} from "./lane-pan";

describe("lane pan", () => {
  it("normalizes: out of range is clamped, junk and the dead zone are 0", () => {
    expect(normalizePan(0.3)).toBe(0.3);
    expect(normalizePan(-0.75)).toBe(-0.75);
    expect(normalizePan(3)).toBe(1);
    expect(normalizePan(-9)).toBe(-1);
    expect(normalizePan(0.004)).toBe(0);
    expect(normalizePan(-0.0049)).toBe(0);
    expect(normalizePan(0.005)).toBe(0.005);
    for (const junk of [undefined, null, "0.5", NaN, Infinity, -Infinity, {}, true]) {
      expect(normalizePan(junk)).toBe(0);
    }
  });

  it("keeps both sides at 1 in the center, so a project without pan sounds as before", () => {
    expect(panGains(0)).toEqual({ left: 1, right: 1 });
    expect(panGains(undefined)).toEqual({ left: 1, right: 1 });
    expect(panGains(0.004)).toEqual({ left: 1, right: 1 });
  });

  it("follows the app's law: the far side falls with the cosine, the near side stays at 1", () => {
    const hardRight = panGains(1);
    expect(hardRight.right).toBe(1);
    expect(hardRight.left).toBeCloseTo(0, 12);
    const hardLeft = panGains(-1);
    expect(hardLeft.left).toBe(1);
    expect(hardLeft.right).toBeCloseTo(0, 12);
    const halfLeft = panGains(-0.5);
    expect(halfLeft.left).toBe(1);
    expect(halfLeft.right).toBeCloseTo(Math.SQRT1_2, 12);
    const quarterRight = panGains(0.25);
    expect(quarterRight.right).toBe(1);
    expect(quarterRight.left).toBeCloseTo(Math.cos(Math.PI / 8), 12);
    expect(panGains(7)).toEqual(panGains(1));
  });

  it("builds the ffmpeg pan filter, and nothing for a centered lane", () => {
    expect(lanePanFilter(0)).toBeNull();
    expect(lanePanFilter(undefined)).toBeNull();
    expect(lanePanFilter(0.001)).toBeNull();
    expect(lanePanFilter(1)).toBe("pan=stereo|c0=0.000000*c0|c1=1.000000*c1");
    expect(lanePanFilter(-0.5)).toBe("pan=stereo|c0=1.000000*c0|c1=0.707107*c1");
    expect(lanePanFilter(-2)).toBe("pan=stereo|c0=1.000000*c0|c1=0.000000*c1");
  });

  it("reads the pans out of projects.lanes, keeping only lanes off center", () => {
    expect(
      lanePansFrom({
        "0": { pan: 0 },
        "1": { pan: -0.5 },
        "2": { pan: 2 },
        "3": {},
        "4": null,
        "5": { pan: "1" as never },
        x: { pan: 1 },
      }),
    ).toEqual({ 1: -0.5, 2: 1 });
    expect(lanePansFrom(undefined)).toEqual({});
    expect(lanePansFrom(null)).toEqual({});
  });

  it("goes stereo only when a lane that sounds is panned", () => {
    const lanes = [
      { laneIndex: 0, audible: true },
      { laneIndex: 1, audible: false },
    ];
    expect(mixNeedsStereoForPan(lanes, undefined)).toBe(false);
    expect(mixNeedsStereoForPan(lanes, {})).toBe(false);
    expect(mixNeedsStereoForPan(lanes, { 0: 0.001 })).toBe(false);
    // Muted (silent) lane, or a lane with no clips in the export.
    expect(mixNeedsStereoForPan(lanes, { 1: 1 })).toBe(false);
    expect(mixNeedsStereoForPan(lanes, { 7: 1 })).toBe(false);
    expect(mixNeedsStereoForPan(lanes, { 0: -0.3 })).toBe(true);
  });

  it("a mono mix that went stereo only for the pan is normalized 3 LU higher", () => {
    expect(LOUDNESS_TARGET_LUFS).toBe(-16);
    expect(exportLoudnessTarget({ sourceChannels: 1, pannedToStereo: true })).toBe(-13);
    // Mono as today, and stereo from its clips stays as it was, pan or not.
    expect(exportLoudnessTarget({ sourceChannels: 1, pannedToStereo: false })).toBe(-16);
    expect(exportLoudnessTarget({ sourceChannels: 2, pannedToStereo: false })).toBe(-16);
    expect(exportLoudnessTarget({ sourceChannels: 2, pannedToStereo: true })).toBe(-16);
  });
});
