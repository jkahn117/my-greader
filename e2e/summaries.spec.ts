import { expect, test } from "@playwright/test";
import { seed } from "./seed";

test("reports attempted usage separately from outcomes and shows diagnostics", async ({
  page,
}) => {
  seed("seed-feeds.sql");
  seed("seed-summaries.sql");
  await page.goto("/app/summaries");
  for (const label of [
    "Today (UTC)",
    "1 of 1 used",
    "1 completed",
    "1 failed",
    "1 skipped",
    "First Article",
    "Article HTTP 403",
    "Daily limit reached or summary settings changed",
  ]) {
    await expect(page.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(
    page.getByText(/31 input tokens.*4 output tokens/),
  ).toBeVisible();
});

test("configure summaries and follow an exact rule from Feed detail", async ({
  page,
}) => {
  seed("seed-feeds.sql");
  await page.goto("/app/feeds/e2e-feed-active");
  await expect(
    page.getByText("No domain rules match recent Items."),
  ).toBeVisible();
  await page.getByRole("link", { name: "Manage rules" }).press("Enter");
  await page.getByLabel("Enable AI summaries").press("Space");
  await page.getByLabel("Daily Item limit").fill("7");
  await page.getByLabel("Default prompt").fill("Explain the article.");
  await page.getByLabel("Model").selectOption({ index: 1 });
  await page.getByRole("button", { name: "Save settings" }).press("Enter");
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add domain" }).press("Enter");
  await page.getByLabel("Exact hostname").fill("ALPHA.example.com.");
  await page.getByLabel("Enable rule").press("Space");
  await page.getByLabel("Prompt extension").fill("Give one example.");
  await page.getByRole("button", { name: "Save rule" }).press("Enter");
  await expect(
    page.getByText("alpha.example.com", { exact: true }),
  ).toBeVisible();
  await page.goto("/app/feeds/e2e-feed-active");
  await page.getByRole("link", { name: "alpha.example.com" }).press("Enter");
  await expect(page).toHaveURL(/summaries#alpha.example.com$/);
  await expect(page.getByLabel("Daily Item limit")).toHaveValue("7");
  await expect(page.getByLabel("Model")).toHaveValue(
    "@cf/meta/llama-3.2-3b-instruct",
  );
  await page
    .getByRole("button", { name: "Edit alpha.example.com" })
    .press("Enter");
  await expect(page.getByLabel("Prompt extension")).toHaveValue(
    "Give one example.",
  );
  await page.getByLabel("Enable rule").press("Space");
  await page.getByRole("button", { name: "Save rule" }).press("Enter");
  await expect(page.getByText("Disabled", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText("Disabled", { exact: true })).toBeVisible();
});
