import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/unit/**/*.test.ts"],
    environment: "node",
    // happy-dom refuses to load the Room iframe (intended in unit tests) and says so loudly.
    onConsoleLog: (log) => (log.includes("Iframe page loading is disabled") ? false : undefined),
  },
});
