import {
  type GameBundle,
  GameBundleSchema,
  type GameIndex,
  GameIndexSchema,
  type Manifest,
  ManifestSchema,
} from "../../shared/schemas.js";

export const APP_SCHEMA_VERSION = 1;
export const MAX_SKEW_RETRIES = 3;

const DEFAULT_BACKOFF_MS: readonly number[] = [150, 400, 1000];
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
  private readonly listeners = new Set<(snapshot: RevisionSnapshot) => void>();
  private gameGeneration = 0;
  private gameController: AbortController | null = null;

  constructor(options: RevisionClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.onSchemaMismatch =
      options.onSchemaMismatch ??
      (() => {
        if (typeof window !== "undefined") window.location.reload();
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

  subscribe(listener: (snapshot: RevisionSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Cached after the first load; `force` re-reads `/manifest.json` and swaps revisions atomically. */
  loadIndex(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<RevisionSnapshot> {
    if (options.signal?.aborted) return Promise.reject(abortError(options.signal));
    if (!options.force && this.snapshot) return Promise.resolve(this.snapshot);
    if (!this.inflightIndex) {
      const run = async () => {
        const snapshot = await this.fetchSnapshotWithSkewRetry(undefined);
        this.commit(snapshot.manifest, snapshot.index);
        return snapshot;
      };
      const p = run().finally(() => {
        if (this.inflightIndex === p) this.inflightIndex = null;
      });
      this.inflightIndex = p;
    }
    return raceSignal(this.inflightIndex, options.signal);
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

        const recovered = await this.recoverFromMissingGame(gameId, revision, switches, controller.signal, superseded);
        if (!recovered) return null;
        this.commit(recovered.manifest, recovered.index);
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

  // ---------- internals ----------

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

  private async recoverFromMissingGame(
    gameId: string,
    failedRevision: string,
    startingSwitches: number,
    signal: AbortSignal,
    superseded: () => boolean,
  ): Promise<(RevisionSnapshot & { switches: number }) | null> {
    let prevRevision = failedRevision;
    let switches = startingSwitches;
    for (;;) {
      const fresh = await this.fetchManifest(signal);
      if (superseded()) return null;
      if (fresh.revision === prevRevision) {
        if (prevRevision === failedRevision) throw new GameNotFoundError(gameId, failedRevision);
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
  private commit(manifest: Manifest, index: GameIndex): void {
    const previous = this.snapshot?.manifest.revision ?? null;
    const snapshot: RevisionSnapshot = { manifest, index };
    this.snapshot = snapshot;
    if (previous === manifest.revision) return;
    for (const listener of [...this.listeners]) listener(snapshot);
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
    let storage: Storage | null = null;
    try {
      storage = win.sessionStorage;
    } catch {
      storage = null;
    }
    if (!storage) return;
    const last = Number(storage.getItem(PRELOAD_GUARD_KEY) ?? 0);
    if (Number.isFinite(last) && last > 0 && Date.now() - last < PRELOAD_GUARD_TTL_MS) return;
    event.preventDefault();
    storage.setItem(PRELOAD_GUARD_KEY, String(Date.now()));
    win.location.reload();
  };
  win.addEventListener("vite:preloadError", handler);
  return () => win.removeEventListener("vite:preloadError", handler);
}
