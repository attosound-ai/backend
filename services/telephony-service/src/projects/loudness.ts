/**
 * Normalización de la mezcla exportada con UNA ganancia fija.
 *
 * Antes la exportación pasaba la mezcla por `loudnorm` en una sola pasada,
 * que es su modo dinámico: sube y baja el nivel a lo largo del tiempo para
 * llegar a -16 LUFS. El proyecto f86f1b8f (cliente, 22 dic 2026) se oía en el
 * editor a -10,8 LUFS con +7,9 dBTP; publicado quedó a -15,5 LUFS pero cada
 * tramo de 3 s cambió de nivel entre -6,4 y +7,6 dB respecto de la mezcla
 * (desviación 2,8 dB) y el rango de sonoridad bajó de 6,7 a 4,4 LU: "todo
 * cambia de volumen".
 *
 * Ahora se mide la mezcla (sonoridad integrada y pico verdadero, ebur128) y
 * se aplica una sola ganancia hacia -16 LUFS, la que quepa sin pasar de
 * -1,5 dBTP. Si el pico no deja llegar a -16, la mezcla se queda más baja:
 * su dinámica no se toca. El limitador solo entra como red si la cuenta
 * predice muestras por encima de su umbral, y el registro dice cuánto.
 */

/** Sonoridad integrada objetivo, la de siempre. */
export const LOUDNESS_TARGET_LUFS = -16;
/** Pico verdadero máximo tras la ganancia, el mismo TP que usaba loudnorm. */
export const TRUE_PEAK_CEILING_DBTP = -1.5;
/**
 * ebur128 imprime con un decimal: el valor real puede estar 0,05 dB por
 * encima del impreso. Se descuenta para que el techo se cumpla de verdad.
 */
export const MEASURE_ROUNDING_DB = 0.05;
/**
 * Subida máxima. Una mezcla casi muda no se lleva a -16 a costa de subir
 * 40 dB su ruido de fondo.
 */
export const MAX_BOOST_DB = 30;
/**
 * Umbral de la red de seguridad (alimiter, pico de muestra). Queda por encima
 * del techo de pico verdadero, así que con una medida correcta no actúa.
 */
export const SAFETY_LIMIT_DBFS = -1;
/** Por debajo de esto ebur128 no midió nada (silencio o menos de 400 ms). */
const UNMEASURED_LUFS = -69.5;

export interface LoudnessMeasure {
  /** Sonoridad integrada en LUFS, o null si no se pudo medir. */
  integratedLufs: number | null;
  /** Pico de muestra en dBFS, o null (silencio). */
  samplePeakDbfs: number | null;
  /** Pico verdadero en dBTP, o null (silencio). */
  truePeakDbtp: number | null;
}

export type LoudnessReason =
  /** Llega a la sonoridad objetivo sin pasar el techo. */
  | "target"
  /** El pico verdadero no deja llegar: queda por debajo del objetivo. */
  | "peak"
  /** Haría falta subir más de MAX_BOOST_DB. */
  | "max_boost"
  /** Sin sonoridad medible (silencio o muy corto): solo se cuida el pico. */
  | "unmeasured";

export interface LoudnessPlan {
  /** Ganancia fija a aplicar, en dB (redondeada a centésimas). */
  gainDb: number;
  /** La ganancia que pedía el objetivo, sin límite. null si no se midió. */
  wantedGainDb: number | null;
  reason: LoudnessReason;
  /** true si el techo de pico verdadero recortó la ganancia. */
  limitedByPeak: boolean;
  /** Sonoridad que tendrá la salida (integrada + ganancia), o null. */
  expectedLufs: number | null;
  /** Pico verdadero que tendrá la salida, o null. */
  expectedTruePeakDbtp: number | null;
  /** Pico de muestra que tendrá la salida antes de la red, o null. */
  expectedSamplePeakDbfs: number | null;
  /**
   * Cuántos dB por encima del umbral de la red quedaría el pico de muestra:
   * 0 si la red no tiene nada que hacer.
   */
  safetyLimiterDb: number;
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
const finite = (v: number | null | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v);

/**
 * La ganancia fija para una mezcla medida. Función pura: todo lo que decide
 * la normalización está aquí.
 */
export function planLoudnessGain(
  m: LoudnessMeasure,
  opts: {
    targetLufs?: number;
    ceilingDbtp?: number;
    roundingDb?: number;
    maxBoostDb?: number;
    safetyLimitDbfs?: number;
  } = {},
): LoudnessPlan {
  const target = opts.targetLufs ?? LOUDNESS_TARGET_LUFS;
  const ceiling = opts.ceilingDbtp ?? TRUE_PEAK_CEILING_DBTP;
  const rounding = opts.roundingDb ?? MEASURE_ROUNDING_DB;
  const maxBoost = opts.maxBoostDb ?? MAX_BOOST_DB;
  const safety = opts.safetyLimitDbfs ?? SAFETY_LIMIT_DBFS;

  const lufs = finite(m.integratedLufs) && m.integratedLufs > UNMEASURED_LUFS ? m.integratedLufs : null;
  const tp = finite(m.truePeakDbtp) ? m.truePeakDbtp : null;
  const sp = finite(m.samplePeakDbfs) ? m.samplePeakDbfs : tp;
  // Lo más que se puede subir sin pasar el techo de pico verdadero.
  const peakRoom = tp === null ? Infinity : ceiling - tp - rounding;

  let gain: number;
  let wanted: number | null;
  let reason: LoudnessReason;
  if (lufs === null) {
    // Sin sonoridad que perseguir: no se sube nada, solo se baja si el pico
    // ya pasa el techo.
    wanted = null;
    gain = Math.min(0, peakRoom);
    reason = "unmeasured";
  } else {
    wanted = target - lufs;
    gain = wanted;
    reason = "target";
    if (gain > maxBoost) {
      gain = maxBoost;
      reason = "max_boost";
    }
    if (gain > peakRoom) {
      gain = peakRoom;
      reason = "peak";
    }
  }
  gain = round2(gain);
  if (Object.is(gain, -0)) gain = 0;

  const expectedSample = sp === null ? null : round2(sp + gain);
  return {
    gainDb: gain,
    wantedGainDb: wanted === null ? null : round2(wanted),
    reason,
    limitedByPeak: reason === "peak" || (reason === "unmeasured" && gain < 0),
    expectedLufs: lufs === null ? null : round2(lufs + gain),
    expectedTruePeakDbtp: tp === null ? null : round2(tp + gain),
    expectedSamplePeakDbfs: expectedSample,
    safetyLimiterDb:
      expectedSample !== null && expectedSample > safety ? round2(expectedSample - safety) : 0,
  };
}

/**
 * Los filtros de ffmpeg que aplican el plan: la ganancia fija y, solo si la
 * cuenta predice muestras por encima del umbral, el limitador de red. Sin
 * nada que hacer devuelve [] (la mezcla pasa intacta).
 */
export function loudnessFilters(
  plan: LoudnessPlan,
  safetyLimitDbfs: number = SAFETY_LIMIT_DBFS,
): string[] {
  const out: string[] = [];
  if (plan.gainDb !== 0) out.push(`volume=${plan.gainDb.toFixed(2)}dB`);
  if (plan.safetyLimiterDb > 0) {
    const limit = Math.pow(10, safetyLimitDbfs / 20);
    // level=disabled: sin auto nivel, el limitador no sube nada después.
    out.push(`alimiter=limit=${limit.toFixed(4)}:attack=5:release=50:level=disabled`);
  }
  return out;
}

/**
 * Lee el resumen que ebur128 escribe al terminar (stderr de ffmpeg):
 *
 *   Integrated loudness:
 *     I:         -10.8 LUFS
 *   ...
 *   Sample peak:
 *     Peak:        7.9 dBFS
 *   True peak:
 *     Peak:        7.9 dBFS
 *
 * Devuelve null si no hay resumen. "-inf" (silencio) queda como null.
 */
export function parseEbur128Summary(stderr: string): LoudnessMeasure | null {
  const at = stderr.lastIndexOf("Summary:");
  if (at < 0) return null;
  const summary = stderr.slice(at);
  const num = (s: string | undefined): number | null => {
    if (!s) return null;
    const v = Number(s);
    return Number.isFinite(v) ? v : null;
  };
  const integrated = /Integrated loudness:\s*I:\s*(-?[\d.]+|-?inf)\s*LUFS/i.exec(summary);
  const sample = /Sample peak:\s*Peak:\s*(-?[\d.]+|-?inf)\s*dBFS/i.exec(summary);
  const truePeak = /True peak:\s*Peak:\s*(-?[\d.]+|-?inf)\s*dBFS/i.exec(summary);
  if (!integrated) return null;
  return {
    integratedLufs: num(integrated[1]),
    samplePeakDbfs: num(sample?.[1]),
    truePeakDbtp: num(truePeak?.[1]),
  };
}

const fmt = (v: number | null, unit: string): string =>
  v === null ? "n/a" : `${v > 0 ? "+" : ""}${v.toFixed(2)} ${unit}`;

/** Una línea de registro por exportación. */
export function describeLoudness(m: LoudnessMeasure, plan: LoudnessPlan): string {
  return [
    `measured_lufs=${fmt(m.integratedLufs, "LUFS")}`,
    `measured_tp=${fmt(m.truePeakDbtp, "dBTP")}`,
    `measured_sample_peak=${fmt(m.samplePeakDbfs, "dBFS")}`,
    `gain=${fmt(plan.gainDb, "dB")}`,
    `wanted_gain=${fmt(plan.wantedGainDb, "dB")}`,
    `reason=${plan.reason}`,
    `limited_by_peak=${plan.limitedByPeak}`,
    `expected_lufs=${fmt(plan.expectedLufs, "LUFS")}`,
    `expected_tp=${fmt(plan.expectedTruePeakDbtp, "dBTP")}`,
    `safety_limiter=${plan.safetyLimiterDb > 0 ? `on, up to ${plan.safetyLimiterDb.toFixed(2)} dB` : "off"}`,
  ].join(" ");
}
