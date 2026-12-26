import type { GameBundle, SeasonBaselines, TeamShotProfile } from "../../shared/schemas.js";
import { type GameIndex, GameIndexSchema, type Manifest, ManifestSchema } from "../../shared/schemas/core.js";

/** Kept out of the entry chunk. The router requests these next to the route chunks that need them. */
export const loadGameSchemas = () => import("../../shared/schemas/game.js");
export const loadSeasonSchemas = () => import("../../shared/schemas/season.js");

export const APP_SCHEMA_VERSION = 1;
export const MAX_SKEW_RETRIES = 3;

const DEFAULT_BACKOFF_MS: readonly number[] = [150, 400, 1000];
const SCHEMA_GUARD_KEY = "clutchcourt:schema-reloaded";
const PRELOAD_GUARD_KEY = "clutchcourt:preload-reloaded";
/** A second preload failure inside this window means the reload did not help: stop instead of looping. */
const PRELOAD_GUARD_TTL_MS = 60_000;

export class GameNotFoundError extends Error {
  readonly gameId: string;
  readonly revision: string;
  constructor(gameId: string, revision: string) {
    super(`Game ${gameId} is not in revision ${revision}`);
    this.name = "GameNotFoundError";
    this.gameId = gameId;
    this.revision = revision;
  }
}

/** The active revision has no Slice 2 `baselines.json` (a legacy Slice 1 revision). */
export class BaselinesUnavailableError extends Error {
  readonly revision: string;
  constructor(revision: string) {
    super(`Season baselines are not available in revision ${revision}`);
    this.name = "BaselinesUnavailableError";
    this.revision = revision;
  }
}

export class TeamNotFoundError extends Error {
  readonly tricode: string;
  readonly revision: string | null;
  constructor(tricode: string, revision: string | null) {
    super(`Team ${tricode} is not in revision ${revision ?? "(none)"}`);
    this.name = "TeamNotFoundError";
    this.tricode = tricode;
    this.revision = revision;
  }
}

export class SkewExhaustedError extends Error {
  readonly retries: number;
  constructor(retries: number) {
    super(`Revision kept changing after ${retries} retries`);
    this.name = "SkewExhaustedError";
    this.retries = retries;
  }
}

export class SchemaMismatchError extends Error {
  readonly remoteVersion: number;
  readonly appVersion: number;
  constructor(remoteVersion: number, appVersion: number) {
    super(`Data schema v${remoteVersion} does not match app schema v${appVersion}`);
    this.name = "SchemaMismatchError";
    this.remoteVersion = remoteVersion;
    this.appVersion = appVersion;
  }
}

/** 404, or the SPA fallback answering a missing static file with `200 text/html`. */
class MissingResourceError extends Error {
  constructor(url: string) {
    super(`Missing resource ${url}`);
    this.name = "MissingResourceError";
  }
}

const TRICODE_RE = /^[A-Z]{2,4}$/;

export const baselinesUrl = (revision: string): string => `/revisions/${encodeURIComponent(revision)}/baselines.json`;

export const teamProfileUrl = (revision: string, tricode: string): string =>
  `/revisions/${encodeURIComponent(revision)}/teams/${encodeURIComponent(tricode)}.json`;

export interface LoadBaselinesOptions {
  signal?: AbortSignal;
  /** Re-read `/manifest.json` (like `loadIndex({ force })`) and bypass the cached baselines. */
  force?: boolean;
  /**
   * Default `true`: a missing `baselines.json` re-checks `/manifest.json` and follows a revision switch.
   * `false` treats a miss as `BaselinesUnavailableError` with no manifest check, for optional decoration
   * (the Film Room) that must never move the pinned revision.
   */
  recoverSkew?: boolean;
}

export interface RevisionClientOptions {
  baseUrl?: string;
  fetchFn?: typeof fetch;
  onSchemaMismatch?: (remoteVersion: number, appVersion: number) => void;
  backoffMs?: readonly number[];
  maxSkewRetries?: number;
}

export interface RevisionSnapshot {
  manifest: Manifest;
  index: GameIndex;
}

type RecoverySnapshot = RevisionSnapshot & { switches: number };
type RevisionListener = (snapshot: RevisionSnapshot, gameLoadSignal?: AbortSignal) => void;

export interface GameLoadResult {
  manifest: Manifest;
  index: GameIndex;
  bundle: GameBundle;
  revisionSwitched: boolean;
}

const abortError = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException("The operation was aborted.", "AbortError");

const throwIfAborted = (signal: AbortSignal | undefined) => {
  if (signal?.aborted) throw abortError(signal);
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError(signal));
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Lets one caller stop waiting on a shared promise without cancelling it for the others. */
function raceSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(abortError(signal));
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

export class RevisionClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly onSchemaMismatch: (remoteVersion: number, appVersion: number) => void;
  private readonly backoffMs: readonly number[];
  private readonly maxSkewRetries: number;

  private snapshot: RevisionSnapshot | null = null;
  private inflightIndex: Promise<RevisionSnapshot> | null = null;
  private readonly listeners = new Set<RevisionListener>();
  private gameGeneration = 0;
  private gameController: AbortController | null = null;
  private cachedBaselines: { revision: string; data: SeasonBaselines } | null = null;
  private inflightBaselines: Promise<SeasonBaselines> | null = null;
  /** Keyed by `${revision}:${tricode}`; cleared on every revision switch. */
  private readonly cachedTeams = new Map<string, TeamShotProfile>();
  private seasonGeneration = 0;
  private seasonController: AbortController | null = null;

  constructor(options: RevisionClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.onSchemaMismatch =
      options.onSchemaMismatch ??
      ((remote, app) => {
        if (typeof window === "undefined") return;
        try {
          const pair = `${app}:${remote}`;
          const seen = window.sessionStorage.getItem(SCHEMA_GUARD_KEY)?.split(",") ?? [];
          if (seen.includes(pair)) return;
          window.sessionStorage.setItem(SCHEMA_GUARD_KEY, [...seen, pair].join(","));
        } catch {
          // Without a durable guard, surface the schema error instead of looping.
          return;
        }
        window.location.reload();
      });
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.maxSkewRetries = options.maxSkewRetries ?? MAX_SKEW_RETRIES;
  }

  getActiveRevision(): string | null {
    return this.snapshot?.manifest.revision ?? null;
  }

  getManifest(): Manifest | null {
    return this.snapshot?.manifest ?? null;
  }

  getIndex(): GameIndex | null {
    return this.snapshot?.index ?? null;
  }

  subscribe(listener: RevisionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Cached after the first load; `force` re-reads `/manifest.json` and swaps revisions atomically. */
  loadIndex({ force, afterInflight, signal }: {
    force?: boolean;
    /** On a forced load, wait for an older request before starting or joining a fresh read. */
    afterInflight?: boolean;
    signal?: AbortSignal;
  } = {}): Promise<RevisionSnapshot> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (!force && this.snapshot) return Promise.resolve(this.snapshot);
    if (force && afterInflight && this.inflightIndex) {
      const reload = () => this.loadIndex({ force, signal });
      return raceSignal(this.inflightIndex, signal).then(reload, reload);
    }
    if (!this.inflightIndex) {
      const run = async () => {
        const startedOn = this.snapshot;
        let snapshot = await this.fetchSnapshotWithSkewRetry(undefined);
        const recovered = this.snapshot;
        if (recovered && recovered !== startedOn && recovered.manifest.revision !== snapshot.manifest.revision) {
          // A missing game or profile triggered recovery during this read. Confirm any rollback
          // against the current manifest, deferring to a second recovery if it wins the race.
          snapshot = await this.fetchSnapshotWithSkewRetry(undefined);
          if (this.snapshot && this.snapshot !== recovered) return this.snapshot;
        }
        this.commit(snapshot.manifest, snapshot.index);
        return snapshot;
      };
      const p = run().finally(() => {
        if (this.inflightIndex === p) this.inflightIndex = null;
      });
      this.inflightIndex = p;
    }
    return raceSignal(this.inflightIndex, signal);
  }

  /**
   * Loads one game from the active revision, following a revision switch when the game file is gone
   * (deploy skew). Resolves `null` when a newer `loadGame` call superseded this one.
   */
  async loadGame(gameId: string, options: { signal?: AbortSignal } = {}): Promise<GameLoadResult | null> {
    const { signal } = options;
    this.gameController?.abort();
    const controller = new AbortController();
    this.gameController = controller;
    const generation = ++this.gameGeneration;
    const forwardAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) controller.abort(signal.reason);
    else signal?.addEventListener("abort", forwardAbort, { once: true });

    /** After every await: caller aborts rethrow, superseded loads drop out quietly. */
    const superseded = () => {
      throwIfAborted(signal);
      return generation !== this.gameGeneration;
    };

    try {
      const snap = await this.loadIndex({ signal: controller.signal });
      if (superseded()) return null;
      let revision = snap.manifest.revision;
      let switches = 0;

      for (;;) {
        let raw: unknown;
        let missing = false;
        try {
          raw = await this.fetchJson(this.gameUrl(revision, gameId), controller.signal, false);
        } catch (err) {
          if (!(err instanceof MissingResourceError)) throw err;
          missing = true;
        }
        if (superseded()) return null;

        if (!missing) {
          const { GameBundleSchema } = await raceSignal(loadGameSchemas(), controller.signal);
          if (superseded()) return null;
          const bundle = GameBundleSchema.parse(raw);
          if (bundle.gameId !== gameId) {
            throw new Error(`Game bundle id ${bundle.gameId} does not match requested ${gameId}`);
          }
          if (bundle.schemaVersion !== APP_SCHEMA_VERSION) {
            throw new SchemaMismatchError(bundle.schemaVersion, APP_SCHEMA_VERSION);
          }
          const current = this.snapshot;
          if (!current) throw new Error(`No active revision for ${gameId}`);
          if (current.manifest.revision !== revision) {
            // A concurrent loadIndex({ force }) switched revisions: refetch so bundle and index agree.
            if (switches >= this.maxSkewRetries) throw new SkewExhaustedError(switches);
            revision = current.manifest.revision;
            switches++;
            continue;
          }
          return { manifest: current.manifest, index: current.index, bundle, revisionSwitched: switches > 0 };
        }

        const recovered = await this.recoverFromMissing(
          revision,
          switches,
          controller.signal,
          superseded,
          (rev) => new GameNotFoundError(gameId, rev),
          signal,
        );
        if (!recovered || superseded()) return null;
        revision = recovered.manifest.revision;
        switches = recovered.switches;

        const delay = this.backoffMs[Math.min(switches - 1, this.backoffMs.length - 1)] ?? 0;
        if (delay > 0) {
          await sleep(delay, controller.signal);
          if (superseded()) return null;
        }
      }
    } catch (err) {
      throwIfAborted(signal);
      if (generation !== this.gameGeneration) return null;
      throw err;
    } finally {
      signal?.removeEventListener("abort", forwardAbort);
      if (this.gameController === controller) this.gameController = null;
    }
  }

  /**
   * Season baselines for the active revision (pinning it via `loadIndex` first). Cached per revision and
   * deduplicated while in flight. Throws `BaselinesUnavailableError` when the latest manifest's revision
   * has no `baselines.json` (legacy Slice 1 revision).
   */
  loadBaselines(options: LoadBaselinesOptions = {}): Promise<SeasonBaselines> {
    const { signal, force = false, recoverSkew = true } = options;
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const active = this.getActiveRevision();
    if (!force && active !== null && this.cachedBaselines?.revision === active) {
      return Promise.resolve(this.cachedBaselines.data);
    }
    if (!recoverSkew) return this.fetchBaselinesOnce(force, signal);
    if (force || !this.inflightBaselines) {
      const p = this.fetchBaselinesWithSkewRetry(force).finally(() => {
        if (this.inflightBaselines === p) this.inflightBaselines = null;
      });
      this.inflightBaselines = p;
    }
    return raceSignal(this.inflightBaselines, signal);
  }

  /**
   * Loads one team profile per distinct tricode (all fetched concurrently; a traded player spans several).
   * A newer call aborts and supersedes this one, which then resolves `null`. Throws `TeamNotFoundError`
   * for a malformed tricode, one missing from `baselines.teams`, or a team file still missing on the latest manifest.
   */
  async loadTeamProfiles(
    tricodes: readonly string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<TeamShotProfile[] | null> {
    const { signal } = options;
    throwIfAborted(signal);
    const unique = [...new Set(tricodes)];
    const malformed = unique.find((t) => !TRICODE_RE.test(t));
    if (malformed !== undefined) throw new TeamNotFoundError(malformed, this.getActiveRevision());

    this.seasonController?.abort();
    const controller = new AbortController();
    this.seasonController = controller;
    const generation = ++this.seasonGeneration;
    const forwardAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", forwardAbort, { once: true });

    const superseded = () => {
      throwIfAborted(signal);
      return generation !== this.seasonGeneration;
    };

    try {
      let switches = 0;
      for (;;) {
        const baselines = await this.loadBaselines({ signal: controller.signal });
        if (superseded()) return null;
        const revision = baselines.revision;
        const known = new Map(baselines.teams.map((t) => [t.tricode, t.teamId]));
        const unknown = unique.find((t) => !known.has(t));
        if (unknown !== undefined) throw new TeamNotFoundError(unknown, revision);

        // Siblings share the season controller: only a newer selection (or the caller) cancels them.
        const profiles = await Promise.all(unique.map((t) => this.fetchTeamOrMissing(revision, t, controller.signal)));
        if (superseded()) return null;

        const missingAt = profiles.findIndex((p) => p === null);
        if (missingAt === -1) {
          if (this.getActiveRevision() !== revision) {
            // A concurrent revision switch landed mid-fetch: reload against the new revision.
            if (switches >= this.maxSkewRetries) throw new SkewExhaustedError(switches);
            switches++;
            continue;
          }
          const found = profiles as TeamShotProfile[];
          for (const p of found) {
            if (known.get(p.tricode) !== p.teamId) throw new Error(`Unexpected team ID for ${p.tricode} in ${revision}`);
          }
          for (const p of found) this.cachedTeams.set(`${revision}:${p.tricode}`, p);
          return found;
        }

        const missingTricode = unique[missingAt]!;
        const recovered = await this.recoverFromMissing(
          revision,
          switches,
          controller.signal,
          superseded,
          (rev) => new TeamNotFoundError(missingTricode, rev),
        );
        if (!recovered || superseded()) return null;
        switches = recovered.switches;
        const delay = this.backoffMs[Math.min(switches - 1, this.backoffMs.length - 1)] ?? 0;
        if (delay > 0) {
          await sleep(delay, controller.signal);
          if (superseded()) return null;
        }
      }
    } catch (err) {
      throwIfAborted(signal);
      if (generation !== this.seasonGeneration) return null;
      throw err;
    } finally {
      signal?.removeEventListener("abort", forwardAbort);
      if (this.seasonController === controller) this.seasonController = null;
    }
  }

  async loadTeamProfile(tricode: string, options: { signal?: AbortSignal } = {}): Promise<TeamShotProfile | null> {
    const profiles = await this.loadTeamProfiles([tricode], options);
    return profiles?.[0] ?? null;
  }

  // ---------- internals ----------

  private async fetchBaselinesOnce(force: boolean, signal?: AbortSignal): Promise<SeasonBaselines> {
    const snap = await this.loadIndex({ force, signal });
    const revision = snap.manifest.revision;
    let raw: unknown;
    try {
      raw = await this.fetchJson(this.url(baselinesUrl(revision)), signal, false);
    } catch (err) {
      if (err instanceof MissingResourceError) throw new BaselinesUnavailableError(revision);
      throw err;
    }
    const data = await this.parseBaselines(raw, revision, signal);
    if (this.getActiveRevision() === revision) this.cachedBaselines = { revision, data };
    return data;
  }

  private async fetchBaselinesWithSkewRetry(force: boolean): Promise<SeasonBaselines> {
    // Shared by every waiting caller, so it never takes a caller's signal.
    const neverAborts = new AbortController().signal;
    const snap = await this.loadIndex({ force });
    let revision = snap.manifest.revision;
    let switches = 0;
    let useCache = !force;
    for (;;) {
      if (useCache && this.cachedBaselines?.revision === revision) return this.cachedBaselines.data;
      useCache = true;
      let raw: unknown;
      let missing = false;
      try {
        raw = await this.fetchJson(this.url(baselinesUrl(revision)), neverAborts, false);
      } catch (err) {
        if (!(err instanceof MissingResourceError)) throw err;
        missing = true;
      }

      if (!missing) {
        const data = await this.parseBaselines(raw, revision);
        const current = this.getActiveRevision();
        if (current !== null && current !== revision) {
          if (switches >= this.maxSkewRetries) throw new SkewExhaustedError(switches);
          revision = current;
          switches++;
          continue;
        }
        this.cachedBaselines = { revision, data };
        return data;
      }

      const recovered = await this.recoverFromMissing(
        revision,
        switches,
        neverAborts,
        () => false,
        (rev) => new BaselinesUnavailableError(rev),
      );
      if (!recovered) throw new BaselinesUnavailableError(revision);
      revision = recovered.manifest.revision;
      switches = recovered.switches;
      const delay = this.backoffMs[Math.min(switches - 1, this.backoffMs.length - 1)] ?? 0;
      if (delay > 0) await sleep(delay, neverAborts);
    }
  }

  private async parseBaselines(raw: unknown, revision: string, signal?: AbortSignal): Promise<SeasonBaselines> {
    const { SeasonBaselinesSchema } = await raceSignal(loadSeasonSchemas(), signal);
    const data = SeasonBaselinesSchema.parse(raw);
    if (data.revision !== revision) throw new Error(`Baselines revision ${data.revision} does not match ${revision}`);
    if (data.schemaVersion !== APP_SCHEMA_VERSION) throw new SchemaMismatchError(data.schemaVersion, APP_SCHEMA_VERSION);
    return data;
  }

  /** A team profile, from cache or the network; `null` when the file is missing (404 / SPA fallback). */
  private async fetchTeamOrMissing(revision: string, tricode: string, signal: AbortSignal): Promise<TeamShotProfile | null> {
    const cached = this.cachedTeams.get(`${revision}:${tricode}`);
    if (cached) return cached;
    let raw: unknown;
    try {
      raw = await this.fetchJson(this.url(teamProfileUrl(revision, tricode)), signal, false);
    } catch (err) {
      if (err instanceof MissingResourceError) return null;
      throw err;
    }
    const { TeamShotProfileSchema } = await raceSignal(loadSeasonSchemas(), signal);
    const profile = TeamShotProfileSchema.parse(raw);
    if (profile.revision !== revision || profile.tricode !== tricode) {
      throw new Error(`Team profile ${profile.tricode}@${profile.revision} does not match ${tricode}@${revision}`);
    }
    if (profile.schemaVersion !== APP_SCHEMA_VERSION) {
      throw new SchemaMismatchError(profile.schemaVersion, APP_SCHEMA_VERSION);
    }
    return profile;
  }

  private async fetchSnapshotWithSkewRetry(signal: AbortSignal | undefined): Promise<RevisionSnapshot> {
    let manifest = await this.fetchManifest(signal);
    let switches = 0;
    for (;;) {
      try {
        const index = await this.fetchIndex(manifest.revision, signal);
        return { manifest, index };
      } catch (err) {
        if (!(err instanceof MissingResourceError)) throw err;
        const fresh = await this.fetchManifest(signal);
        if (fresh.revision === manifest.revision) {
          throw new Error(`Index not found for revision ${manifest.revision}`);
        }
        if (switches >= this.maxSkewRetries) throw new SkewExhaustedError(switches);
        switches++;
        manifest = fresh;
        const delay = this.backoffMs[Math.min(switches - 1, this.backoffMs.length - 1)] ?? 0;
        if (delay > 0) await sleep(delay, signal ?? new AbortController().signal);
      }
    }
  }

  /**
   * Follow the committed snapshot if another request superseded this recovery, including a same-revision refresh.
   */
  private async recoverFromMissing(
    failedRevision: string,
    startingSwitches: number,
    signal: AbortSignal,
    superseded: () => boolean,
    notFound: (revision: string) => Error,
    gameLoadSignal?: AbortSignal,
  ): Promise<RecoverySnapshot | null> {
    const observed = this.snapshot;
    const follow = (active: RevisionSnapshot) => {
      if (startingSwitches >= this.maxSkewRetries) throw new SkewExhaustedError(startingSwitches);
      return { ...active, switches: startingSwitches + 1 };
    };
    if (observed && observed.manifest.revision !== failedRevision) return follow(observed);

    const result = await this.findReplacement(
      failedRevision, startingSwitches, signal, () => superseded() || this.snapshot !== observed, notFound,
    ).then(
      (replacement) => ({ replacement }),
      (error: unknown) => ({ error }),
    );
    if (superseded()) return null;
    const active = this.snapshot;
    if (active && active !== observed) return follow(active);
    if ("error" in result) throw result.error;
    const replacement = result.replacement;
    if (replacement) this.commit(replacement.manifest, replacement.index, gameLoadSignal);
    return replacement;
  }

  /** Check whether the manifest moved, reading the replacement index before adopting it. */
  private async findReplacement(
    failedRevision: string,
    startingSwitches: number,
    signal: AbortSignal,
    superseded: () => boolean,
    notFound: (revision: string) => Error,
  ): Promise<RecoverySnapshot | null> {
    let prevRevision = failedRevision;
    let switches = startingSwitches;
    for (;;) {
      const fresh = await this.fetchManifest(signal);
      if (superseded()) return null;
      if (fresh.revision === prevRevision) {
        if (prevRevision === failedRevision) throw notFound(failedRevision);
        throw new Error(`Index not found for revision ${prevRevision}`);
      }
      if (switches >= this.maxSkewRetries) throw new SkewExhaustedError(switches);
      switches++;
      try {
        const index = await this.fetchIndex(fresh.revision, signal);
        if (superseded()) return null;
        return { manifest: fresh, index, switches };
      } catch (err) {
        if (!(err instanceof MissingResourceError)) throw err;
        if (superseded()) return null;
        prevRevision = fresh.revision;
        const delay = this.backoffMs[Math.min(switches - 1, this.backoffMs.length - 1)] ?? 0;
        if (delay > 0) {
          await sleep(delay, signal);
          if (superseded()) return null;
        }
      }
    }
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private gameUrl(revision: string, gameId: string): string {
    return this.url(`/revisions/${encodeURIComponent(revision)}/games/${encodeURIComponent(gameId)}.json`);
  }

  private async fetchJson(url: string, signal: AbortSignal | undefined, noStore: boolean): Promise<unknown> {
    const res = await this.fetchFn(url, {
      cache: noStore ? "no-store" : "default",
      headers: { Accept: "application/json" },
      signal,
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (res.status === 404 || (res.ok && contentType.toLowerCase().includes("text/html"))) {
      throw new MissingResourceError(url);
    }
    if (!res.ok) throw new Error(`GET ${url} failed with HTTP ${res.status}`);
    return res.json();
  }

  private async fetchManifest(signal?: AbortSignal): Promise<Manifest> {
    const url = this.url("/manifest.json");
    let raw: unknown;
    try {
      raw = await this.fetchJson(url, signal, true);
    } catch (err) {
      if (err instanceof MissingResourceError) throw new Error(`Manifest not found at ${url}`);
      throw err;
    }
    const manifest = ManifestSchema.parse(raw);
    if (manifest.schemaVersion !== APP_SCHEMA_VERSION) {
      this.onSchemaMismatch(manifest.schemaVersion, APP_SCHEMA_VERSION);
      throw new SchemaMismatchError(manifest.schemaVersion, APP_SCHEMA_VERSION);
    }
    return manifest;
  }

  private async fetchIndex(revision: string, signal?: AbortSignal): Promise<GameIndex> {
    const url = this.url(`/revisions/${encodeURIComponent(revision)}/index.json`);
    const raw = await this.fetchJson(url, signal, false);
    const index = GameIndexSchema.parse(raw);
    if (index.revision !== revision) throw new Error(`Index revision ${index.revision} does not match ${revision}`);
    if (index.schemaVersion !== APP_SCHEMA_VERSION) {
      this.onSchemaMismatch(index.schemaVersion, APP_SCHEMA_VERSION);
      throw new SchemaMismatchError(index.schemaVersion, APP_SCHEMA_VERSION);
    }
    return index;
  }

  /** Swaps manifest + index together and notifies subscribers when the revision changes. */
  private commit(manifest: Manifest, index: GameIndex, gameLoadSignal?: AbortSignal): void {
    try {
      if (typeof window !== "undefined") window.sessionStorage.removeItem(SCHEMA_GUARD_KEY);
    } catch {
      // A valid snapshot remains usable without session storage.
    }
    const previous = this.snapshot?.manifest.revision ?? null;
    const snapshot: RevisionSnapshot = { manifest, index };
    this.snapshot = snapshot;
    if (previous === manifest.revision) return;
    this.cachedBaselines = null;
    this.cachedTeams.clear();
    for (const listener of [...this.listeners]) listener(snapshot, gameLoadSignal);
  }
}

export const defaultRevisionClient = new RevisionClient();

/**
 * After a deploy, lazy chunks from the old build 404 and Vite fires `vite:preloadError`.
 * Reload once to pick up the new build; a sessionStorage guard stops reload loops.
 */
export function attachPreloadErrorHandler(target?: Window): () => void {
  const win = target ?? (typeof window !== "undefined" ? window : undefined);
  if (!win) return () => {};
  const handler = (event: Event) => {
    try {
      const storage = win.sessionStorage;
      const last = Number(storage.getItem(PRELOAD_GUARD_KEY) ?? 0);
      if (Number.isFinite(last) && last > 0 && Date.now() - last < PRELOAD_GUARD_TTL_MS) return;
      storage.setItem(PRELOAD_GUARD_KEY, String(Date.now()));
    } catch {
      return;
    }
    event.preventDefault();
    win.location.reload();
  };
  win.addEventListener("vite:preloadError", handler);
  return () => win.removeEventListener("vite:preloadError", handler);
}
