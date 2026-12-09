import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: ["tests/{shared,bake,worker}/**/*.test.ts"],
          env: {
            LANGSMITH_TRACING: "false",
            LANGSMITH_TRACING_V2: "false",
            LANGCHAIN_TRACING: "false",
            LANGCHAIN_TRACING_V2: "false",
          },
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
