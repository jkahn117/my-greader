import { expect, type Page } from "@playwright/test";

/** Check successful dashboard flows, excluding tests that deliberately fail requests. */
export async function expectNoBrowserErrors(page: Page) {
  expect(await page.pageErrors()).toEqual([]);
  const messages = await page.consoleMessages();
  expect(
    messages.filter((m) => m.type() === "error").map((m) => m.text()),
  ).toEqual([]);
}
