import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

export default defineConfig({
  ...base,
  testIgnore: [],
  testMatch: ["**/perf.spec.ts"],
  timeout: 600_000,
  workers: 1,
  fullyParallel: false,
});
