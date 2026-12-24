import { defineConfig, devices } from "@playwright/test";

const port = 4173;

// Playwright's "Desktop Chrome" says it runs on Windows, whatever the machine.
// On a Mac that leaves Margin waiting for Ctrl while the tests press Command,
// so say it's a Mac there. Windows and Linux both use Ctrl and need no change.
const chrome = devices["Desktop Chrome"];
const userAgent =
  process.platform === "darwin" ? chrome.userAgent.replace(/\([^)]*\)/, "(Macintosh; Intel Mac OS X 10_15_7)") : chrome.userAgent;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${port}`,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...chrome, userAgent } }],
  webServer: {
    command: `npx vite --port ${port} --strictPort`,
    url: `http://localhost:${port}`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
