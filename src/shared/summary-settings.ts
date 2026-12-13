export const promptBytes = 4000;

export type SummarySettings = {
  enabled: boolean;
  model: string;
  dailyLimit: number;
  defaultPrompt: string;
};

export type SummaryRule = {
  hostname: string;
  enabled: boolean;
  promptExtension: string;
};

export type SummaryActivity = {
  itemId: string;
  title: string | null;
  hostname: string;
  model: string | null;
  status: "pending" | "processing" | "completed" | "skipped" | "failed";
  time: number;
  diagnostic: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
};

/** Reject unknown provider routes before they can receive article text. */
export function summaryModels(value: string | undefined): Array<string> {
  const models = value?.split(",").map((model) => model.trim());
  if (
    !models?.every((model) =>
      /^(?:@cf\/[\w-]+\/|anthropic\/claude-)[\w.-]+$/.test(model),
    )
  ) {
    return [];
  }
  return [...new Set(models)];
}

/** Keep the saved preference intact when a deployment removes a model. */
export function selectedModel(
  models: Array<string>,
  saved: string,
): string | undefined {
  return models.includes(saved) ? saved : models[0];
}

export type SummaryConfiguration = {
  models: Array<string>;
  today: { used: number; completed: number; failed: number; skipped: number };
  activity: Array<SummaryActivity>;
  settings: SummarySettings;
  rules: Array<SummaryRule & { used: number }>;
};
