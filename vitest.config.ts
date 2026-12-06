import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: ["tests/{shared,bake}/**/*.test.ts"],
          env: { LANGSMITH_TRACING: "false" },
        },
      },
      {
        plugins: [react()],
        test: {
          name: "web",
          environment: "happy-dom",
          include: ["tests/web/**/*.test.tsx"],
        },
      },
    ],
  },
});
