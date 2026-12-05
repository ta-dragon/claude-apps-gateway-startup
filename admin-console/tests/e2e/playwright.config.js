// 管理画面の E2E テストの設定。テスト環境（../up.sh）を使うので、1つずつ順に流す
const { defineConfig } = require("@playwright/test");

// Windows では Edge を使う（Playwright のブラウザを別に入れなくてよい）。Linux では Playwright の Chromium
const channel = process.env.E2E_CHANNEL ?? (process.platform === "win32" ? "msedge" : undefined);

module.exports = defineConfig({
  testDir: "./specs",
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  globalSetup: require.resolve("./lib/global-setup.js"),
  use: {
    baseURL: "http://127.0.0.1:18765",
    channel,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
