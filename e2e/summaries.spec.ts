import { expect, test } from "@playwright/test";
import type { SummaryConfiguration } from "../src/shared/summary-settings";
import { databaseId, localD1 } from "./local-d1";
import { seed } from "./seed";

for (const [size, width, height] of [
  ["desktop", 1280, 900],
  ["phone", 320, 740],
] as const) {
  test(`reviews UTC usage and refreshes job diagnostics on ${size}`, async ({
    page,
  }, testInfo) => {
    seed("seed-feeds.sql");
    seed("seed-summaries.sql");
    await page.setViewportSize({ width, height });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });

    await page.goto("/app/summaries");
    const today = page.getByRole("region", { name: "Today · UTC" });
    for (const label of [
      "1 of 3 used",
      "1 completed",
      "1 failed",
      "1 skipped",
    ]) {
      await expect(today.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(
      today.getByRole("progressbar", { name: "Daily Item limit usage" }),
    ).toHaveAttribute("aria-valuetext", "1 of 3 used");
    await expect(
      today.getByText(/Items reserved for inference today/),
    ).toBeVisible();
    await expect(
      today.getByText("The daily Item limit is not a spending cap."),
    ).toBeVisible();
    await expect(page.getByText(/through Cloudflare AI Gateway/)).toBeVisible();

    const activity = page.getByRole("button", { name: "Recent activity" });
    const add = page.getByRole("button", { name: "Add domain" });
    const edit = page.getByRole("button", { name: "Edit alpha.example.com" });
    await expect(activity).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText("First Article", { exact: true })).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Refresh", exact: true }),
    ).toBeHidden();
    await page.screenshot({
      path: testInfo.outputPath("summaries.png"),
      fullPage: true,
    });

    await add.press("Enter");
    await expect(page.getByLabel("Exact hostname")).toBeFocused();
    await page.getByRole("button", { name: "Cancel" }).press("Enter");
    await expect(add).toBeFocused();
    await expect(page.getByLabel("Exact hostname")).toBeHidden();
    await page.keyboard.press("Tab");
    await expect(edit).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(activity).toBeFocused();
    await page.keyboard.press("Space");
    await expect(activity).toHaveAttribute("aria-expanded", "true");
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    await page.keyboard.press("Tab");
    await expect(refresh).toBeFocused();

    for (const label of [
      "First Article",
      "Article HTTP 403",
      "Daily limit reached or summary settings changed",
    ]) {
      await expect(page.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(
      page.getByText(/31 input tokens.*4 output tokens/),
    ).toBeVisible();
    localD1([
      "raw",
      databaseId,
      "--sql=UPDATE item_summaries SET diagnostic='Fixture diagnostic after refresh' WHERE item_id='e2e-item-2'",
    ]);
    await page.keyboard.press("Enter");
    await expect(
      page.getByText("Fixture diagnostic after refresh"),
    ).toBeVisible();
    await expect(activity).toHaveAttribute("aria-expanded", "true");
    await page.screenshot({
      path: testInfo.outputPath("summaries-activity.png"),
      fullPage: true,
    });
    await activity.press("Enter");
    await expect(refresh).toBeHidden();

    await edit.press("Enter");
    await expect(page.getByLabel("Exact hostname")).toBeFocused();
    await page.screenshot({
      path: testInfo.outputPath("summaries-edit.png"),
      fullPage: true,
    });
    expect(
      await page.evaluate(() => {
        const viewport = document.documentElement.clientWidth;
        return (
          document.documentElement.scrollWidth === viewport &&
          [
            ...document.querySelectorAll(
              "main :is(button, input, select, textarea)",
            ),
          ].every((control) => {
            const box = control.getBoundingClientRect();
            return box.width === 0 || (box.left >= 0 && box.right <= viewport);
          })
        );
      }),
    ).toBe(true);
    await page.getByRole("button", { name: "Cancel" }).press("Enter");
    await expect(edit).toBeFocused();
    expect(errors).toEqual([]);
  });
}

test("saves defaults and validates, cancels, and edits exact-hostname rules", async ({
  page,
}) => {
  seed("seed-feeds.sql");
  await page.goto("/app/feeds/e2e-feed-active");
  await expect(
    page.getByText("No domain rules match recent Items."),
  ).toBeVisible();
  await page.getByRole("link", { name: "Manage rules" }).press("Enter");
  await expect(page.getByText("No domain rules yet.")).toBeVisible();
  const model = page.getByLabel("Model", { exact: true });
  await expect(model.getByRole("option")).toHaveCount(2);
  const claude = "anthropic/claude-haiku-4.5";
  await model.selectOption(claude);
  await page
    .getByRole("switch", { name: "Enable AI summaries" })
    .press("Space");
  const limit = page.getByRole("spinbutton", {
    name: "Daily Item limit · UTC",
  });
  await limit.fill("7");
  await page.getByLabel("Default prompt").fill("Explain the article.");
  await page.getByRole("button", { name: "Save settings" }).press("Enter");
  await expect(
    page.getByRole("status").filter({ hasText: /^Saved\.$/ }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Add domain" }).press("Enter");
  const hostname = page.getByLabel("Exact hostname");
  const saveRule = page.getByRole("button", { name: "Save rule", exact: true });
  const extension = page.getByLabel("Prompt extension");
  const enableRule = page.getByRole("switch", { name: "Enable rule" });
  await hostname.fill("https://alpha.example.com/path");
  await saveRule.press("Enter");
  await expect(
    page.getByRole("alert").filter({ hasText: "Enter an exact hostname" }),
  ).toBeVisible();
  await expect(hostname).toHaveValue("https://alpha.example.com/path");

  await hostname.fill("ALPHA.example.com.");
  await enableRule.press("Space");
  await extension.fill("é".repeat(2000));
  await saveRule.press("Enter");
  await expect(page.getByRole("alert")).toHaveText(
    "The combined prompt exceeds 4000 UTF-8 bytes.",
  );
  await extension.fill("Give one example.");
  await saveRule.press("Enter");
  await expect(
    page.getByRole("status").filter({ hasText: "Rule saved." }),
  ).toBeVisible();
  await expect(
    page.getByText("alpha.example.com", { exact: true }),
  ).toBeVisible();

  await page.goto("/app/feeds/e2e-feed-active");
  await page.getByRole("link", { name: "alpha.example.com" }).press("Enter");
  await expect(page).toHaveURL(/summaries#alpha.example.com$/);
  await expect(limit).toHaveValue("7");
  await expect(page.getByLabel("Default prompt")).toHaveValue(
    "Explain the article.",
  );
  await expect(model).toHaveValue(claude);
  await expect(
    page.getByRole("switch", { name: "Enable AI summaries" }),
  ).toBeChecked();

  const edit = page.getByRole("button", { name: "Edit alpha.example.com" });
  await edit.press("Enter");
  await expect(extension).toHaveValue("Give one example.");
  await hostname.fill("other.example.com");
  await extension.fill("Do not save this.");
  await enableRule.press("Space");
  await page.getByRole("button", { name: "Cancel" }).press("Enter");
  await expect(edit).toBeFocused();
  await edit.press("Enter");
  await expect(hostname).toHaveValue("alpha.example.com");
  await expect(extension).toHaveValue("Give one example.");
  await expect(enableRule).toBeChecked();
  await enableRule.press("Space");
  await extension.fill("Keep quoted figures.");
  await saveRule.press("Enter");
  await expect(page.getByText("Disabled", { exact: true })).toBeVisible();
  await expect(edit).toBeFocused();
  await page.reload();
  await expect(page.getByText("Disabled", { exact: true })).toBeVisible();
  await edit.press("Enter");
  await expect(extension).toHaveValue("Keep quoted figures.");
  await hostname.fill("Other.Example.com.");
  await saveRule.press("Enter");
  await expect(
    page.getByRole("button", { name: "Edit other.example.com" }),
  ).toBeFocused();
});

test("warns about unavailable models and blocks saving without a model", async ({
  page,
}) => {
  seed("seed-feeds.sql");
  let noModels = false;
  await page.route("**/app/api/summaries", async (route) => {
    const response = await route.fetch();
    const data: SummaryConfiguration = await response.json();
    data.settings.model = "@cf/meta/unavailable-model";
    if (noModels) data.models = [];
    await route.fulfill({ response, json: data });
  });
  await page.goto("/app/summaries");
  await expect(page.getByRole("alert")).toContainText(
    "The saved model @cf/meta/unavailable-model is unavailable.",
  );
  await expect(page.getByLabel("Model", { exact: true })).toHaveValue(
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  );
  await expect(
    page.getByRole("button", { name: "Save settings" }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Recent activity" }).press("Enter");
  await expect(page.getByText("No summary jobs yet.")).toBeVisible();
  noModels = true;
  await page.reload();
  await expect(page.getByRole("alert")).toHaveText(
    "Check AI_SUMMARY_MODELS. No valid model list is configured.",
  );
  await expect(page.getByLabel("Model", { exact: true })).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Save settings" }),
  ).toBeDisabled();
});
