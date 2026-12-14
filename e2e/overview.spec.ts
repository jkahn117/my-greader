import { expect, test } from "@playwright/test";
import { seed } from "./seed";

test.beforeEach(() => seed("seed-feeds.sql"));

function overviewSummary(feedCount: number) {
  return {
    feedCount,
    activeFeedCount: feedCount,
    deactivatedFeedCount: 0,
    newItemsLast7Days: 0,
    markedReadLast7Days: 0,
    attention: {
      total: 0,
      rateLimited: 0,
      failing: 0,
      autoDeactivated: 0,
      manuallyPaused: 0,
    },
    latestCycle: { state: "missing" as const, ranAt: null, checkedFeeds: null },
    timezone: "UTC",
    generatedAt: 1,
  };
}

function overviewPanels(missing: number) {
  return {
    reading: { windowDays: 7, daily: [], total: 0, topFeeds: [] },
    feedHealth: {
      successful: 0,
      rateLimited: 0,
      failed: 0,
      skipped: 0,
      running: 0,
      empty: 0,
      missing,
    },
    cycle: { state: "missing" as const, ranAt: null, checkedFeeds: null },
    needsAttention: [],
    manuallyPaused: 0,
    analyticsEngine: { status: "unavailable" as const },
    generatedAt: 1,
  };
}

test("opens Activity from Overview and returns with Back", async ({ page }) => {
  await page.goto("/app/overview");
  await page.getByRole("link", { name: "View activity", exact: true }).click();
  await expect(page).toHaveURL(/\/app\/reading\?days=7$/);
  await expect(
    page.getByRole("heading", { name: "Activity", level: 1 }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/app\/overview$/);
  await expect(
    page.getByRole("link", { name: "View activity", exact: true }),
  ).toBeVisible();
});

test("refreshes the summary and panels after a Sync", async ({ page }) => {
  let summaryRequests = 0;
  let panelRequests = 0;

  await page.route("**/app/api/overview", async (route) => {
    summaryRequests += 1;
    await route.fulfill({
      json: overviewSummary(summaryRequests === 1 ? 10 : 11),
    });
  });
  await page.route("**/app/api/overview/panels", async (route) => {
    panelRequests += 1;
    await route.fulfill({
      json: overviewPanels(panelRequests === 1 ? 10 : 11),
    });
  });

  await page.goto("/app/overview");
  const feedCount = page.getByRole("definition").first();
  const missing = page
    .getByRole("listitem")
    .filter({ hasText: "No recorded activity" });
  await expect(feedCount).toHaveText("10");
  await page.getByRole("button", { name: "Feed health" }).click();
  await expect(missing).toContainText("10");

  const syncResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith("/app/api/feeds/sync") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Sync now" }).press("Enter");
  await page.getByRole("menuitem", { name: "Sync now" }).press("Enter");
  await syncResponse;
  await expect(feedCount).toHaveText("11");
  await expect(missing).toContainText("11");
  expect(summaryRequests).toBeGreaterThanOrEqual(2);
  expect(panelRequests).toBeGreaterThanOrEqual(2);
});

test("recovers failed panels on a later router refresh", async ({ page }) => {
  let panelRequests = 0;
  await page.route("**/app/api/overview/panels", async (route) => {
    panelRequests += 1;
    if (panelRequests === 1) {
      await route.abort();
      return;
    }

    await route.fulfill({ json: overviewPanels(12) });
  });

  await page.goto("/app/overview");
  await expect(
    page.getByText("Overview panels could not be loaded"),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Sync now" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "View activity", exact: true }),
  ).toHaveAttribute("href", "/app/reading?days=7");
  await expect(page.getByRole("definition")).toHaveText(["5", "0", "3", "3"]);
  await expect(page.getByRole("link", { name: "All feeds" })).toHaveAttribute(
    "href",
    "/app/feeds",
  );
  await expect(
    page.getByText(/1 rate limited · 1 failing · 1 auto-deactivated/),
  ).toBeVisible();
  await page.getByRole("button", { name: "Sync now" }).press("Enter");
  await page.getByRole("menuitem", { name: "Sync now" }).press("Enter");
  await expect.poll(() => panelRequests).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole("alert")).toBeHidden();
  await expect(
    page.getByText("Nothing marked read in this window."),
  ).toBeVisible();
});

test("presents seeded reading, Feed health, and attention data", async ({
  page,
}) => {
  await page.goto("/app/overview");
  await expect(page.getByRole("term")).toHaveText([
    "Feeds",
    "New items · 7d",
    "Marked read · 7d",
    "Need attention",
  ]);
  await expect(page.getByRole("definition")).toHaveText(["5", "0", "3", "3"]);
  await expect(page.getByText(/^Synced /)).toBeVisible();

  const chart = page.getByRole("list", { name: "Items marked read per day" });
  await expect(chart.getByRole("listitem")).toHaveCount(7);
  await expect(chart.getByRole("listitem").last()).toContainText("partial");
  await expect(
    page.getByText(/7 calendar days in America\/Chicago/),
  ).toBeVisible();
  const mostRead = page.getByRole("region", { name: "Most read" });
  await expect(mostRead.getByRole("link")).toHaveText([
    /Alpha News\s*2$/,
    /Beta Blog\s*1$/,
  ]);
  await expect(
    mostRead.getByRole("link", { name: "Alpha News" }),
  ).toHaveAttribute("href", "/app/feeds/e2e-feed-active");

  const attention = page.getByRole("region", { name: "Needs attention" });
  const beta = attention.getByRole("link", { name: "Beta Blog" });
  await expect(beta).toContainText("3 consecutive errors: HTTP 500");
  await expect(
    attention.getByRole("link", { name: "Delta Daily" }),
  ).toContainText("Rate limited · HTTP 429");
  await expect(
    attention.getByRole("link", { name: "Gamma Gazette" }),
  ).toContainText("Auto-deactivated");
  await expect(attention).toContainText("manually paused");

  const health = page.getByRole("button", { name: "Feed health" });
  await expect(health).toHaveAttribute("aria-expanded", "false");
  await expect(health).toContainText("3 active · 2 deactivated");
  await expect(page.getByText("No recorded activity")).toBeHidden();
  await health.press("Enter");
  await expect(health).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("Failed", { exact: true })).toBeVisible();
  await expect(page.getByText("No recorded activity")).toBeVisible();
  await expect(
    page.getByText(/Last Cycle Run completed .*1 feed checked/),
  ).toBeVisible();
  await expect(
    page.getByText(/Analytics Engine data unavailable/),
  ).toBeVisible();

  await beta.click();
  await expect(page).toHaveURL(/\/app\/feeds\/e2e-feed-failing$/);
  await page.goBack();
  await page.getByRole("link", { name: "All feeds" }).click();
  await expect(page).toHaveURL(/\/app\/feeds$/);
});

test("loads an empty Overview without losing Sync or navigation", async ({
  page,
}) => {
  const gate = Promise.withResolvers<void>();
  await page.route("**/app/api/overview", async (route) => {
    await gate.promise;
    await route.fulfill({ json: overviewSummary(0) });
  });
  await page.route("**/app/api/overview/panels", (route) =>
    route.fulfill({ json: overviewPanels(0) }),
  );
  await page.goto("/app/overview");
  await expect(page.getByRole("status")).toHaveText("Loading Overview");
  gate.resolve();
  await expect(page.getByRole("definition")).toHaveText(["0", "0", "0", "0"]);
  await expect(page.getByText("No polling activity yet")).toBeVisible();
  await expect(
    page.getByText("Nothing marked read in this window."),
  ).toBeVisible();
  await expect(
    page.getByText("Nothing needs attention right now."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Sync now" })).toBeEnabled();
  await expect(page.getByRole("link", { name: "All feeds" })).toBeVisible();
});

test("keeps the landscape off Activity and management pages", async ({
  page,
}) => {
  for (const [route, title] of [
    ["reading", "Activity"],
    ["feeds", "Feeds"],
    ["feeds/e2e-feed-active", "Alpha News"],
    ["access", "Access"],
    ["summaries", "Summaries"],
  ]) {
    await page.goto(`/app/${route}`);
    await expect(
      page.getByRole("heading", { level: 1, name: title }),
    ).toBeVisible();
    await expect(page.locator("[data-scene]")).toHaveCount(0);
  }
});

test.describe("local landscape and date", () => {
  test.use({ timezoneId: "America/Los_Angeles" });

  for (const width of [1280, 320]) {
    test(`updates an open and resumed Overview at ${width}px`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await page.clock.install({ time: "2026-05-14T04:58:00-07:00" });
      await page.clock.pauseAt("2026-05-14T04:59:59-07:00");
      // Keep the reporting window fixed as the local clock crosses midnight.
      const cycle = {
        state: "completed",
        ranAt: Date.parse("2026-05-14T04:56:00-07:00"),
        checkedFeeds: 1,
      };
      await page.route("**/app/api/overview", (route) =>
        route.fulfill({
          json: {
            ...overviewSummary(128),
            newItemsLast7Days: 1246,
            markedReadLast7Days: 316,
            latestCycle: cycle,
            attention: {
              ...overviewSummary(128).attention,
              total: 2,
              failing: 1,
              rateLimited: 1,
            },
          },
        }),
      );
      await page.route("**/app/api/overview/panels", (route) =>
        route.fulfill({
          json: {
            ...overviewPanels(0),
            cycle,
            reading: {
              windowDays: 7,
              total: 316,
              daily: [36, 52, 41, 65, 49, 46, 27].map((count, i) => ({
                date: `2026-05-${String(i + 8).padStart(2, "0")}`,
                count,
              })),
              topFeeds: [
                "Daring Fireball",
                "The Verge",
                "Ars Technica",
                "CSS-Tricks",
              ].map((title, i) => ({
                feedId: String(i),
                title,
                count: [48, 35, 29, 22][i],
              })),
            },
            needsAttention: [
              {
                feedId: "3",
                title: "CSS-Tricks",
                kind: "failing",
                detail: "404 · Not found",
              },
              {
                feedId: "4",
                title: "Hacker News",
                kind: "rate_limited",
                detail: "HTTP 429",
              },
            ],
          },
        }),
      );
      await page.goto("/app/overview");
      const scene = page.locator("[data-scene]");
      await expect(scene).toHaveAttribute("aria-hidden", "true");
      await expect(scene).toHaveAttribute("data-scene", "nightfall");
      await expect(page.getByText("Thursday, May 14")).toBeVisible();
      await expect(page.getByRole("radio")).toHaveCount(0);
      await expect(page.getByRole("definition")).toHaveText([
        "128",
        "1,246",
        "316",
        "2",
      ]);
      const daily = page.getByRole("region", { name: "Daily reading" });
      const mostRead = page.getByRole("region", { name: "Most read" });
      await expect(mostRead.getByRole("link")).toHaveText([
        /Daring Fireball\s*48$/,
        /The Verge\s*35$/,
        /Ars Technica\s*29$/,
      ]);
      await expect(daily.getByRole("listitem")).toHaveText([
        /2026-05-08: 36$/,
        /2026-05-09: 52$/,
        /2026-05-10: 41$/,
        /2026-05-11: 65$/,
        /2026-05-12: 49$/,
        /2026-05-13: 46$/,
        /2026-05-14, partial: 27$/,
      ]);
      const chart = await daily.boundingBox();
      const feeds = await mostRead.boundingBox();
      if (!chart || !feeds) throw new Error("Reading panels are missing");
      if (width === 320)
        expect(feeds.y).toBeGreaterThan(chart.y + chart.height);
      else expect(feeds.x).toBeGreaterThan(chart.x + chart.width);

      const sync = page.getByRole("button", { name: "Sync now" });
      await page.getByRole("button", { name: "Settings" }).press("Tab");
      for (const [name, hoursUntilNextBoundary] of [
        ["daybreak", 6],
        ["midday", 7],
        ["nightfall", 6],
      ] as const) {
        await page.clock.fastForward(1000);
        await expect(scene).toHaveAttribute("data-scene", name);
        await expect(
          page.getByRole("heading", { level: 1, name: "Overview" }),
        ).toBeInViewport({ ratio: 1 });
        await expect(sync).toBeFocused();
        await expect(sync).toBeInViewport({ ratio: 1 });
        await expect(page.getByText(/^Synced /)).toBeInViewport({ ratio: 1 });
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(width);
        await page.screenshot({
          path: testInfo.outputPath(`${name}.png`),
          animations: "disabled",
          fullPage: true,
        });
        await page.clock.fastForward(
          (hoursUntilNextBoundary * 3600 - 1) * 1000,
        );
        await expect(scene).toHaveAttribute("data-scene", name);
        await expect(page.getByText("Thursday, May 14")).toBeVisible();
      }
      await page.clock.fastForward(1000);
      await expect(page.getByText("Friday, May 15")).toBeVisible();
      await expect(scene).toHaveAttribute("data-scene", "nightfall");
      await expect(daily.getByRole("listitem").last()).toContainText(
        "2026-05-14, partial: 27",
      );
      await expect(daily.getByText("Today")).toHaveCount(0);
      await expect(daily.getByText(/May 14 is partial/)).toBeVisible();
      await page.clock.setSystemTime("2026-05-15T12:00:00-07:00");
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await expect(scene).toHaveAttribute("data-scene", "midday");
      expect(errors).toEqual([]);
    });
  }
});
