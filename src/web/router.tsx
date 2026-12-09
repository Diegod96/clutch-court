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
} from "../shared/schemas.js";
import { defaultRevisionClient, type RevisionClient } from "./data/revisionClient.js";
import { CollapseExplorerPage } from "./routes/index.js";

export const REPO_URL = "https://github.com/Diegod96/clutch-court";
const DATA_URL = "https://github.com/sportsdataverse/sportsdataverse-data";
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
      className="hidden shrink-0 rounded-full border border-zinc-700 bg-zinc-900 px-2.5 py-0.5 font-mono text-[11px] text-zinc-300 sm:inline-flex"
      title="Active data revision"
    >
      {revision ? `rev ${revision}` : "rev —"}
    </span>
  );
}

const navLink = (active: boolean) =>
  `whitespace-nowrap rounded-md px-2 py-1 text-xs sm:px-2.5 font-medium transition-colors focus-visible:outline-2 focus-visible:outline-sky-400 ${
    active ? "bg-amber-400/15 text-amber-200 ring-1 ring-amber-400/50" : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
  }`;

function PrimaryNav() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const onShots = pathname === "/shots" || pathname.startsWith("/shots/");
  const onFilmRoom = pathname === "/" || pathname.startsWith("/game/");
  return (
    <nav aria-label="Primary" className="flex flex-wrap items-center gap-1">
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
    </nav>
  );
}

const footerLink = "underline decoration-zinc-700 underline-offset-2 hover:text-zinc-300 hover:decoration-zinc-400";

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
      <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-zinc-950/85 backdrop-blur">
        <div className="mx-auto flex w-full max-w-7xl items-center justify-between gap-2 px-4 py-2.5 sm:gap-3 sm:px-6 sm:py-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 sm:gap-x-4">
            <Link to="/" className="text-base font-semibold tracking-tight text-zinc-50 hover:text-amber-300 sm:text-lg">
              ClutchCourt
            </Link>
            <PrimaryNav />
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <ActiveRevisionBadge />
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="header-github-link"
              aria-label="ClutchCourt source code on GitHub (opens in a new tab)"
              className="whitespace-nowrap rounded-md border border-zinc-800 px-2 py-1 text-xs font-medium text-zinc-400 transition-colors hover:border-zinc-600 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-sky-400"
            >
              GitHub ↗
            </a>
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-5 sm:px-6">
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
        · 0 stats.nba.com calls ·{" "}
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
    component: CollapseExplorerPage,
  });

  const gameRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/game/$gameId",
    // Input typed as Partial so links to a game need no search params; the schema degrades bad values.
    validateSearch: (search: Partial<FilmRoomSearch> & SearchSchemaInput) => FilmRoomSearchSchema.parse(search),
    component: lazyRouteComponent(() => import("./routes/game.$gameId.js"), "FilmRoomPage"),
  });

  const shotsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/shots",
    // Input typed as Partial so plain `/shots` links need no search params; malformed values degrade to defaults.
    validateSearch: (raw: Partial<ShotExplorerSearch> & SearchSchemaInput) => parseShotExplorerSearch(raw),
    component: lazyRouteComponent(() => import("./routes/shots.js"), "ShotExplorerPage"),
  });

  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute, gameRoute, shotsRoute]),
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
