import { expect, test } from "@playwright/test";
import { expectNoBrowserErrors } from "./browser-errors";
import { databaseId, localD1 } from "./local-d1";
import { seed } from "./seed";

/** Seed these outcomes in the isolated browser database without a live queue or publisher. */
function seedReaderBodies() {
  seed("seed-feeds.sql");
  localD1([
    "raw",
    databaseId,
    `--sql=
    UPDATE items SET title = 'A walk in the woods', content = '<p>Completed Feed excerpt.</p>',
      published_at = 3000 WHERE id = 'e2e-read-1';
    UPDATE items SET title = 'Pending article', content = '<p>Pending Feed excerpt.</p>',
      published_at = 2000 WHERE id = 'e2e-read-2';
    UPDATE items SET title = 'Failed article', content = '<p>Failed Feed excerpt.</p>',
      published_at = 1000, url = 'javascript:alert(1)' WHERE id = 'e2e-read-3';
    UPDATE item_state SET is_starred = 1
      WHERE user_id = 'dev-user-id' AND item_id IN ('e2e-read-2', 'e2e-read-3');
    UPDATE item_state SET is_read = 0, read_at = NULL
      WHERE user_id = 'dev-user-id' AND item_id = 'e2e-read-3';
    INSERT INTO item_full_text (item_id, status, created_at, content, content_bytes)
      SELECT 'e2e-read-1', 'completed', 0, content, length(CAST(content AS BLOB)) FROM (
        SELECT '<p onclick="document.title=&quot;bad&quot;">The <strong>first</strong> mile.</p>
          <script>document.title="bad"</script><img src="/tracking" onerror="document.title=&quot;bad&quot;">
          <a href="javascript:alert(1)">Unsafe</a><a href="/map">Trail map</a>' AS content
      );
    INSERT INTO item_full_text (item_id, status, created_at) VALUES
      ('e2e-read-2', 'pending', 0),
      ('e2e-read-3', 'failed', 0);
  `,
  ]);
}

test("read changes persist without removing the starred Item", async ({
  page,
}) => {
  seed("seed-feeds.sql");
  await page.goto("/app");
  const article = page.getByRole("article");
  await expect(
    article.getByRole("heading", { name: "Read One" }),
  ).toBeVisible();
  await expect(
    article.getByRole("link", { name: "Open original" }),
  ).toHaveAttribute("href", "https://alpha.example.com/r1");
  await expect(
    article.getByText("No article text available in this feed."),
  ).toBeVisible();
  await article.getByRole("button", { name: "Mark as unread" }).click();
  const markRead = article.getByRole("button", { name: "Mark as read" });
  await expect(markRead).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("button", { name: /Unread: Read One/ }),
  ).toBeVisible();
  await markRead.click();
  await expect(
    article.getByRole("button", { name: "Mark as unread" }),
  ).toBeVisible();
  await expectNoBrowserErrors(page);
});

test("sanitizes completed full text, falls back to the Feed and ignores an older selection's response", async ({
  page,
}, testInfo) => {
  seedReaderBodies();
  const pendingPath = "/app/api/reader/items/e2e-read-2";
  const pendingRequested = Promise.withResolvers<void>();
  const releasePending = Promise.withResolvers<void>();
  await page.route(
    `**${pendingPath}`,
    async (route) => {
      const response = await route.fetch();
      pendingRequested.resolve();
      await releasePending.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );

  await page.goto("/app/reader");
  const article = page.getByRole("article");
  await expect(article.locator("strong")).toHaveText("first");
  await expect(article.getByText("Completed Feed excerpt.")).toHaveCount(0);
  await expect(article.locator("script,img,[onclick]")).toHaveCount(0);
  await expect(article.getByRole("link", { name: "Unsafe" })).toHaveCount(0);
  await expect(
    article.getByRole("link", { name: "Trail map" }),
  ).toHaveAttribute("href", "https://alpha.example.com/map");
  await page.screenshot({ path: testInfo.outputPath("reader.png") });
  const next = article.getByRole("button", { name: "Next" });
  await next.click();
  await pendingRequested.promise;
  await expect(article.getByRole("status")).toHaveText("Loading article…");
  await expect(article.locator("strong")).toHaveCount(0);
  await next.click();
  await expect(article.getByText("Failed Feed excerpt.")).toBeVisible();
  const lateResponse = page.waitForResponse((response) =>
    response.url().endsWith(pendingPath),
  );
  releasePending.resolve();
  await (await lateResponse).finished();
  await expect(article.getByRole("heading")).toHaveText("Failed article");
  await expect(article.getByText("Failed Feed excerpt.")).toBeVisible();
  await expect(article.getByText("Pending Feed excerpt.")).toHaveCount(0);
  await expect(article.getByRole("status")).toHaveCount(0);
  await expect(article.getByRole("link")).toHaveCount(0);
  await expect(
    article.getByRole("button", { name: "Mark as read" }),
  ).toBeVisible();

  await page.getByRole("button", { name: /Pending article/ }).click();
  await expect(article.getByText("Pending Feed excerpt.")).toBeVisible();
  await expect(article.getByRole("status")).toHaveText("Full text pending");
  await expectNoBrowserErrors(page);
});

test("on phones, return to the selected row and retry a failed save", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 375, height: 720 });
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: String(i),
    title: `Story ${i}`,
    feedTitle: "Field Notes",
    publishedAt: null,
    author: null,
    isRead: false,
    url: null,
  }));
  await page.route("**/app/api/reader", (route) =>
    route.fulfill({ json: { items, continuation: "older" } }),
  );
  await page.route(/\/app\/api\/reader\?continuation=older$/, (route) =>
    route.fulfill({
      json: { items: [{ ...items[0], id: "older", title: "Older story" }] },
    }),
  );
  await page.route("**/app/api/reader/items/*", (route) =>
    route.fulfill({
      json: {
        feedContent: route.request().url().endsWith("/older")
          ? "<p>An older paragraph.</p>"
          : "<p>First paragraph.</p>",
        fullText: null,
        fullTextPending: false,
      },
    }),
  );
  await page.route("**/app/api/reader/read", (route) =>
    route.fulfill({ json: { isRead: true } }),
  );
  await page.route("**/app/api/reader/read", (route) => route.abort(), {
    times: 1,
  });
  await page.goto("/app/reader");
  const row = page.getByRole("button", { name: /Story 9/ });
  await row.click();
  await expect(row).toBeHidden();
  await expect(
    page.getByRole("article").getByText("First paragraph."),
  ).toBeVisible();
  const save = page.getByRole("button", { name: "Mark as read" });
  await save.click();
  await expect(page.getByRole("alert")).toContainText("Try again");
  await save.click();
  await expect(
    page.getByRole("button", { name: "Mark as unread" }),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("phone.png") });
  await page.getByRole("button", { name: "All starred items" }).click();
  await expect(row).toBeInViewport();
  await expect(row).toHaveAttribute("aria-current", "true");
  await row.click();
  const article = page.getByRole("article");
  await article.getByRole("button", { name: "Next" }).click();
  await expect(article.getByRole("heading")).toHaveText("Older story");
  await expect(article.getByText("An older paragraph.")).toBeVisible();
});
