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

export type SummaryConfiguration = {
  settings: SummarySettings;
  rules: Array<SummaryRule>;
};
