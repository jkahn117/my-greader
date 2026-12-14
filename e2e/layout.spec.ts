import { expect, test } from "@playwright/test";
import { seed } from "./seed";

test("serves the dashboard stylesheet with the application shell", async ({
  page,
}) => {
  const stylesheet = page.waitForResponse(
    (response) =>
      response.url().endsWith("/styles.css") &&
      response.request().resourceType() === "stylesheet",
  );

  await page.goto("/app/overview");

  const response = await stylesheet;
  expect(response.ok()).toBe(true);
  expect(response.headers()["content-type"]).toContain("text/css");
  expect(await response.text()).toContain(".min-h-screen{min-height:100vh}");
  await expect(
    page.locator('link[rel="stylesheet"][href="/styles.css"]'),
  ).toHaveCount(1);
});

for (const { name, width, height } of [
  { name: "desktop", width: 1280, height: 900 },
  { name: "phone", width: 320, height: 740 },
]) {
  test(`uses Settings and keeps dashboard links reachable on ${name}`, async ({
    page,
  }, testInfo) => {
    seed("seed-feeds.sql");
    await page.setViewportSize({ width, height });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") {
        errors.push(message.text());
      }
    });

    await page.goto("/app");
    await expect(page).toHaveURL(/\/app\/overview$/);
    const nav = page.getByRole("navigation", { name: "Dashboard" });
    const overview = nav.getByRole("link", { name: "Overview", exact: true });
    const settings = nav.getByRole("button", { name: "Settings" });
    const menu = page.getByRole("menu", { name: "Settings" });
    const items = menu.getByRole("menuitem");
    const feeds = menu.getByRole("menuitem", { name: "Feeds" });

    await expect(nav.getByRole("link")).toHaveCount(1);
    await expect(overview).toHaveAttribute("aria-current", "page");
    await expect(overview).toBeInViewport({ ratio: 1 });
    await expect(settings).toBeInViewport({ ratio: 1 });
    await expect(settings).toHaveAttribute("aria-expanded", "false");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await expect(page.getByRole("menuitem")).toHaveCount(0);

    await page.keyboard.press("Tab");
    await expect(overview).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(settings).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(feeds).toBeFocused();
    await expect(settings).toHaveAttribute("aria-expanded", "true");
    await expect(menu).toBeInViewport({ ratio: 1 });
    await expect(items).toHaveCount(3);
    for (const [i, [label, description, href]] of [
      ["Feeds", "Subscriptions and Feed health", "/app/feeds"],
      ["Summaries", "AI model, rules, and usage", "/app/summaries"],
      ["Access", "API Tokens and client setup", "/app/access"],
    ].entries()) {
      await expect(items.nth(i)).toHaveAccessibleName(label);
      await expect(items.nth(i)).toHaveAccessibleDescription(description);
      await expect(items.nth(i)).toHaveAttribute("href", href);
      await expect(items.nth(i)).toBeInViewport({ ratio: 1 });
    }
    await page.screenshot({ path: testInfo.outputPath("settings.png") });

    await page.keyboard.press("ArrowDown");
    await expect(
      menu.getByRole("menuitem", { name: "Summaries" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(settings).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await expect(feeds).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/app\/feeds$/);
    await expect(menu).toBeHidden();
    await expect(overview).not.toHaveAttribute("aria-current", "page");
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Feeds", level: 1 }),
    ).toBeVisible();
    await expect(menu).toBeHidden();

    await settings.click();
    await expect(feeds).toHaveAttribute("aria-current", "page");
    await page.getByText("My GReader", { exact: true }).click();
    await expect(menu).toBeHidden();
    await expect(page).toHaveURL(/\/app\/feeds$/);
    await expect(
      page.getByRole("button", { name: "Import OPML" }),
    ).toBeInViewport({ ratio: 1 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await page.screenshot({ path: testInfo.outputPath("feeds.png") });

    await page.getByRole("link", { name: "Alpha News" }).click();
    await expect(page).toHaveURL(/\/app\/feeds\/e2e-feed-active$/);
    await settings.click();
    await expect(feeds).toHaveAttribute("aria-current", "page");
    await menu.getByRole("menuitem", { name: "Summaries" }).click();
    await expect(page).toHaveURL(/\/app\/summaries$/);
    await expect(
      page.getByRole("heading", { name: "Summaries", level: 1 }),
    ).toBeVisible();

    await settings.click();
    await expect(
      menu.getByRole("menuitem", { name: "Summaries" }),
    ).toHaveAttribute("aria-current", "page");
    await menu.getByRole("menuitem", { name: "Access" }).click();
    await expect(page).toHaveURL(/\/app\/access$/);
    await expect(
      page.getByRole("heading", { name: "Access", level: 1 }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign out" })).toHaveAttribute(
      "href",
      "/auth/logout",
    );

    await settings.click();
    await expect(
      menu.getByRole("menuitem", { name: "Access" }),
    ).toHaveAttribute("aria-current", "page");
    await page.goBack();
    await expect(page).toHaveURL(/\/app\/summaries$/);
    await expect(menu).toBeHidden();

    await overview.click();
    await page
      .getByRole("link", { name: "View activity", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Activity", level: 1 }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "30 days" })).toBeInViewport({
      ratio: 1,
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await page.screenshot({ path: testInfo.outputPath("activity.png") });
    expect(errors).toEqual([]);
  });
}
