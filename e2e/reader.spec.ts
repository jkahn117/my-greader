import { expect, test } from "@playwright/test";
import { expectNoBrowserErrors } from "./browser-errors";
import { seed } from "./seed";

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

test("keeps safe Feed formatting and rejects active content and unsafe originals", async ({
  page,
}, testInfo) => {
  const item = {
    id: "one",
    feedTitle: "Field Notes",
    title: "A walk in the woods",
    publishedAt: 1781740800000,
    author: "J. Smith",
    isRead: false,
    url: "https://example.com/article",
    content: `<p onclick="document.title='bad'">The <strong>first</strong> mile.</p>
      <script>document.title='bad'</script><img src="/tracking" onerror="document.title='bad'">
      <a href="javascript:alert(1)">Unsafe</a><a href="/map">Trail map</a>`,
  };
  await page.route("**/app/api/reader", (route) =>
    route.fulfill({
      json: {
        items: [
          item,
          {
            ...item,
            id: "two",
            title: "An older story",
            content: null,
            url: "javascript:alert(1)",
          },
        ],
      },
    }),
  );
  await page.goto("/app/reader");
  const article = page.getByRole("article");
  await expect(article.locator("strong")).toHaveText("first");
  await expect(article.locator("script,img,[onclick]")).toHaveCount(0);
  await expect(article.getByRole("link", { name: "Unsafe" })).toHaveCount(0);
  await expect(
    article.getByRole("link", { name: "Trail map" }),
  ).toHaveAttribute("href", "https://example.com/map");
  await page.screenshot({ path: testInfo.outputPath("reader.png") });
  await article.getByRole("button", { name: "Next" }).click();
  await expect(article.getByRole("heading")).toHaveText("An older story");
  await expect(article.getByRole("link")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /Unread: A walk/ }),
  ).toBeVisible();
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
    content: "<p>First paragraph.</p>",
  }));
  await page.route("**/app/api/reader", (route) =>
    route.fulfill({ json: { items } }),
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
});
