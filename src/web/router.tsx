import {
  createRootRoute,
  createRoute,
  createRouter,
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
import { FilmRoomPage } from "./routes/game.$gameId.js";
import { CollapseExplorerPage } from "./routes/index.js";
import { ShotExplorerPage } from "./routes/shots.js";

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
      className="rounded-full border border-zinc-700 bg-zinc-900 px-2.5 py-0.5 font-mono text-[11px] text-zinc-300"
      title="Active data revision"
    >
      {revision ? `rev ${revision}` : "rev —"}
    </span>
  );
}

const navLink = (active: boolean) =>
  `rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-sky-400 ${
    active ? "bg-amber-400/15 text-amber-200 ring-1 ring-amber-400/50" : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
  }`;

function PrimaryNav() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const onShots = pathname === "/shots" || pathname.startsWith("/shots/");
  const onFilmRoom = pathname === "/" || pathname.startsWith("/game/");
  return (
    <nav aria-label="Primary" className="flex items-center gap-1">
      <Link
        to="/"
        data-testid="nav-film-room"
        aria-current={onFilmRoom ? "page" : undefined}
        className={navLink(onFilmRoom)}
      >
        Collapse Film Room
      </Link>
      <Link
        to="/shots"
        data-testid="nav-shot-explorer"
        aria-current={onShots ? "page" : undefined}
        className={navLink(onShots)}
      >
        Season Shot Explorer
      </Link>
    </nav>
  );
}

function RootLayout() {
  return (
    <div className="flex min-h-screen flex-col bg-zinc-950 text-zinc-100">
      <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-zinc-950/85 backdrop-blur">
        <div className="mx-auto flex w-full max-w-7xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
            <Link to="/" className="text-lg font-semibold tracking-tight text-zinc-50 hover:text-amber-300">
              ClutchCourt
            </Link>
            <PrimaryNav />
          </div>
          <ActiveRevisionBadge />
        </div>
      </header>
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-5 sm:px-6">
        <Outlet />
      </main>
      <footer className="border-t border-zinc-800/80 px-4 py-4 text-center text-xs text-zinc-500 sm:px-6">
        Data: SportsDataverse hoopR-nba-stats-data, CC BY 4.0 · 0 stats.nba.com calls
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
    component: FilmRoomPage,
  });

  const shotsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/shots",
    // Input typed as Partial so plain `/shots` links need no search params; malformed values degrade to defaults.
    validateSearch: (raw: Partial<ShotExplorerSearch> & SearchSchemaInput) => parseShotExplorerSearch(raw),
    component: ShotExplorerPage,
  });

  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute, gameRoute, shotsRoute]),
    parseSearch: parseRawSearch,
    stringifySearch: stringifyRawSearch,
    ...(history ? { history } : {}),
    defaultNotFoundComponent: NotFound,
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
