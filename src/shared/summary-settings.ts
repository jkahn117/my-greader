// Only models with the Workers AI messages/response contract verified for this adapter.
export const summaryModels = [
  "@cf/meta/llama-3.1-8b-instruct-fp8",
  "@cf/meta/llama-3.2-3b-instruct",
] as const;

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

export type SummaryConfiguration = {
  today: { used: number; completed: number; failed: number; skipped: number };
  activity: Array<SummaryActivity>;
  settings: SummarySettings;
  rules: Array<SummaryRule & { used: number }>;
};
