/**
 * Normalización de la mezcla exportada: UNA ganancia fija hacia -16 LUFS y,
 * solo si el pico pasa el techo, un limitador de pico verdadero a -1,5 dBTP.
 *
 * Antes la exportación pasaba la mezcla por `loudnorm` en una sola pasada,
 * que es su modo dinámico: sube y baja el nivel a lo largo del tiempo. El
 * proyecto f86f1b8f (cliente, 22 dic 2026) se oía en el editor a -10,8 LUFS
 * con +7,9 dBTP; publicado quedó a -15,5 LUFS, pero cada tramo de 3 s cambió
 * de nivel entre -6,4 y +7,6 dB respecto de la mezcla (desviación 2,8 dB) y
 * el rango de sonoridad bajó de 6,7 a 4,4 LU: "todo cambia de volumen".
 *
 * Ahora: se mide la mezcla (ebur128), se aplica la ganancia que la lleva a
 * -16 LUFS sin mirar el pico (una mezcla con picos no queda más baja que las
 * demás en el feed) y, si el pico verdadero resultante pasa de -1,8 dBTP, un
 * limitador con lookahead recorta solo esos picos. En f86f1b8f la salida
 * queda a -16,3 LUFS con 0,3 dB de desviación por tramo de 3 s; el
 * limitador actúa más de 0,5 dB en el 5 % de los bloques de 100 ms.
 */

/** Sonoridad integrada objetivo, la de siempre. */
export const LOUDNESS_TARGET_LUFS = -16;
/**
 * Pico verdadero máximo del archivo publicado, el mismo TP que usaba
 * loudnorm. Se cumple también después del AAC: ver LIMITER.thresholdDbfs.
 */
export const TRUE_PEAK_CEILING_DBTP = -1.5;
/**
 * ebur128 imprime con un decimal: el valor real puede estar 0,05 dB por
 * encima del impreso. Se cuenta al decidir si hace falta el limitador.
 */
export const MEASURE_ROUNDING_DB = 0.05;
/**
 * Subida máxima. loudnorm llevaba cualquier llamada a ~-18 LUFS, con tramos
 * subidos hasta +23,5 dB (pausas y ruido de la línea incluidos). Con +20 dB
 * toda toma que entre a -38 LUFS o más queda como hoy o mejor; las 6 llamadas
 * de 8 kHz medidas el 22 dic (de -29,6 a -12,1 LUFS) llegan todas a -16, la
 * más baja con +13,6 dB. Una toma casi muda no se sube más que esto.
 */
export const MAX_BOOST_DB = 20;
/** Por debajo de esto ebur128 no midió nada (silencio o menos de 400 ms). */
const UNMEASURED_LUFS = -69.5;

/**
 * El limitador: alimiter de ffmpeg sobre la señal sobremuestreada 4 veces,
 * para que vea los picos entre muestras (pico verdadero) y no solo los de
 * muestra. Parámetros, medidos sobre f86f1b8f y con un bajo de 50 Hz que
 * pasa 4 dB el umbral (22 dic 2026):
 *
 * - umbral -1,8 dBFS a 4x: el WAV sale a -1,8 dBTP y el AAC de 256 kbps,
 *   que sube los picos unos 0,2 dB, queda a -1,6 dBTP, dentro del techo de
 *   -1,5. Con -1,6 el WAV cumplía pero el AAC publicado salía a -1,4.
 * - ataque (lookahead) 5 ms: la reducción empieza 5 ms antes del pico y
 *   llega en rampa, sin clic; cubre medio ciclo de 100 Hz. 1 ms no mejoró
 *   nada medible.
 * - release 100 ms: con 50 ms la distorsión del bajo es -43,9 dB (0,6 %),
 *   con 100 ms -48,5 dB (0,4 %). Más largo bombea: con 300 ms el limitador
 *   pasa a tocar el 9 % de los bloques (500 ms: 12 %) y la desviación por
 *   tramo sube de 0,35 a 0,44 dB (0,47).
 * - asc (release automático): alarga el release cuando el limitador trabaja
 *   seguido, que es donde un release corto distorsiona y uno fijo bombea.
 * - level=0: sin el autonivel de alimiter, que sube toda la salida hasta el
 *   umbral; latency=1: compensa el retardo del lookahead (sin esto el audio
 *   sale corrido 5 ms).
 */
export const LIMITER = {
  thresholdDbfs: -1.8,
  oversample: 4,
  attackMs: 5,
  releaseMs: 100,
  asc: true,
} as const;

/** Bloques de 100 ms para contar cuánto actuó el limitador. */
export const REDUCTION_BLOCK_MS = 100;
/** Un bloque cuenta como limitado si perdió más que esto. */
export const REDUCTION_REPORT_DB = 0.5;
/** Bloques más bajos que esto (antes del limitador) no se cuentan. */
const REDUCTION_FLOOR_DBFS = -50;

export interface LoudnessMeasure {
  /** Sonoridad integrada en LUFS, o null si no se pudo medir. */
  integratedLufs: number | null;
  /** Pico de muestra en dBFS, o null (silencio). */
  samplePeakDbfs: number | null;
  /** Pico verdadero en dBTP, o null (silencio). */
  truePeakDbtp: number | null;
}

export type LoudnessReason =
  /** Llega a la sonoridad objetivo. */
  | "target"
  /** Haría falta subir más de MAX_BOOST_DB: queda por debajo. */
  | "max_boost"
  /** Sin sonoridad medible (silencio o muy corto): sin ganancia. */
  | "unmeasured";

export interface LoudnessPlan {
  /** Ganancia fija a aplicar, en dB (redondeada a centésimas). */
  gainDb: number;
  /** La ganancia que pedía el objetivo, sin tope. null si no se midió. */
  wantedGainDb: number | null;
  reason: LoudnessReason;
  /** Sonoridad tras la ganancia (antes del limitador), o null. */
  expectedLufs: number | null;
  /** Pico verdadero tras la ganancia (antes del limitador), o null. */
  expectedTruePeakDbtp: number | null;
  /** true si ese pico pasa el umbral del limitador y hace falta. */
  limiter: boolean;
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
const finite = (v: number | null | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v);

/**
 * La ganancia fija para una mezcla medida, y si hace falta el limitador.
 * Función pura: todo lo que decide la normalización está aquí.
 */
export function planLoudnessGain(
  m: LoudnessMeasure,
  opts: {
    targetLufs?: number;
    limiterThresholdDbfs?: number;
    roundingDb?: number;
    maxBoostDb?: number;
  } = {},
): LoudnessPlan {
  const target = opts.targetLufs ?? LOUDNESS_TARGET_LUFS;
  // El limitador entra cuando el pico pasaría su propio umbral, que deja el
  // margen del AAC bajo el techo de -1,5 dBTP.
  const ceiling = opts.limiterThresholdDbfs ?? LIMITER.thresholdDbfs;
  const rounding = opts.roundingDb ?? MEASURE_ROUNDING_DB;
  const maxBoost = opts.maxBoostDb ?? MAX_BOOST_DB;

  const lufs = finite(m.integratedLufs) && m.integratedLufs > UNMEASURED_LUFS ? m.integratedLufs : null;
  // Sin pico verdadero (no debería pasar), el de muestra es la cota.
  const tp = finite(m.truePeakDbtp) ? m.truePeakDbtp : finite(m.samplePeakDbfs) ? m.samplePeakDbfs : null;

  let gain = 0;
  let wanted: number | null = null;
  let reason: LoudnessReason = "unmeasured";
  if (lufs !== null) {
    wanted = target - lufs;
    gain = wanted;
    reason = "target";
    if (gain > maxBoost) {
      gain = maxBoost;
      reason = "max_boost";
    }
  }
  gain = round2(gain);
  if (Object.is(gain, -0)) gain = 0;

  const expectedTp = tp === null ? null : round2(tp + gain);
  return {
    gainDb: gain,
    wantedGainDb: wanted === null ? null : round2(wanted),
    reason,
    expectedLufs: lufs === null ? null : round2(lufs + gain),
    expectedTruePeakDbtp: expectedTp,
    limiter: expectedTp !== null && expectedTp + rounding > ceiling,
  };
}

/** Los filtros del limitador de pico verdadero para una mezcla a `sampleRate`. */
export function truePeakLimiterFilters(sampleRate: number): string[] {
  const limit = Math.pow(10, LIMITER.thresholdDbfs / 20);
  return [
    `aresample=${sampleRate * LIMITER.oversample}`,
    `alimiter=limit=${limit.toFixed(5)}:attack=${LIMITER.attackMs}:release=${LIMITER.releaseMs}` +
      `:asc=${LIMITER.asc ? 1 : 0}:level=0:latency=1`,
    `aresample=${sampleRate}`,
  ];
}

/**
 * Los filtros de ffmpeg que aplican el plan: la ganancia fija y, solo si el
 * pico pasa el techo, el limitador. Sin nada que hacer devuelve [] (la
 * mezcla pasa intacta).
 */
export function loudnessFilters(plan: LoudnessPlan, sampleRate: number): string[] {
  const out: string[] = [];
  if (plan.gainDb !== 0) out.push(`volume=${plan.gainDb.toFixed(2)}dB`);
  if (plan.limiter) out.push(...truePeakLimiterFilters(sampleRate));
  return out;
}

export interface LimiterReport {
  /** Bloques de 100 ms con sonido (por encima de -50 dBFS antes). */
  blocks: number;
  /** Bloques que perdieron más de 0,5 dB. */
  limitedBlocks: number;
  /** Porcentaje de bloques con sonido que perdieron más de 0,5 dB. */
  limitedPercent: number;
  /** La mayor reducción de un bloque, en dB (positiva). */
  maxReductionDb: number;
}

/**
 * Cuánto actuó el limitador, comparando el pico de cada bloque antes
 * (mezcla con la ganancia) y después (archivo entregado). Las muestras
 * llegan intercaladas: los `channels` primeros son el antes y los
 * `channels` siguientes el después, como los deja `amerge`.
 */
export class LimiterMeter {
  private readonly frameFloats: number;
  private readonly blockFrames: number;
  private framesInBlock = 0;
  private pre = 0;
  private post = 0;
  private carry: Buffer = Buffer.alloc(0);
  private blocks = 0;
  private limited = 0;
  private maxReduction = 0;
  private readonly floor = Math.pow(10, REDUCTION_FLOOR_DBFS / 20);

  constructor(
    private readonly channels: number,
    sampleRate: number,
  ) {
    this.frameFloats = channels * 2;
    this.blockFrames = Math.max(1, Math.round((sampleRate * REDUCTION_BLOCK_MS) / 1000));
  }

  /** Bytes f32le crudos, en el tamaño que vengan. */
  push(chunk: Buffer): void {
    const data = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : chunk;
    const frameBytes = this.frameFloats * 4;
    const whole = data.length - (data.length % frameBytes);
    // Copia alineada a 4 bytes (un trozo de tubería puede no estarlo).
    const f = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + whole));
    const ch = this.channels;
    for (let i = 0; i < f.length; i += this.frameFloats) {
      for (let c = 0; c < ch; c++) {
        const a = Math.abs(f[i + c]);
        const b = Math.abs(f[i + c + ch]);
        if (a > this.pre) this.pre = a;
        if (b > this.post) this.post = b;
      }
      if (++this.framesInBlock === this.blockFrames) this.closeBlock();
    }
    this.carry = Buffer.from(data.subarray(whole));
  }

  private closeBlock(): void {
    if (this.pre > this.floor) {
      this.blocks++;
      const reduction = 20 * Math.log10(this.pre / Math.max(this.post, 1e-9));
      if (reduction > REDUCTION_REPORT_DB) this.limited++;
      if (reduction > this.maxReduction) this.maxReduction = reduction;
    }
    this.pre = 0;
    this.post = 0;
    this.framesInBlock = 0;
  }

  result(): LimiterReport {
    if (this.framesInBlock > 0) this.closeBlock();
    return {
      blocks: this.blocks,
      limitedBlocks: this.limited,
      limitedPercent: this.blocks > 0 ? round2((this.limited / this.blocks) * 100) : 0,
      maxReductionDb: round2(this.maxReduction),
    };
  }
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
export function describeLoudness(
  m: LoudnessMeasure,
  plan: LoudnessPlan,
  limiter: LimiterReport | null,
): string {
  const lim = !plan.limiter
    ? "limiter=off"
    : limiter
      ? `limiter=on max_reduction=${limiter.maxReductionDb.toFixed(2)} dB` +
        ` blocks_over_${REDUCTION_REPORT_DB}dB=${limiter.limitedPercent.toFixed(2)}%` +
        ` (${limiter.limitedBlocks}/${limiter.blocks})`
      : "limiter=on max_reduction=n/a";
  return [
    `measured_lufs=${fmt(m.integratedLufs, "LUFS")}`,
    `measured_tp=${fmt(m.truePeakDbtp, "dBTP")}`,
    `measured_sample_peak=${fmt(m.samplePeakDbfs, "dBFS")}`,
    `gain=${fmt(plan.gainDb, "dB")}`,
    `wanted_gain=${fmt(plan.wantedGainDb, "dB")}`,
    `reason=${plan.reason}`,
    `tp_after_gain=${fmt(plan.expectedTruePeakDbtp, "dBTP")}`,
    lim,
  ].join(" ");
}
