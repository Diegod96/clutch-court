import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { attachPreloadErrorHandler, defaultRevisionClient } from "./data/revisionClient.js";
import { createAppRouter } from "./router.js";
import "./styles.css";

attachPreloadErrorHandler();

const router = createAppRouter(defaultRevisionClient);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
