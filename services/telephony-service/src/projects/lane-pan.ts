/**
 * El pan de cada carril en la exportación (lane.pan en projects.lanes, de -1
 * izquierda a 1 derecha). Hasta el 30 dic 2026 el editor lo guardaba pero la
 * mezcla publicada lo ignoraba: todo salía al centro.
 *
 * La ley es la misma que usa la app, para que lo publicado suene como el
 * editor: el lado hacia el que se gira queda a 1 y el otro baja con el
 * coseno. En el centro los dos lados quedan a 1, así un proyecto sin pan
 * suena idéntico a antes (no es una ley de potencia constante a propósito).
 */

import { LOUDNESS_TARGET_LUFS } from "./loudness";

/** Por debajo de esto el carril cuenta como centrado. */
export const PAN_DEAD_ZONE = 0.005;

/** Pan válido en [-1, 1]; lo no numérico es 0 y lo de la zona muerta también. */
export function normalizePan(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  const p = Math.max(-1, Math.min(1, value));
  return Math.abs(p) < PAN_DEAD_ZONE ? 0 : p;
}

/** Ganancia de cada lado para un pan: L = p <= 0 ? 1 : cos(p·π/2), R al revés. */
export function panGains(value: unknown): { left: number; right: number } {
  const p = normalizePan(value);
  return {
    left: p <= 0 ? 1 : Math.cos((p * Math.PI) / 2),
    right: p >= 0 ? 1 : Math.cos((-p * Math.PI) / 2),
  };
}

/**
 * Filtro de ffmpeg que aplica el pan a un carril ya estéreo, o null si el
 * carril está centrado (no hace falta tocarlo). Espera la entrada en estéreo:
 * el mono se sube antes con `pan=stereo|c0=c0|c1=c0` (mixInputFilters), no
 * con `aformat=channel_layouts=stereo`, que lo baja 3 dB por lado.
 */
export function lanePanFilter(value: unknown): string | null {
  if (normalizePan(value) === 0) return null;
  const { left, right } = panGains(value);
  return `pan=stereo|c0=${left.toFixed(6)}*c0|c1=${right.toFixed(6)}*c1`;
}

/**
 * Los pans por índice de carril a partir de projects.lanes (claves de texto).
 * Solo quedan los carriles con pan fuera del centro.
 */
export function lanePansFrom(
  lanes: Record<string, { pan?: unknown } | null | undefined> | null | undefined,
): Record<number, number> {
  const out: Record<number, number> = {};
  for (const [key, lane] of Object.entries(lanes ?? {})) {
    const idx = Number(key);
    if (!Number.isInteger(idx)) continue;
    const p = normalizePan(lane?.pan);
    if (p !== 0) out[idx] = p;
  }
  return out;
}

/**
 * Si la mezcla tiene que salir en estéreo por el pan: basta un carril que
 * suene (algún clip con volumen) y no esté al centro. Sin eso el formato de
 * la mezcla no cambia y un proyecto mono sigue saliendo mono.
 */
export function mixNeedsStereoForPan(
  lanes: { laneIndex: number; audible: boolean }[],
  lanePans: Record<number, number> | undefined,
): boolean {
  if (!lanePans) return false;
  return lanes.some((l) => l.audible && normalizePan(lanePans[l.laneIndex]) !== 0);
}

/**
 * Objetivo de sonoridad cuando la mezcla salió estéreo solo por el pan.
 *
 * ebur128 mide un archivo mono como un solo canal, pero el teléfono lo
 * reproduce por los dos altavoces. El mismo audio duplicado en estéreo mide
 * 3 LU más; normalizado a -16 saldría unos 3 dB más bajo de lo que se oye
 * hoy en mono solo porque alguien movió un pan. A -13 la sonoridad en dos
 * altavoces queda igual que la del mono de hoy (mismo techo y limitador).
 */
export const PAN_UPMIX_TARGET_LUFS = LOUDNESS_TARGET_LUFS + 3;

/**
 * El objetivo de sonoridad de una exportación. Solo cambia cuando la salida
 * es estéreo únicamente por el pan: todas las pistas con sonido eran mono
 * antes de subirlas. Mono sigue a -16 y un estéreo de origen, igual.
 */
export function exportLoudnessTarget(mix: {
  /** Canales de la mezcla según sus clips, antes del pan. */
  sourceChannels: 1 | 2;
  /** Si el pan obligó a armar la mezcla en estéreo. */
  pannedToStereo: boolean;
}): number {
  return mix.pannedToStereo && mix.sourceChannels === 1
    ? PAN_UPMIX_TARGET_LUFS
    : LOUDNESS_TARGET_LUFS;
}
