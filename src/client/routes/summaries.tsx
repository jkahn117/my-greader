/** @jsxImportSource react */
import { useState } from "react";
import { useRouter } from "@tanstack/react-router";
import { promptBytes, selectedModel } from "../../shared/summary-settings";
import type {
  SummaryConfiguration,
  SummaryRule,
  SummarySettings,
} from "../../shared/summary-settings";
import { apiPost, ApiError } from "../lib/api";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Card, CardContent } from "../components/ui/card";
import { Badge } from "../components/ui/badge";

const field =
  "mt-1 block w-full rounded-md border border-input bg-background p-2 text-sm";

/** Keep validation feedback beside the form that was submitted. */
function useSave() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  async function save(
    value: SummarySettings | (SummaryRule & { previous: string | null }),
  ) {
    setPending(true);
    setMessage("");
    try {
      await apiPost<{ saved: true }>(
        "previous" in value ? "/app/api/summaries/rules" : "/app/api/summaries",
        value,
      );
      await router.invalidate();
      setMessage("Saved.");
      return true;
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      setMessage(
        status === 409
          ? "That hostname already exists or the rule has changed. Reload and try again."
          : status === 422
            ? `The combined prompt exceeds ${promptBytes} UTF-8 bytes.`
            : status === 400
              ? "Check the hostname, prompt length and settings."
              : "Could not save. Reload and try again.",
      );
      return false;
    } finally {
      setPending(false);
    }
  }
  return { pending, message, save };
}

function Settings({
  settings,
  models,
}: Pick<SummaryConfiguration, "settings" | "models">) {
  const model = selectedModel(models, settings.model);
  const { pending, message, save } = useSave();
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void save({
          enabled: data.has("enabled"),
          dailyLimit: Number(data.get("limit")),
          model: String(data.get("model")),
          defaultPrompt: String(data.get("prompt")),
        });
      }}
    >
      <label className="flex items-center gap-2 font-medium">
        <input
          type="checkbox"
          name="enabled"
          defaultChecked={settings.enabled}
        />
        Enable AI summaries
      </label>
      {!model ? (
        <p role="alert" className="text-destructive">
          Check AI_SUMMARY_MODELS. No valid model list is configured.
        </p>
      ) : (
        model !== settings.model && (
          <p role="alert" className="break-words text-destructive">
            The saved model {settings.model} is unavailable. Summaries now use{" "}
            {model}. Save settings to update your preference.
          </p>
        )
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="min-w-0">
          Model
          <select
            key={model}
            name="model"
            className={field}
            defaultValue={model}
            disabled={!model}
          >
            {models.map((model) => (
              <option key={model}>{model}</option>
            ))}
          </select>
        </label>
        <label>
          Daily Item limit (UTC)
          <Input
            className="mt-1"
            required
            type="number"
            min={0}
            name="limit"
            defaultValue={settings.dailyLimit}
          />
        </label>
      </div>
      <label className="block">
        Default prompt
        <textarea
          required
          className={field}
          name="prompt"
          rows={5}
          defaultValue={settings.defaultPrompt}
        />
      </label>
      <p className="text-muted-foreground">
        The default prompt and each extension together must fit within{" "}
        {promptBytes} UTF-8 bytes, including two separating newlines.
      </p>
      <div className="flex items-center gap-3">
        <Button disabled={pending || !model}>Save settings</Button>
        <span role="status">{message}</span>
      </div>
    </form>
  );
}

function RuleEditor({
  rule,
}: {
  rule?: SummaryConfiguration["rules"][number];
}) {
  const [editing, setEditing] = useState(false);
  const { pending, message, save } = useSave();
  if (!editing) {
    return rule ? (
      <div className="flex flex-wrap items-center gap-3">
        <span className="break-all font-medium">{rule.hostname}</span>
        <Badge variant={rule.enabled ? "default" : "secondary"}>
          {rule.enabled ? "Enabled" : "Disabled"}
        </Badge>
        <span className="text-muted-foreground">{rule.used} used today</span>
        <Button
          className="ml-auto"
          variant="outline"
          aria-label={`Edit ${rule.hostname}`}
          onClick={() => setEditing(true)}
        >
          Edit
        </Button>
      </div>
    ) : (
      <Button variant="outline" onClick={() => setEditing(true)}>
        Add domain
      </Button>
    );
  }
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void save({
          previous: rule?.hostname ?? null,
          hostname: String(data.get("hostname")),
          enabled: data.has("enabled"),
          promptExtension: String(data.get("extension")),
        }).then((ok) => {
          if (ok) {
            setEditing(false);
          }
        });
      }}
    >
      <label className="block">
        Exact hostname
        <Input
          required
          name="hostname"
          placeholder="blog.cloudflare.com"
          defaultValue={rule?.hostname}
        />
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" name="enabled" defaultChecked={rule?.enabled} />
        Enable rule
      </label>
      <label className="block">
        Prompt extension
        <textarea
          className={field}
          name="extension"
          rows={3}
          defaultValue={rule?.promptExtension}
        />
      </label>
      <div className="flex items-center gap-3">
        <Button disabled={pending}>Save rule</Button>
        <Button
          type="button"
          disabled={pending}
          variant="outline"
          onClick={() => setEditing(false)}
        >
          Cancel
        </Button>
      </div>
      <p role="status">{message}</p>
    </form>
  );
}

function RecentActivity({ activity }: Pick<SummaryConfiguration, "activity">) {
  const router = useRouter();
  return (
    <Card>
      <CardContent className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">Recent activity</h2>
          <Button variant="outline" onClick={() => void router.invalidate()}>
            Refresh
          </Button>
        </div>
        {!activity.length && <p>No summary jobs yet.</p>}
        <ul className="divide-y">
          {activity.map((job) => (
            <li key={job.itemId} className="space-y-1 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant={
                    job.status === "failed"
                      ? "destructive"
                      : job.status === "completed"
                        ? "default"
                        : "secondary"
                  }
                >
                  {job.status}
                </Badge>
                <span className="min-w-0 break-words font-medium">
                  {job.title || "Untitled Item"}
                </span>
                <time
                  className="ml-auto text-xs text-muted-foreground"
                  dateTime={new Date(job.time).toISOString()}
                >
                  {new Date(job.time)
                    .toISOString()
                    .slice(0, 16)
                    .replace("T", " ")}{" "}
                  UTC
                </time>
              </div>
              <p className="break-all text-xs text-muted-foreground">
                {job.hostname} · {job.model ?? "No inference attempted"}
                {job.promptTokens !== null && (
                  <> · {job.promptTokens} input tokens</>
                )}
                {job.completionTokens !== null && (
                  <> · {job.completionTokens} output tokens</>
                )}
              </p>
              {job.diagnostic && (
                <p className="break-words">{job.diagnostic}</p>
              )}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

export function SummariesPage({ data }: { data: SummaryConfiguration }) {
  const { today } = data;
  return (
    <div className="space-y-5 text-sm">
      <h1 className="text-2xl font-semibold">Summaries</h1>
      <Card>
        <CardContent className="space-y-3">
          <h2 className="text-lg font-semibold">Today (UTC)</h2>
          <div className="flex flex-wrap items-baseline gap-x-6 gap-y-2 tabular-nums">
            <strong className="text-xl">
              {today.used} of {data.settings.dailyLimit} used
            </strong>
            <span>{today.completed} completed</span>
            <span>{today.failed} failed</span>
            <span>{today.skipped} skipped</span>
          </div>
          <p className="text-muted-foreground">
            Usage counts Items reserved for inference today, including failed
            calls. Outcomes count jobs that finished today, even if reserved
            earlier.
          </p>
        </CardContent>
      </Card>
      <p>
        Only new Items qualify. Disabling summaries restores original content on
        the next Reader request. Changing prompts won’t regenerate past
        summaries.
      </p>
      <Card>
        <CardContent>
          <Settings settings={data.settings} models={data.models} />
        </CardContent>
      </Card>
      <Card>
        <CardContent className="space-y-4">
          <h2 className="text-lg font-semibold">Domain rules</h2>
          <p>
            Rules match the article hostname exactly, not its subdomains. When
            both switches are on, the Worker may fetch public articles from that
            host and send article text and prompts through Cloudflare AI Gateway
            to the selected model provider. The Item limit is not a spending
            cap.
          </p>
          <RuleEditor />
          {data.rules.map((rule) => (
            <div
              className="scroll-mt-32 border-t pt-4"
              key={rule.hostname}
              id={rule.hostname}
            >
              <RuleEditor rule={rule} />
            </div>
          ))}
        </CardContent>
      </Card>
      <RecentActivity activity={data.activity} />
    </div>
  );
}
