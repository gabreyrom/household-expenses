import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/browser",
  fullyParallel: true,
  workers: 4,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: [["list"]],
  outputDir: "test-results",
  use: { ignoreHTTPSErrors: true, locale: "en-US", actionTimeout: 7_000 },
  projects: [
    { name: "iphone", testIgnore: "service-worker.spec.ts", use: { ...devices["iPhone 15"] } }, // WebKit, Safari's engine
    { name: "desktop", testIgnore: "service-worker.spec.ts", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    {
      name: "service-worker",
      testMatch: "service-worker.spec.ts",
      use: {
        ...devices["Desktop Chrome"],
        channel: "chromium", // the complete browser: its smaller version refuses every notification
        // Service workers need a trusted certificate, and the test server signs its own.
        launchOptions: { args: ["--ignore-certificate-errors"] },
      },
    },
  ],
});
