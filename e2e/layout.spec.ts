import { expect, test } from "@playwright/test";
import { expectNoBrowserErrors } from "./browser-errors";
import { seed } from "./seed";

test("navigates Settings by keyboard on a phone", async ({
  page,
}, testInfo) => {
  const width = 320;
  const height = 740;
  seed("seed-feeds.sql");
  await page.setViewportSize({ width, height });

  await page.goto("/app");
  await expect(page).toHaveURL(/\/app\/reader$/);
  const nav = page.getByRole("navigation", { name: "Dashboard" });
  const reader = nav.getByRole("link", { name: "Reader" });
  const overview = nav.getByRole("link", { name: "Overview", exact: true });
  const settings = nav.getByRole("button", { name: "Settings" });
  const menu = page.getByRole("menu", { name: "Settings" });
  const feeds = menu.getByRole("menuitem", { name: "Feeds" });

  await expect(nav.getByRole("link")).toHaveCount(2);
  await expect(reader).toHaveAttribute("aria-current", "page");
  await expect(overview).toBeInViewport({ ratio: 1 });
  await expect(settings).toBeInViewport({ ratio: 1 });
  await expect(settings).toHaveAttribute("aria-expanded", "false");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    width,
  );
  await expect(page.getByRole("menuitem")).toHaveCount(0);

  await page.keyboard.press("Tab");
  await expect(reader).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(overview).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(settings).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(feeds).toBeFocused();
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  await expect(menu).toBeInViewport({ ratio: 1 });
  await expect(menu.getByRole("menuitem")).toHaveCount(3);
  await expect(feeds).toHaveAccessibleDescription(/Subscriptions/);
  await page.screenshot({ path: testInfo.outputPath("settings.png") });

  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Summaries" })).toBeFocused();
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
  await expect(page.locator("[data-scene]")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Sign out" })).toHaveAttribute(
    "href",
    "/auth/logout",
  );

  await settings.click();
  await expect(menu.getByRole("menuitem", { name: "Access" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await page.goBack();
  await expect(page).toHaveURL(/\/app\/summaries$/);
  await expect(menu).toBeHidden();

  await overview.click();
  await expect(page).toHaveURL(/\/app\/overview$/);
  await expectNoBrowserErrors(page);
});
