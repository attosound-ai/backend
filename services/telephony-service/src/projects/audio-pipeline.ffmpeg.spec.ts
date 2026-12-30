/**
 * The audio pipeline with the real ffmpeg: what every kind of upload is
 * stored as, how long it lasts, and that an export mixing an old 8 kHz call
 * segment with a new 48 kHz stereo take keeps speed and pitch. Skipped when
 * ffmpeg is not on the machine (the service image has it).
 */
import { spawnSync } from "child_process";
import { mkdtempSync, promises as fs } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AudioProcessorService } from "./audio-processor.service";
import { encodePlan } from "./project-settings";

const hasFfmpeg =
  spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"]).status === 0 &&
  spawnSync("ffprobe", ["-version"]).status === 0;
const maybe = hasFfmpeg ? describe : describe.skip;

const dir = mkdtempSync(join(tmpdir(), "atto-audio-spec-"));

function ff(args: string[]): void {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args]);
  if (r.status !== 0) throw new Error(r.stderr.toString());
}

function probe(path: string): { rate: number; channels: number; codec: string; ms: number } {
  const r = spawnSync("ffprobe", [
    "-v", "error", "-select_streams", "a:0",
    "-show_entries", "stream=sample_rate,channels,codec_name:format=duration",
    "-of", "json", path,
  ]);
  const j = JSON.parse(r.stdout.toString());
  return {
    rate: Number(j.streams[0].sample_rate),
    channels: Number(j.streams[0].channels),
    codec: String(j.streams[0].codec_name),
    ms: Math.round(Number(j.format.duration) * 1000),
  };
}

/** Frequency of the loudest tone in a stretch, from zero crossings. */
function toneHz(path: string, fromSec: number, lenSec: number, channel = 0): number {
  const r = spawnSync("ffmpeg", [
    "-v", "error", "-ss", String(fromSec), "-t", String(lenSec), "-i", path,
    "-af", `pan=mono|c0=c${channel}`, "-ar", "48000", "-f", "s16le", "-",
  ], { maxBuffer: 64 * 1024 * 1024 });
  const buf = r.stdout as Buffer;
  let crossings = 0;
  let prev = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const v = buf.readInt16LE(i);
    if ((prev < 0 && v >= 0) || (prev >= 0 && v < 0)) crossings++;
    prev = v;
  }
  return crossings / 2 / lenSec;
}

const tone = (hz: number, rate: number, sec: number) =>
  `sine=frequency=${hz}:sample_rate=${rate}:duration=${sec}`;

function makeService(segments: Record<string, unknown>) {
  const uploads: { key: string; data: Buffer; type: string }[] = [];
  const svc = new AudioProcessorService(
    { findOne: async ({ where }: { where: { id: string } }) => segments[where.id] ?? null } as never,
    {
      upload: async (key: string, data: Buffer, type: string) => {
        uploads.push({ key, data, type });
        return { bucket: "b", key, size: data.length };
      },
      getPresignedUrl: async (_b: string, key: string) => `https://s3.test/${key}`,
    } as never,
    { get: (_k: string, def: unknown) => def } as never,
    { get: async () => null, set: async () => undefined, jitterTtl: (n: number) => n } as never,
  );
  // The bucket is the local disk: the key is the path.
  (svc as unknown as { descargarA: unknown }).descargarA = async (_b: string, key: string, path: string) =>
    fs.copyFile(key, path);
  return { svc, uploads };
}

maybe("audio pipeline with ffmpeg", () => {
  jest.setTimeout(60_000);

  const wav8k = join(dir, "call-8k.wav");
  const wav16k = join(dir, "wide-16k.wav");
  const wav44 = join(dir, "song-44k-stereo.wav");
  const wav96 = join(dir, "master-96k.wav");
  const m4a48 = join(dir, "take-48k-stereo.m4a");
  const mp3 = join(dir, "beat-22k.mp3");
  const movie = join(dir, "clip.mp4");

  beforeAll(() => {
    ff(["-f", "lavfi", "-i", tone(440, 8000, 2), "-ac", "1", "-c:a", "pcm_s16le", wav8k]);
    ff(["-f", "lavfi", "-i", tone(440, 16000, 2), "-ac", "1", "-c:a", "pcm_s16le", wav16k]);
    ff([
      "-f", "lavfi", "-i", tone(440, 44100, 3), "-f", "lavfi", "-i", tone(1000, 44100, 3),
      "-filter_complex", "[0][1]amerge=inputs=2", "-c:a", "pcm_s16le", wav44,
    ]);
    ff(["-f", "lavfi", "-i", tone(440, 96000, 2), "-ac", "2", "-c:a", "pcm_s24le", wav96]);
    // Left 1000 Hz, right silent: proves the channels survive.
    ff([
      "-f", "lavfi", "-i", tone(1000, 48000, 2), "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=2",
      "-filter_complex", "[0][1]amerge=inputs=2", "-t", "2", "-c:a", "aac", "-b:a", "256k", m4a48,
    ]);
    ff(["-f", "lavfi", "-i", tone(440, 22050, 2), "-ac", "1", "-c:a", "libmp3lame", "-q:a", "4", mp3]);
    ff([
      "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=2", "-f", "lavfi", "-i", tone(440, 48000, 2),
      "-c:v", "mpeg4", "-c:a", "aac", "-shortest", movie,
    ]);
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const cases: [string, () => string, { rate: number; channels: number; codec: string; action: string; ms: number }][] = [
    ["an old app's 8 kHz mono WAV is kept untouched", () => wav8k, { rate: 8000, channels: 1, codec: "pcm_s16le", action: "keep", ms: 2000 }],
    ["16 kHz wideband call audio stays PCM at 16 kHz", () => wav16k, { rate: 16000, channels: 1, codec: "pcm_s16le", action: "keep", ms: 2000 }],
    ["a 44.1 kHz stereo WAV becomes 44.1 kHz stereo AAC", () => wav44, { rate: 44100, channels: 2, codec: "aac", action: "encode", ms: 3000 }],
    ["a 96 kHz 24 bit WAV comes down to 48 kHz", () => wav96, { rate: 48000, channels: 2, codec: "aac", action: "encode", ms: 2000 }],
    ["the new app's 48 kHz stereo AAC is copied, not encoded again", () => m4a48, { rate: 48000, channels: 2, codec: "aac", action: "remux", ms: 2000 }],
    ["a 22 kHz MP3 keeps its rate (never raised)", () => mp3, { rate: 22050, channels: 1, codec: "aac", action: "encode", ms: 2000 }],
    ["a movie keeps only its sound", () => movie, { rate: 48000, channels: 1, codec: "aac", action: "remux", ms: 2000 }],
  ];

  it.each(cases)("%s", async (_name, path, want) => {
    const { svc } = makeService({});
    const input = path();
    const p = await svc.probeAudio(input);
    const out = await svc.prepareForStorage(input, p);
    expect(out.plan.action).toBe(want.action);
    const real = probe(out.path);
    expect(real.rate).toBe(want.rate);
    expect(real.channels).toBe(want.channels);
    expect(real.codec).toBe(want.codec);
    expect(Math.abs(real.ms - want.ms)).toBeLessThanOrEqual(30);
    expect(Math.abs(out.stored.durationMs - want.ms)).toBeLessThanOrEqual(30);
    if (want.codec === "aac") {
      const streams = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", out.path]);
      expect(streams.stdout.toString().trim()).toBe("audio");
    }
  });

  async function stored(source: string): Promise<string> {
    const { svc } = makeService({});
    const out = await svc.prepareForStorage(source, await svc.probeAudio(source));
    return out.path;
  }

  it("mixes an old 8 kHz segment with a new 44.1 kHz stereo take without changing speed or pitch", async () => {
    const take = await stored(wav44); // 440 left, 1000 right, 3 s
    const segments = {
      old: { id: "old", storageBucket: "b", storageKey: wav8k, format: "wav", durationMs: 2000 },
      take: { id: "take", storageBucket: "b", storageKey: take, format: "m4a", durationMs: 3000 },
    };
    const { svc, uploads } = makeService(segments);
    const res = await svc.exportProject(
      [
        { segmentId: "old", startInSegment: 0, endInSegment: 2000, order: 0, laneIndex: 0, positionInTimeline: 0 },
        { segmentId: "take", startInSegment: 500, endInSegment: 2500, order: 0, laneIndex: 1, positionInTimeline: 3000 },
      ],
      "p1",
    );
    // The best clip is the 44.1 kHz take: the mix goes out at 44.1 kHz
    // stereo (never raised to 48), the old call clip is lifted to it.
    expect(res).toMatchObject({ sampleRate: 44100, channels: 2, format: "m4a" });
    const file = join(dir, "mix.m4a");
    await fs.writeFile(file, uploads[0].data);
    const real = probe(file);
    expect(real).toMatchObject({ rate: 44100, channels: 2, codec: "aac" });
    expect(Math.abs(real.ms - 5000)).toBeLessThanOrEqual(40);
    // The old call clip: 440 Hz, the same on both sides.
    expect(toneHz(file, 0.3, 1.2, 0)).toBeGreaterThan(430);
    expect(toneHz(file, 0.3, 1.2, 0)).toBeLessThan(450);
    expect(toneHz(file, 0.3, 1.2, 1)).toBeGreaterThan(430);
    expect(toneHz(file, 0.3, 1.2, 1)).toBeLessThan(450);
    // The new take, trimmed by half a second: left 440, right 1000.
    expect(toneHz(file, 3.3, 1.2, 0)).toBeGreaterThan(430);
    expect(toneHz(file, 3.3, 1.2, 0)).toBeLessThan(450);
    expect(toneHz(file, 3.3, 1.2, 1)).toBeGreaterThan(985);
    expect(toneHz(file, 3.3, 1.2, 1)).toBeLessThan(1015);
  });

  it("a project of old 8 kHz segments still exports an 8 kHz mono WAV", async () => {
    const { svc, uploads } = makeService({
      old: { id: "old", storageBucket: "b", storageKey: wav8k, format: "wav", durationMs: 2000 },
    });
    const res = await svc.exportProject(
      [{ segmentId: "old", startInSegment: 0, endInSegment: 2000, order: 0, laneIndex: 0, positionInTimeline: 0 }],
      "p2",
    );
    expect(res).toMatchObject({ sampleRate: 8000, channels: 1, format: "wav" });
    const file = join(dir, "old.wav");
    await fs.writeFile(file, uploads[0].data);
    expect(probe(file)).toMatchObject({ rate: 8000, channels: 1, codec: "pcm_s16le" });
  });

  it("a WAV picked on purpose stays WAV at full quality", async () => {
    const take = await stored(m4a48);
    const { svc, uploads } = makeService({
      take: { id: "take", storageBucket: "b", storageKey: take, format: "m4a", durationMs: 2000 },
    });
    const res = await svc.exportProject(
      [{ segmentId: "take", startInSegment: 0, endInSegment: 2000, order: 0, laneIndex: 0, positionInTimeline: 0 }],
      "p3",
      undefined,
      { format: "wav" },
    );
    expect(res).toMatchObject({ sampleRate: 48000, channels: 2, format: "wav" });
    const file = join(dir, "full.wav");
    await fs.writeFile(file, uploads[0].data);
    const real = probe(file);
    expect(real).toMatchObject({ rate: 48000, channels: 2 });
    expect(Math.abs(real.ms - 2000)).toBeLessThanOrEqual(30);
  });

  it("draws the waveform of an m4a segment, whole and by window", async () => {
    const take = await stored(wav44);
    const { svc } = makeService({
      s: { id: "s", storageBucket: "b", storageKey: take, format: "m4a", durationMs: 3000 },
    });
    const whole = await svc.generateWaveformData("s", 300);
    expect(whole).toHaveLength(300);
    expect(Math.max(...whole)).toBeGreaterThan(0.1);
    expect(Math.max(...whole)).toBeLessThanOrEqual(1);
    const window = await svc.generateWaveformData("s", 2048, 0.5, 0.6);
    expect(window.length).toBeGreaterThan(1000);
    expect(Math.max(...window)).toBeGreaterThan(0.1);
  });

  /** Muestras float de un tramo, mono, a 48 kHz. */
  function samples(path: string, fromSec: number, lenSec: number): Float32Array {
    const r = spawnSync("ffmpeg", [
      "-v", "error", "-ss", String(fromSec), "-t", String(lenSec), "-i", path,
      "-ac", "1", "-ar", "48000", "-f", "f32le", "-",
    ], { maxBuffer: 64 * 1024 * 1024 });
    const b = r.stdout as Buffer;
    return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.length / 4));
  }
  const rmsDb = (x: Float32Array) => {
    let sum = 0;
    for (const v of x) sum += v * v;
    return 10 * Math.log10(sum / x.length);
  };
  const peak = (x: Float32Array) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

  // Anthony, 22 dic 2026 (proyecto f86f1b8f): con carriles a +9 y +11 dB lo
  // publicado cambiaba de volumen. Los carriles y la suma se escribían en 16
  // bits (recorte duro encima de 0 dBFS) y loudnorm en una pasada nivelaba la
  // mezcla a lo largo del tiempo. Con el código viejo esta prueba falla: la
  // diferencia entre el tramo fuerte y el suave no queda en 12 dB y la onda
  // fuerte sale recortada.
  it("an export whose lanes pass 0 dBFS keeps its dynamics and its waveform", async () => {
    // 3 s fuertes y 3 s 12 dB más suaves, 440 Hz a 48 kHz.
    const src = join(dir, "loud-quiet-48k.wav");
    ff([
      "-f", "lavfi", "-i", "aevalsrc=0.5*sin(2*PI*440*t)*if(lt(t\\,3)\\,1\\,0.25):s=48000:d=6",
      "-c:a", "pcm_s16le", src,
    ]);
    const take = await stored(src);
    const { svc, uploads } = makeService({
      take: { id: "take", storageBucket: "b", storageKey: take, format: "m4a", durationMs: 6000 },
    });
    const logs: string[] = [];
    (svc as unknown as { logger: { log: (m: string) => void; warn: (m: string) => void } }).logger = {
      log: (m: string) => logs.push(m),
      warn: (m: string) => logs.push(`WARN ${m}`),
    };
    // Carril 0 con +9,5 dB (pico 1,5) y carril 1 sin ganancia (pico 0,5): en
    // la suma el pico es 2,0, 6 dB por encima de 0 dBFS.
    const res = await svc.exportProject(
      [
        { segmentId: "take", startInSegment: 0, endInSegment: 6000, order: 0, laneIndex: 0, positionInTimeline: 0, volume: 3 },
        { segmentId: "take", startInSegment: 0, endInSegment: 6000, order: 0, laneIndex: 1, positionInTimeline: 0, volume: 1 },
      ],
      "p-loud",
      undefined,
      { format: "wav" },
    );
    expect(res).toMatchObject({ sampleRate: 48000, format: "wav" });
    const file = join(dir, "loud.wav");
    await fs.writeFile(file, uploads[0].data);
    expect(probe(file)).toMatchObject({ rate: 48000, codec: "pcm_s16le" });

    const loud = samples(file, 0.5, 2);
    const quiet = samples(file, 3.5, 2);
    // Una sola ganancia: la diferencia entre los dos tramos sigue en 12 dB.
    expect(Math.abs(rmsDb(loud) - rmsDb(quiet) - 12.04)).toBeLessThan(0.3);
    // Una senoide limpia tiene pico / RMS = raíz de 2; recortada, mucho menos.
    const crest = peak(loud) / Math.sqrt(10 ** (rmsDb(loud) / 10));
    expect(crest).toBeGreaterThan(1.38);
    expect(crest).toBeLessThan(1.45);
    // Llega a -16 LUFS con el pico bajo el techo (-1,5 dBFS es 0,841).
    const out = await svc.measureLoudness(file);
    expect(Math.abs(out.integratedLufs! + 16)).toBeLessThanOrEqual(0.3);
    expect(out.truePeakDbtp!).toBeLessThanOrEqual(-1.5);
    // Y el registro dice qué se midió, qué ganancia se aplicó y por qué.
    const line = logs.find((l) => l.startsWith("Export loudness: project=p-loud"));
    expect(line).toBeDefined();
    expect(line).toMatch(/measured_lufs=[+-]?\d+\.\d\d LUFS/);
    // La mezcla medida conserva su pico de 2,0 (+6 dBFS): ni los carriles ni
    // la suma se recortaron antes de la ganancia.
    expect(line).toMatch(/measured_sample_peak=\+(5\.9|6\.[01])\d dBFS/);
    expect(line).toMatch(/gain=-\d+\.\d\d dB/);
    expect(line).toContain("reason=target");
    // Una senoide tiene poca cresta: a -16 LUFS su pico queda lejos del techo.
    expect(line).toContain("limiter=off");
  });

  it("a mix with sharp peaks reaches -16 LUFS: the limiter takes only the peaks and says how much", async () => {
    // Un tono suave (-23 dBFS RMS) con un golpe de 10 ms a -3 dBFS cada
    // segundo: mucha cresta. Llevarlo a -16 LUFS deja los golpes muy por
    // encima del techo; el resto debe quedar con la ganancia fija y nada más.
    const src = join(dir, "spikes-48k.wav");
    ff([
      "-f", "lavfi", "-i",
      "aevalsrc=0.1*sin(2*PI*440*t)+if(lt(mod(t\\,1)\\,0.01)\\,0.7*sin(2*PI*1000*t)\\,0):s=48000:d=6",
      "-c:a", "pcm_s16le", src,
    ]);
    const { svc, uploads } = makeService({
      s: { id: "s", storageBucket: "b", storageKey: src, format: "wav", durationMs: 6000 },
    });
    const logs: string[] = [];
    (svc as unknown as { logger: { log: (m: string) => void; warn: (m: string) => void } }).logger = {
      log: (m: string) => logs.push(m),
      warn: (m: string) => logs.push(`WARN ${m}`),
    };
    await svc.exportProject(
      [{ segmentId: "s", startInSegment: 0, endInSegment: 6000, order: 0, laneIndex: 0, positionInTimeline: 0 }],
      "p-spikes",
      undefined,
      { format: "wav" },
    );
    const file = join(dir, "spikes.wav");
    await fs.writeFile(file, uploads[0].data);
    expect(probe(file)).toMatchObject({ rate: 48000, channels: 1, codec: "pcm_s16le" });

    // Aquí los golpes pesan mucho en la sonoridad integrada, así que al
    // limitarlos la salida queda algo por debajo de -16 (-17,4 medido); en
    // una mezcla real como f86f1b8f queda a -16,3. No se compensa con otra
    // vuelta: eso volvería a limitar más.
    const out = await svc.measureLoudness(file);
    expect(out.integratedLufs!).toBeLessThanOrEqual(-15.7);
    expect(out.integratedLufs!).toBeGreaterThanOrEqual(-18);
    expect(out.truePeakDbtp!).toBeLessThanOrEqual(-1.5);

    const line = logs.find((l) => l.startsWith("Export loudness: project=p-spikes"))!;
    expect(line).toBeDefined();
    const gain = Number(/ gain=([+-][\d.]+) dB/.exec(line)![1]);
    expect(gain).toBeGreaterThan(5);
    expect(line).toMatch(/limiter=on max_reduction=\d+\.\d\d dB blocks_over_0\.5dB=\d+\.\d\d% \(\d+\/\d+\)/);
    const maxReduction = Number(/max_reduction=([\d.]+)/.exec(line)![1]);
    const percent = Number(/blocks_over_0\.5dB=([\d.]+)%/.exec(line)![1]);
    expect(maxReduction).toBeGreaterThan(3);
    // Solo los bloques de los golpes (1 de cada 10, más el release).
    expect(percent).toBeGreaterThan(5);
    expect(percent).toBeLessThan(25);

    // Entre golpes, el tono sale con la ganancia fija exacta: el limitador
    // ya soltó y no movió el nivel (sin bombeo).
    const inRms = rmsDb(samples(src, 1.4, 0.5));
    for (const at of [1.4, 3.4, 5.4]) {
      expect(Math.abs(rmsDb(samples(file, at, 0.5)) - (inRms + gain))).toBeLessThan(0.1);
    }
  });

  it("the master effects run before the level is set, so a boost cannot pass the ceiling", async () => {
    const src = join(dir, "flat-48k.wav");
    ff(["-f", "lavfi", "-i", "aevalsrc=0.25*sin(2*PI*1000*t):s=48000:d=3", "-c:a", "pcm_s16le", src]);
    const take = await stored(src);
    const { svc, uploads } = makeService({
      take: { id: "take", storageBucket: "b", storageKey: take, format: "m4a", durationMs: 3000 },
    });
    await svc.exportProject(
      [{ segmentId: "take", startInSegment: 0, endInSegment: 3000, order: 0, laneIndex: 0, positionInTimeline: 0 }],
      "p-master",
      // +12 dB en la banda de 1 kHz.
      { eqGainsDb: [0, 0, 0, 0, 0, 12, 0, 0, 0, 0] } as never,
      { format: "wav" },
    );
    const file = join(dir, "master.wav");
    await fs.writeFile(file, uploads[0].data);
    // Antes el EQ iba después de normalizar: la salida quedaba unos 12 dB
    // por encima del objetivo.
    const out = await svc.measureLoudness(file);
    expect(Math.abs(out.integratedLufs! + 16)).toBeLessThanOrEqual(0.3);
    expect(out.truePeakDbtp!).toBeLessThanOrEqual(-1.5);
  });

  /** Muestras float de un canal, a la frecuencia del archivo. */
  function channel(path: string, ch: number, fromSec: number, lenSec: number): Float32Array {
    const r = spawnSync("ffmpeg", [
      "-v", "error", "-ss", String(fromSec), "-t", String(lenSec), "-i", path,
      "-af", `pan=mono|c0=c${ch}`, "-f", "f32le", "-",
    ], { maxBuffer: 64 * 1024 * 1024 });
    const b = r.stdout as Buffer;
    return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.length / 4));
  }

  // 30 dic 2026: el pan del carril se guardaba pero la exportación lo
  // ignoraba. Ley de la app: el lado hacia el que se gira a 1, el otro con el
  // coseno; en el centro los dos a 1.
  describe("lane pan", () => {
    const one = (laneIndex: number, volume = 1) => ({
      segmentId: "old", startInSegment: 0, endInSegment: 2000, order: 0, laneIndex, positionInTimeline: 0, volume,
    });

    async function exportWith(
      clips: ReturnType<typeof one>[],
      lanePans: Record<number, number> | undefined,
      options: Record<string, unknown> = { format: "wav" },
      extra: Record<string, unknown> = {},
    ) {
      const { svc, uploads } = makeService({
        old: { id: "old", storageBucket: "b", storageKey: wav8k, format: "wav", durationMs: 2000 },
        ...extra,
      });
      const res = await svc.exportProject(clips, "p-pan", undefined, options as never, undefined, lanePans);
      const file = join(dir, `pan-${Math.random().toString(36).slice(2)}.wav`);
      await fs.writeFile(file, uploads[0].data);
      return { res, file };
    }

    it("a mono project with no pan stays exactly mono, as before", async () => {
      const { res, file } = await exportWith([one(0)], { 0: 0.004 });
      expect(res).toMatchObject({ sampleRate: 8000, channels: 1 });
      expect(probe(file)).toMatchObject({ rate: 8000, channels: 1, codec: "pcm_s16le" });
    });

    it("pan 1 leaves the left side silent and carries the whole mono loudness on the right", async () => {
      const center = await exportWith([one(0)], undefined);
      const right = await exportWith([one(0)], { 0: 1 });
      expect(right.res).toMatchObject({ sampleRate: 8000, channels: 2 });
      expect(probe(right.file)).toMatchObject({ rate: 8000, channels: 2 });
      expect(peak(channel(right.file, 0, 0.2, 1.5))).toBeLessThan(1e-4);
      // Normalized to -13 (stereo only for the pan): one speaker 3 dB up
      // carries what the mono played on two speakers.
      const mono = rmsDb(channel(center.file, 0, 0.2, 1.5));
      expect(Math.abs(rmsDb(channel(right.file, 1, 0.2, 1.5)) - mono - 3)).toBeLessThan(0.1);
    });

    it("a mono project that goes stereo only for the pan sounds as loud as today's mono on two speakers", async () => {
      // (a) today: mono at -16, played on two speakers (duplicated).
      const mono = await exportWith([one(0)], undefined);
      const dup = join(dir, "pan-dup.wav");
      ff(["-i", mono.file, "-af", "pan=stereo|c0=c0|c1=c0", "-c:a", "pcm_s16le", dup]);
      const a = (await makeService({}).svc.measureLoudness(dup)).integratedLufs!;
      // (b) the same project with the lane nudged to 0.1.
      const nudged = await exportWith([one(0)], { 0: 0.1 });
      expect(nudged.res.channels).toBe(2);
      const b = (await makeService({}).svc.measureLoudness(nudged.file)).integratedLufs!;
      expect(Math.abs(a - b)).toBeLessThanOrEqual(0.5);
      // Without the -13 target (b) would sit about 3 LU below (a).
      expect(Math.abs(b + 13)).toBeLessThanOrEqual(0.3);
      // And the mono export itself is still at -16.
      expect(Math.abs((await makeService({}).svc.measureLoudness(mono.file)).integratedLufs! + 16)).toBeLessThanOrEqual(0.3);
    });

    it("a stereo project keeps the -16 target when a lane is panned", async () => {
      const take = await stored(m4a48);
      const { svc, uploads } = makeService({
        take: { id: "take", storageBucket: "b", storageKey: take, format: "m4a", durationMs: 2000 },
      });
      await svc.exportProject(
        [{ segmentId: "take", startInSegment: 0, endInSegment: 2000, order: 0, laneIndex: 0, positionInTimeline: 0 }],
        "p-pan-st", undefined, { format: "wav" } as never, undefined, { 0: 0.3 },
      );
      const file = join(dir, "pan-st.wav");
      await fs.writeFile(file, uploads[0].data);
      expect(Math.abs((await svc.measureLoudness(file)).integratedLufs! + 16)).toBeLessThanOrEqual(0.3);
    });

    it("pan -0.5 keeps the left side and takes the right to cos(pi/4)", async () => {
      const { file } = await exportWith([one(0)], { 0: -0.5 });
      const l = rmsDb(channel(file, 0, 0.2, 1.5));
      const r = rmsDb(channel(file, 1, 0.2, 1.5));
      expect(Math.abs(r - l - 20 * Math.log10(Math.SQRT1_2))).toBeLessThan(0.05);
    });

    it("two lanes panned apart land on their own sides, the rest of the mix in stereo", async () => {
      const hi = join(dir, "call-8k-1000.wav");
      ff(["-f", "lavfi", "-i", tone(1000, 8000, 2), "-ac", "1", "-c:a", "pcm_s16le", hi]);
      const { file } = await exportWith(
        [one(0), { ...one(1), segmentId: "hi" }, { ...one(2), volume: 0.5 }],
        { 0: -1, 1: 1 },
        { format: "wav" },
        { hi: { id: "hi", storageBucket: "b", storageKey: hi, format: "wav", durationMs: 2000 } },
      );
      // Lane 2 (no pan) is 440 Hz in the middle; lane 0 adds 440 on the left
      // only and lane 1 brings 1000 Hz on the right only.
      expect(toneHz(file, 0.3, 1.2, 0)).toBeGreaterThan(430);
      expect(toneHz(file, 0.3, 1.2, 0)).toBeLessThan(450);
      const left = rmsDb(channel(file, 0, 0.2, 1.5));
      const right = rmsDb(channel(file, 1, 0.2, 1.5));
      // Left: 440 at 1 + 0.5 = 1.5. Right: 440 at 0.5 plus 1000 at 1, power
      // 0.25 + 1 = 1.25 against 2.25: 2.55 dB below.
      expect(Math.abs(left - right - 10 * Math.log10(2.25 / 1.25))).toBeLessThan(0.1);
    });

    it("a panned lane that is muted does not turn a mono project stereo", async () => {
      const { res } = await exportWith([one(0), one(1, 0)], { 1: 1 });
      expect(res.channels).toBe(1);
    });

    it("an exporter asking for one channel gets today's mono, the pan does not apply", async () => {
      const plain = await exportWith([one(0)], undefined, { format: "wav", channels: 1 });
      const { res, file } = await exportWith([one(0)], { 0: 1 }, { format: "wav", channels: 1 });
      expect(res.channels).toBe(1);
      expect(probe(file).channels).toBe(1);
      expect(Math.abs(rmsDb(channel(file, 0, 0.2, 1.5)) - rmsDb(channel(plain.file, 0, 0.2, 1.5)))).toBeLessThan(0.05);
    });
  });

  // Derrick Fogle, 12 dic: toda exportación con título o autor de dos
  // palabras devolvía 500 porque fluent-ffmpeg partía "title=The Mirror".
  it.each([
    ["mp3", "The Mirror", "Derrick Fogle"],
    ["aac", "Una", "Tres palabras aquí"],
    ["flac", "Love & respect x1000", "derrickfogle75"],
    ["wav", "The Mirror ", "Derrick Fogle"],
  ])("exports %s with the title %j and the author %j kept whole", async (format, title, author) => {
    const { svc } = makeService({});
    const options = { format, title, author } as never;
    const encode = (svc as unknown as {
      encodeExport: (i: string, p: unknown, o: unknown) => Promise<{ tmpPath: string }>;
    }).encodeExport.bind(svc);
    const { tmpPath } = await encode(wav44, encodePlan(options), options);
    const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format_tags", "-of", "json", tmpPath]);
    const tags = Object.fromEntries(
      Object.entries(JSON.parse(r.stdout.toString()).format.tags ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    expect(tags.title).toBe(title);
    expect(tags.artist).toBe(author);
    expect(probe(tmpPath).ms).toBeGreaterThan(2900);
    await fs.rm(tmpPath, { force: true });
  });
});
