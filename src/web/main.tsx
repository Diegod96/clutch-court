import { createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { parseRawSearch, stringifyRawSearch } from "../shared/schemas.js";
import "./styles.css";

const rootRoute = createRootRoute({
  component: () => (
    <div className="flex min-h-screen flex-col bg-zinc-950 text-zinc-100">
      <main className="flex-1 p-6">
        <Outlet />
      </main>
      <footer className="p-6 text-xs text-zinc-400">
        Data: SportsDataverse hoopR-nba-stats-data, CC BY 4.0
      </footer>
    </div>
  ),
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: () => <h1 className="text-2xl font-semibold">ClutchCourt</h1>,
});

const router = createRouter({
  routeTree: rootRoute.addChildren([indexRoute]),
  parseSearch: parseRawSearch,
  stringifySearch: stringifyRawSearch,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
