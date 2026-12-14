import { test, expect } from "@playwright/test";
import { seed } from "./seed";

test.beforeEach(() => seed("seed-feeds.sql"));

test("lists, sorts, and filters Subscriptions on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/app/feeds");
  await expect(page.getByRole("link", { name: "Alpha News" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Beta Blog" })).toBeVisible();

  await expect(
    page
      .getByRole("row", { name: /Beta Blog/ })
      .getByRole("cell", { name: "Failing", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("row", { name: /Gamma Gazette/ })
      .getByRole("cell", { name: "Deactivated", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("row", { name: /Delta Daily/ })
      .getByRole("cell", { name: "Rate limited", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("row", { name: /Epsilon Echo/ })
      .getByRole("cell", { name: "Paused", exact: true }),
  ).toBeVisible();

  const titles = await page
    .getByRole("table")
    .getByRole("link")
    .filter({ hasText: /\S/ })
    .allTextContents();
  expect(titles).toEqual([
    "Beta Blog",
    "Alpha News",
    "Gamma Gazette",
    "Delta Daily",
    "Epsilon Echo",
  ]);

  await page.getByLabel("Search subscriptions").fill("beta");
  await expect(page.getByRole("link", { name: "Beta Blog" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Alpha News" })).toHaveCount(0);

  await page
    .getByLabel("Search subscriptions")
    .fill("delta.example.com/feed.xml");
  await expect(page.getByRole("link", { name: "Delta Daily" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Beta Blog" })).toHaveCount(0);
  await expect(page.getByText("Showing 1 of 5")).toBeVisible();

  await page.getByLabel("Search subscriptions").fill("");
  await page.getByLabel("Filter by status").selectOption("deactivated");
  await expect(page.getByRole("link", { name: "Gamma Gazette" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Alpha News" })).toHaveCount(0);

  await page.getByLabel("Filter by status").selectOption("paused");
  await page.getByLabel("Filter by folder").selectOption("Tech");
  await expect(
    page.getByText("No subscriptions match the current filters"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByRole("link", { name: "Alpha News" })).toBeVisible();

  const folder = page.getByLabel("Filter by folder");
  await folder.selectOption("Tech");
  await expect(page.getByRole("link", { name: "Gamma Gazette" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Beta Blog" })).toHaveCount(0);
  const alpha = page.getByRole("row", { name: /Alpha News/ });
  await expect(alpha.getByText("Tech · alpha.example.com")).toBeVisible();
  await expect(alpha.getByText("Last success", { exact: true })).toBeVisible();
  await expect(alpha.getByText("Next eligible", { exact: true })).toBeVisible();

  await folder.press("Tab");
  await expect(alpha.getByRole("link", { name: "Alpha News" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/app\/feeds\/e2e-feed-active$/);
  await expect(page.getByRole("heading", { name: "Alpha News" })).toBeVisible();
});

test("imports OPML from the keyboard and reports validation and import outcomes", async ({
  page,
}) => {
  await page.goto("/app/feeds");
  const importButton = page.getByRole("button", { name: "Import OPML" });
  const invalidFile = page.waitForEvent("filechooser");
  await importButton.press("Enter");
  await (
    await invalidFile
  ).setFiles({
    name: "empty.opml",
    mimeType: "text/xml",
    buffer: Buffer.from('<opml version="2.0"><body/></opml>'),
  });
  await expect(page.getByRole("status")).toHaveText("Import failed (400).");
  await expect(importButton).toBeFocused();
  const opml = `<?xml version="1.0"?><opml version="2.0"><body>
    <outline type="rss" text="New One" xmlUrl="https://newone.example.com/feed.xml"/>
    <outline type="rss" text="Alpha" xmlUrl="https://alpha.example.com/feed.xml"/>
  </body></opml>`;
  const validFile = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  await (
    await validFile
  ).setFiles({
    name: "feeds.opml",
    mimeType: "text/xml",
    buffer: Buffer.from(opml),
  });
  await expect(page.getByRole("status")).toContainText("1 imported");
  await expect(page.getByRole("status")).toContainText("1 duplicate");
  await expect(page.getByRole("link", { name: "New One" })).toBeVisible();
  await expect(importButton).toBeFocused();
});

test("starts a forced sync or reports no eligible Feeds", async ({ page }) => {
  await page.goto("/app/feeds");
  await page.getByRole("button", { name: "Sync now" }).click();
  await page
    .getByRole("menuitem", { name: "Force sync (ignore eligibility)" })
    .click();
  await expect(page.getByRole("status")).toContainText(
    /Sync started|Nothing eligible/,
  );
});
