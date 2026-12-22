import { Logger, NotFoundException } from "@nestjs/common";
import { FindOperator } from "typeorm";
import { DETACH_MIN_AGE_MS, ProjectsService } from "./projects.service";
import { ProjectAccessService } from "./project-access";
import { UsersClientService } from "../users-client/users-client.service";

/**
 * Dec 22 2026 (project f86f1b8f): a take imported at 01:29:15 was detached by
 * a stale timeline save 3 s later and the next save put its clip back on a
 * segment with projectId null, so getProjectById never returned it and the
 * clip played silent. These run the real ProjectsService and access rules on
 * an in memory store.
 */

Logger.overrideLogger(false);

type Row = Record<string, unknown>;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v instanceof FindOperator) {
      if (v.type === "in") return (v.value as unknown[]).includes(row[k]);
      throw new Error(`operator ${v.type} not faked`);
    }
    return row[k] === v;
  });
}

class FakeRepo {
  rows: Row[] = [];
  private seq = 0;
  constructor(private readonly prefix: string) {}
  create(data: Row): Row {
    return { ...data };
  }
  async findOne(opts: { where: Row }): Promise<Row | null> {
    const r = this.rows.find((row) => matches(row, opts.where));
    return r ? { ...r } : null;
  }
  async find(opts: { where?: Row } = {}): Promise<Row[]> {
    return this.rows
      .filter((row) => !opts.where || matches(row, opts.where))
      .map((r) => ({ ...r }));
  }
  async count(opts: { where: Row }): Promise<number> {
    return (await this.find(opts)).length;
  }
  async save(data: Row | Row[]): Promise<Row | Row[]> {
    const one = (d: Row): Row => {
      if (!d.id) d.id = `${this.prefix}-${++this.seq}`;
      const i = this.rows.findIndex((r) => r.id === d.id);
      if (i >= 0) this.rows[i] = { ...this.rows[i], ...d };
      else this.rows.push({ ...d });
      return d;
    };
    return Array.isArray(data) ? data.map(one) : one(data);
  }
  async update(where: Row, patch: Row): Promise<void> {
    for (const r of this.rows) if (matches(r, where)) Object.assign(r, patch);
  }
  async delete(where: Row): Promise<void> {
    this.rows = this.rows.filter((r) => !matches(r, where));
  }
  /** Only the detach chain: update().set(patch).whereInIds(ids).execute(). */
  createQueryBuilder() {
    let patch: Row = {};
    let ids: unknown[] = [];
    const qb = {
      update: () => qb,
      set: (p: Row) => ((patch = p), qb),
      whereInIds: (i: unknown[]) => ((ids = i), qb),
      execute: async () => {
        for (const r of this.rows) if (ids.includes(r.id)) Object.assign(r, patch);
      },
    };
    return qb;
  }
}

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const P_MINE = ID(1);
const P_OTHER_MINE = ID(2);
const P_STRANGER = ID(3);
const SEG_OLD = ID(21);
const SEG_TAKE = ID(22);

const minutesAgo = (m: number) => new Date(Date.now() - m * 60 * 1000);
const importKey = (projectId: string, id: string) =>
  `imports/2026-12-22/${projectId}/${id}.m4a`;

function setup() {
  const projects = new FakeRepo("p");
  const clips = new FakeRepo("c");
  const segments = new FakeRepo("s");
  const calls = new FakeRepo("call");
  projects.rows.push(
    { id: P_MINE, userId: "10", name: "mine", lanes: {}, settings: {} },
    { id: P_OTHER_MINE, userId: "10", name: "also mine", lanes: {}, settings: {} },
    { id: P_STRANGER, userId: "20", name: "theirs", lanes: {}, settings: {} },
  );
  const usersClient = {
    getLinkedAccountIds: jest.fn(async (uid: string) => [Number(uid)]),
  } as unknown as UsersClientService;
  const access = new ProjectAccessService(
    projects as never,
    segments as never,
    calls as never,
    usersClient,
  );
  const storage = { getPresignedUrl: jest.fn(async () => "https://signed") };
  const svc = new ProjectsService(
    projects as never,
    clips as never,
    segments as never,
    storage as never,
    {} as never,
    { capture: jest.fn() } as never,
    access,
  );
  return { svc, clips, segments };
}

const seg = (id: string, projectId: string | null, keyProject: string, createdAt: Date): Row => ({
  id,
  callId: null,
  projectId,
  durationMs: 1000,
  storageBucket: "atto-audio-segments",
  storageKey: importKey(keyProject, id),
  createdAt,
});

const clip = (segmentId: string, extra: Record<string, unknown> = {}) => ({
  segmentId,
  startInSegment: 0,
  endInSegment: 1000,
  positionInTimeline: 0,
  order: 0,
  ...extra,
});

const projectIdOf = (segments: FakeRepo, id: string) =>
  segments.rows.find((s) => s.id === id)!.projectId;

describe("timeline save never leaves a fresh take detached", () => {
  it("keeps the 10 minute window as the documented constant", () => {
    expect(DETACH_MIN_AGE_MS).toBe(10 * 60 * 1000);
  });

  it("a stale save without a take seconds old does not detach it", async () => {
    const { svc, segments } = setup();
    segments.rows.push(
      seg(SEG_OLD, P_MINE, P_MINE, minutesAgo(60)),
      seg(SEG_TAKE, P_MINE, P_MINE, new Date(Date.now() - 3000)),
    );
    await svc.saveTimelineClips(P_MINE, "10", [clip(SEG_OLD)]);
    expect(projectIdOf(segments, SEG_TAKE)).toBe(P_MINE);
  });

  it("an old segment no clip uses is still detached", async () => {
    const { svc, segments } = setup();
    segments.rows.push(
      seg(SEG_OLD, P_MINE, P_MINE, minutesAgo(11)),
      seg(SEG_TAKE, P_MINE, P_MINE, minutesAgo(1)),
    );
    await svc.saveTimelineClips(P_MINE, "10", [clip(SEG_TAKE)]);
    expect(projectIdOf(segments, SEG_OLD)).toBeNull();
    expect(projectIdOf(segments, SEG_TAKE)).toBe(P_MINE);
  });

  it("a save whose clip points at a detached take of this project reattaches it", async () => {
    const { svc, segments } = setup();
    // What f86f1b8f looked like after the two saves.
    segments.rows.push(
      seg(SEG_OLD, P_MINE, P_MINE, minutesAgo(60)),
      seg(SEG_TAKE, null, P_MINE, minutesAgo(30)),
    );
    await svc.saveTimelineClips(P_MINE, "10", [clip(SEG_OLD), clip(SEG_TAKE, { order: 1 })]);
    expect(projectIdOf(segments, SEG_TAKE)).toBe(P_MINE);
  });

  it("a dry source detached earlier comes back through sourceSegmentId too", async () => {
    const { svc, segments } = setup();
    segments.rows.push(
      seg(SEG_OLD, P_MINE, P_MINE, minutesAgo(60)),
      seg(SEG_TAKE, null, P_MINE, minutesAgo(30)),
    );
    await svc.saveTimelineClips(P_MINE, "10", [clip(SEG_OLD, { sourceSegmentId: SEG_TAKE })]);
    expect(projectIdOf(segments, SEG_TAKE)).toBe(P_MINE);
  });

  it("does not reattach a take uploaded under another project, even of the same owner", async () => {
    const { svc, segments } = setup();
    segments.rows.push(seg(SEG_TAKE, null, P_OTHER_MINE, minutesAgo(30)));
    await svc.saveTimelineClips(P_MINE, "10", [clip(SEG_TAKE)]);
    expect(projectIdOf(segments, SEG_TAKE)).toBeNull();
  });

  it("does not move a segment that sits in another project", async () => {
    const { svc, segments } = setup();
    segments.rows.push(seg(SEG_TAKE, P_OTHER_MINE, P_MINE, minutesAgo(30)));
    await svc.saveTimelineClips(P_MINE, "10", [clip(SEG_TAKE)]);
    expect(projectIdOf(segments, SEG_TAKE)).toBe(P_OTHER_MINE);
  });

  it("a stranger's take is still refused with 404 and stays detached", async () => {
    const { svc, segments, clips } = setup();
    segments.rows.push(seg(SEG_TAKE, null, P_STRANGER, minutesAgo(30)));
    await expect(svc.saveTimelineClips(P_MINE, "10", [clip(SEG_TAKE)])).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(projectIdOf(segments, SEG_TAKE)).toBeNull();
    expect(clips.rows).toHaveLength(0);
  });
});

describe("opening a damaged project", () => {
  it("returns the detached take its clip points at and reattaches it", async () => {
    const { svc, segments, clips } = setup();
    segments.rows.push(
      seg(SEG_OLD, P_MINE, P_MINE, minutesAgo(60)),
      seg(SEG_TAKE, null, P_MINE, minutesAgo(30)),
    );
    clips.rows.push(
      { id: "c1", projectId: P_MINE, segmentId: SEG_OLD, order: 0 },
      { id: "c2", projectId: P_MINE, segmentId: SEG_TAKE, order: 1 },
    );
    const res = await svc.getProjectById(P_MINE, "10");
    expect(res.segments.map((s) => s.id)).toEqual([SEG_OLD, SEG_TAKE]);
    expect(res.segments[1]).toMatchObject({ projectId: P_MINE, downloadUrl: "https://signed" });
    expect(projectIdOf(segments, SEG_TAKE)).toBe(P_MINE);

    // Idempotent: a second open returns it once and changes nothing.
    const again = await svc.getProjectById(P_MINE, "10");
    expect(again.segments.map((s) => s.id)).toEqual([SEG_OLD, SEG_TAKE]);
  });

  it("does not hand out a detached take uploaded under another project", async () => {
    const { svc, segments, clips } = setup();
    segments.rows.push(seg(SEG_TAKE, null, P_STRANGER, minutesAgo(30)));
    clips.rows.push({ id: "c1", projectId: P_MINE, segmentId: SEG_TAKE, order: 0 });
    const res = await svc.getProjectById(P_MINE, "10");
    expect(res.segments).toHaveLength(0);
    expect(projectIdOf(segments, SEG_TAKE)).toBeNull();
  });
});
