import { defineConfig } from "@playwright/test";

const channel = process.env.PW_CHANNEL ?? "chrome";
const media = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"];

export default defineConfig({
  testDir: "test",
  testMatch: "{e2e,interop}/*.spec.ts",
  workers: 1, // fixed ports, including the contract's 8797
  reporter: "list",
  timeout: 30_000,
  globalSetup: "./test/e2e/build.ts",
  projects: [
    {
      name: "meet",
      testMatch: "e2e/meet.spec.ts",
      use: { channel, launchOptions: { args: media } },
    },
    {
      // The real L3 bridge from a Ripple checkout; skips unless ROOM_BRIDGE_DIR is set.
      name: "l3-interop",
      testMatch: "interop/l3.spec.ts",
      use: { channel, launchOptions: { args: media } },
    },
    {
      // Makes Chrome treat the test pages as public sites, so its Local Network Access gate applies.
      name: "local-network-access",
      testMatch: "e2e/lna.spec.ts",
      use: {
        channel,
        launchOptions: {
          args: [...media, "--ip-address-space-overrides=127.0.0.1:4410=public,127.0.0.1:4411=public,127.0.0.1:4412=public"],
        },
      },
    },
  ],
});
