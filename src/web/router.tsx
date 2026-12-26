import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Link,
  Outlet,
  type SearchSchemaInput,
  type RouterHistory,
  useRouterState,
} from "@tanstack/react-router";
import { createContext, useContext, useEffect, useState } from "react";
import {
  type FilmRoomSearch,
  FilmRoomSearchSchema,
  parseRawSearch,
  parseShotExplorerSearch,
  type ShotExplorerSearch,
  stringifyRawSearch,
} from "../shared/schemas/core.js";
import { defaultRevisionClient, loadGameSchemas, loadSeasonSchemas, type RevisionClient } from "./data/revisionClient.js";
import { CollapseExplorerPage, type CollapseExplorerSearch, CollapseExplorerSearchSchema } from "./routes/index.js";

export const REPO_URL = "https://github.com/Diegod96/clutch-court";
const DATA_URL = "https://github.com/sportsdataverse/sportsdataverse-data";
const LIVE_CDN_URL = "https://cdn.nba.com/";
const LICENSE_URL = "https://creativecommons.org/licenses/by/4.0/";

export const RevisionClientContext = createContext<RevisionClient>(defaultRevisionClient);

export function useRevisionClient(): RevisionClient {
  return useContext(RevisionClientContext);
}

function ActiveRevisionBadge() {
  const client = useRevisionClient();
  const [revision, setRevision] = useState<string | null>(() => client.getActiveRevision());

  useEffect(() => {
    setRevision(client.getActiveRevision());
    return client.subscribe((snapshot) => setRevision(snapshot.manifest.revision));
  }, [client]);

  return (
    <span
      data-testid="active-revision-badge"
      className="hidden font-mono text-xs text-zinc-500 sm:inline-flex"
      title="Active data revision"
    >
      {revision ? `rev ${revision}` : "rev —"}
    </span>
  );
}

const navLink = (active: boolean) =>
  `flex min-h-11 items-center justify-center whitespace-nowrap border-b-2 text-xs font-semibold transition-colors min-[365px]:text-sm sm:px-4 lg:min-h-16 ${
    active ? "border-amber-400 text-amber-300" : "border-transparent text-zinc-400 hover:text-white"
  }`;

function PrimaryNav() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const onShots = pathname === "/shots" || pathname.startsWith("/shots/");
  const onFilmRoom = pathname === "/" || pathname.startsWith("/game/");
  const onLive = pathname === "/live" || pathname === "/live/";
  return (
    <nav aria-label="Primary" className="order-last col-span-full flex items-center justify-between sm:justify-start sm:gap-4 lg:order-none lg:col-span-1 lg:gap-1">
      <Link
        to="/"
        data-testid="nav-film-room"
        aria-current={onFilmRoom ? "page" : undefined}
        className={navLink(onFilmRoom)}
      >
        Collapse Explorer
      </Link>
      <Link
        to="/shots"
        data-testid="nav-shot-explorer"
        aria-current={onShots ? "page" : undefined}
        className={navLink(onShots)}
      >
        <span className="sm:hidden">Season Shots</span>
        <span className="hidden sm:inline">Season Shot Explorer</span>
      </Link>
      <Link to="/live" data-testid="nav-live-tonight" aria-current={onLive ? "page" : undefined} className={navLink(onLive)}>
        <span className="sm:hidden">Live</span>
        <span className="hidden sm:inline">Live Tonight</span>
      </Link>
    </nav>
  );
}

const footerLink = "underline decoration-zinc-700 underline-offset-2 hover:text-zinc-300 hover:decoration-zinc-400";

export function LiveSkeleton() {
  return (
    <div data-testid="live-loading" role="status" aria-label="Loading live games" className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="card h-20" />
        ))}
      </div>
      <div className="card h-64" />
      <span className="sr-only">Loading live games…</span>
    </div>
  );
}

export function ShotSkeleton() {
  return (
    <div data-testid="shot-explorer-loading" role="status" className="grid gap-4 text-sm text-zinc-300">
      Loading season shot profiles…
      <div aria-hidden="true" className="card h-56 sm:h-28" />
      <div aria-hidden="true" className="card h-24" />
      <div aria-hidden="true" className="card min-h-80" />
    </div>
  );
}

/** Shown while a lazy route chunk loads (after `defaultPendingMs`, so cached transitions don't flicker). */
function RoutePending() {
  return (
    <div data-testid="route-pending" role="status" aria-label="Loading view" className="flex animate-pulse flex-col gap-4">
      <div className="h-7 w-56 max-w-full rounded-md bg-zinc-800/80" />
      <div className="h-4 w-80 max-w-full rounded bg-zinc-800/60" />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="card h-20" />
        ))}
      </div>
      <div className="card h-64" />
      <span className="sr-only">Loading view…</span>
    </div>
  );
}

function RootLayout() {
  return (
    <div className="flex min-h-screen flex-col bg-zinc-950 text-zinc-100">
      <a href="#main" className="sr-only focus:fixed focus:top-2 focus:left-2 focus:z-30 focus:not-sr-only focus:rounded focus:bg-white focus:p-3 focus:text-zinc-950">
        Skip to content
      </a>
      <header className="sticky top-0 z-20 border-b border-zinc-800 bg-zinc-950/95 backdrop-blur">
        <div className="mx-auto grid w-full max-w-7xl grid-cols-[1fr_auto] items-center gap-x-6 px-3 sm:px-6 lg:grid-cols-[auto_1fr_auto]">
          <Link to="/" aria-label="ClutchCourt" className="flex min-h-11 w-fit items-center gap-2 font-display text-2xl leading-none font-bold uppercase lg:text-[28px]">
            <img src="/ball.svg" width="32" height="32" alt="" className="size-7 lg:size-8" />
            <span>Clutch<span className="text-amber-400">Court</span></span>
          </Link>
          <PrimaryNav />
          <div className="flex items-center gap-4">
            <ActiveRevisionBadge />
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="header-github-link"
              aria-label="ClutchCourt source code on GitHub (opens in a new tab)"
              className="flex min-h-11 items-center gap-1 text-xs font-medium text-zinc-400 hover:text-white"
            >
              GitHub ↗
            </a>
          </div>
        </div>
      </header>
      <main id="main" tabIndex={-1} className="mx-auto w-full max-w-7xl flex-1 px-3 py-4 outline-none sm:px-6 sm:py-7">
        <Outlet />
      </main>
      <footer className="border-t border-zinc-800/80 px-4 py-4 text-center text-xs leading-relaxed text-zinc-500 sm:px-6">
        Data:{" "}
        <a href={DATA_URL} target="_blank" rel="noopener noreferrer" data-testid="footer-data-link" className={footerLink}>
          SportsDataverse hoopR-nba-stats-data
        </a>
        ,{" "}
        <a
          href={LICENSE_URL}
          target="_blank"
          rel="license noopener noreferrer"
          data-testid="footer-license-link"
          className={footerLink}
        >
          CC BY 4.0
        </a>{" "}
        · Same-night live games:{" "}
        <a href={LIVE_CDN_URL} target="_blank" rel="noopener noreferrer" data-testid="footer-live-cdn-link" className={footerLink}>
          NBA Live CDN
        </a>{" "}
        (provisional) ·{" "}
        <a
          href={REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="footer-github-link"
          aria-label="ClutchCourt source code on GitHub (opens in a new tab)"
          className={footerLink}
        >
          GitHub ↗
        </a>
      </footer>
    </div>
  );
}

function NotFound() {
  return (
    <div className="mx-auto max-w-md rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 text-center">
      <h1 className="text-lg font-semibold">Page not found</h1>
      <p className="mt-1 text-sm text-zinc-400">That route doesn&apos;t exist in the film room.</p>
      <Link to="/" className="mt-4 inline-block text-sm text-amber-300 hover:underline">
        Back to Collapse Explorer
      </Link>
    </div>
  );
}

/** `/live` search: every field optional so plain `/live` links work; malformed values drop to `undefined`. */
export interface LiveSearch {
  game?: string;
  team?: "home" | "away";
  split?: "all" | "q4" | "clutch";
  slate?: "today" | "recent";
}

const pick = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;

export function parseLiveSearch(raw: Readonly<Record<string, unknown>> | LiveSearch): LiveSearch {
  const r = raw as Readonly<Record<string, unknown>>;
  const out: LiveSearch = {};
  const game = typeof r.game === "string" && /^\d{10}$/.test(r.game) ? r.game : undefined;
  const team = pick(r.team, ["home", "away"] as const);
  const split = pick(r.split, ["all", "q4", "clutch"] as const);
  const slate = pick(r.slate, ["today", "recent"] as const);
  if (game) out.game = game;
  if (team) out.team = team;
  if (split) out.split = split;
  if (slate) out.slate = slate;
  return out;
}

/** Requests a route's data schemas alongside its chunk. The revision client awaits them and reports any failure. */
const withSchemas = <T,>(route: Promise<T>, ...schemas: Promise<unknown>[]): Promise<T> => {
  for (const schema of schemas) schema.catch(() => {});
  return route;
};

export function createAppRouter(client: RevisionClient = defaultRevisionClient, history?: RouterHistory) {
  const rootRoute = createRootRoute({
    component: () => (
      <RevisionClientContext.Provider value={client}>
        <RootLayout />
      </RevisionClientContext.Provider>
    ),
  });

  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    validateSearch: (search: CollapseExplorerSearch & SearchSchemaInput) => CollapseExplorerSearchSchema.parse(search),
    component: CollapseExplorerPage,
  });

  const gameRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/game/$gameId",
    // Input typed as Partial so links to a game need no search params; the schema degrades bad values.
    validateSearch: (search: Partial<FilmRoomSearch> & SearchSchemaInput) => FilmRoomSearchSchema.parse(search),
    component: lazyRouteComponent(
      () => withSchemas(import("./routes/game.$gameId.js"), loadGameSchemas(), loadSeasonSchemas()),
      "FilmRoomPage",
    ),
  });

  const shotsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/shots",
    pendingComponent: ShotSkeleton,
    // Input typed as Partial so plain `/shots` links need no search params; malformed values degrade to defaults.
    validateSearch: (raw: Partial<ShotExplorerSearch> & SearchSchemaInput) => parseShotExplorerSearch(raw),
    component: lazyRouteComponent(() => withSchemas(import("./routes/shots.js"), loadSeasonSchemas()), "ShotExplorerPage"),
  });

  const liveRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/live",
    pendingComponent: LiveSkeleton,
    validateSearch: (raw: LiveSearch & SearchSchemaInput) => parseLiveSearch(raw),
    component: lazyRouteComponent(() => import("./routes/live.js"), "LiveTonightPage"),
  });

  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute, gameRoute, shotsRoute, liveRoute]),
    parseSearch: parseRawSearch,
    stringifySearch: stringifyRawSearch,
    ...(history ? { history } : {}),
    defaultNotFoundComponent: NotFound,
    defaultPendingComponent: RoutePending,
    defaultPendingMs: 120,
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
