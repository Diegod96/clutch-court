import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { type Connect, defineConfig, type Plugin } from "vite";
import { handleLiveApiRequest } from "./src/worker/index.js";

/** Serves `/api/*` in `pnpm dev` / `pnpm preview` with the exact Worker handler. */
function liveApi(): Plugin {
  const middleware: Connect.NextHandleFunction = (req, res, next) => {
    if (!req.url?.startsWith("/api/")) return next();
    handleLiveApiRequest(new Request(new URL(req.url, "http://localhost"), { method: req.method }))
      .then(async (response) => {
        res.statusCode = response.status;
        response.headers.forEach((value, key) => res.setHeader(key, value));
        res.end(Buffer.from(await response.arrayBuffer()));
      })
      .catch(next);
  };
  return {
    name: "clutch-court-live-api",
    configureServer: (server) => void server.middlewares.use(middleware),
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), liveApi()],
  build: { outDir: "dist" },
});
