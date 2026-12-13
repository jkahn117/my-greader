import {
  array,
  integer,
  literal,
  minValue,
  nullish,
  number,
  object,
  optional,
  pipe,
  safeParse,
  strictTuple,
  string,
} from "valibot";
import { summaryText } from "./summaries";

/** Raw JSON from the AI binding, validated by the selected response parser. */
export type ModelResponse = Awaited<ReturnType<Ai["run"]>>;

const tokens = optional(pipe(number(), integer(), minValue(0)));
const usage = object({
  usage: optional(object({ prompt_tokens: tokens, completion_tokens: tokens })),
});
const anthropicUsage = object({
  usage: optional(object({ input_tokens: tokens, output_tokens: tokens })),
});
const noTools = nullish(strictTuple([]));
const workersText = object({ response: string(), tool_calls: noTools });
const chatCompletion = object({
  choices: strictTuple([
    object({
      finish_reason: literal("stop"),
      message: object({
        role: literal("assistant"),
        content: string(),
        tool_calls: noTools,
      }),
    }),
  ]),
});
const anthropicMessage = object({
  role: literal("assistant"),
  stop_reason: literal("end_turn"),
  content: array(object({ type: literal("text"), text: string() })),
});

/** Bind the response parser to the request format, not a specific model version. */
export function modelRequest(
  model: string,
  instructions: string,
  article: string,
) {
  const user = { role: "user", content: article } as const;
  const max_tokens = 1024;
  if (model.startsWith("anthropic/")) {
    return {
      input: { system: instructions, messages: [user], max_tokens },
      read: readAnthropic,
    };
  }
  return {
    input: {
      messages: [{ role: "system", content: instructions }, user],
      max_tokens,
    },
    read: readWorkers,
  };
}

export type SummaryInput = ReturnType<typeof modelRequest>["input"];
export type SummaryResult = ReturnType<typeof readWorkers>;

/** Keep usage even when a partial answer or tool call cannot be published. */
function readAnthropic(value: unknown) {
  const result = safeParse(anthropicMessage, value);
  const reported = safeParse(anthropicUsage, value);
  return {
    text:
      result.success && reported.success
        ? summaryText(
            result.output.content.map((block) => block.text).join("\n\n"),
          )
        : null,
    usage:
      reported.success && reported.output.usage
        ? {
            prompt_tokens: reported.output.usage.input_tokens,
            completion_tokens: reported.output.usage.output_tokens,
          }
        : undefined,
  };
}

/** Workers AI models return either a text response or a chat completion. */
function readWorkers(value: unknown) {
  const reported = safeParse(usage, value);
  if (!reported.success) {
    return { text: null, usage: undefined };
  }
  const result = safeParse(workersText, value);
  if (result.success) {
    return {
      text: summaryText(result.output.response),
      usage: reported.output.usage,
    };
  }
  const chat = safeParse(chatCompletion, value);
  return {
    text: chat.success
      ? summaryText(chat.output.choices[0].message.content)
      : null,
    usage: reported.output.usage,
  };
}
