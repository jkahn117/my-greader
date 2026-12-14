/** @jsxImportSource react */
import { useRef, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import { ChevronDown, Plus } from "lucide-react";
import { promptBytes, selectedModel } from "../../shared/summary-settings";
import type {
  SummaryConfiguration,
  SummaryRule,
  SummarySettings,
} from "../../shared/summary-settings";
import { apiPost, ApiError } from "../lib/api";
import { PageHeading, SectionHeading } from "../components/page-headings";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  FormField,
  NativeSelect,
  Switch,
  Textarea,
} from "../components/ui/form-field";
import { Badge } from "../components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "../components/ui/collapsible";

type Feedback = { type: "success" | "error"; text: string };

/** Send the existing settings and rule payloads and reload the saved configuration. */
function useSave() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  /** Rules carry the previous hostname. Wait for fresh loader data before closing the editor. */
  async function save(
    value: SummarySettings | (SummaryRule & { previous: string | null }),
  ) {
    const rule = "previous" in value;
    setPending(true);
    setFeedback(null);
    try {
      await apiPost<{ saved: true }>(
        rule ? "/app/api/summaries/rules" : "/app/api/summaries",
        value,
      );
      await router.invalidate({ sync: true });
      setFeedback({ type: "success", text: "Saved." });
      return true;
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      setFeedback({
        type: "error",
        text:
          status === 409
            ? "That hostname already exists or the rule has changed. Reload and try again."
            : status === 422
              ? `The combined prompt exceeds ${promptBytes} UTF-8 bytes.`
              : status === 400
                ? rule
                  ? "Enter an exact hostname without a URL or port. Check the prompt length."
                  : "Check the model, daily limit, and prompt."
                : "Could not save. Reload and try again.",
      });
      return false;
    } finally {
      setPending(false);
    }
  }
  return { pending, feedback, save, clearFeedback: () => setFeedback(null) };
}

/** Distinguish save results from validation errors for both form types. */
function SaveFeedback({ feedback }: { feedback: Feedback | null }) {
  return feedback?.type === "error" ? (
    <p role="alert" className="text-sm text-destructive">
      {feedback.text}
    </p>
  ) : (
    <p role="status" className="text-sm text-muted-foreground empty:hidden">
      {feedback?.text}
    </p>
  );
}

/** Show reservations against the saved limit and report terminal outcomes separately. */
function Today({
  today,
  limit,
}: {
  today: SummaryConfiguration["today"];
  limit: number;
}) {
  const usage = `${today.used} of ${limit} used`;
  const max = Math.max(1, limit);
  return (
    <section aria-labelledby="summary-today" className="space-y-2">
      <SectionHeading
        title="Today · UTC"
        id="summary-today"
        action={<strong>{usage}</strong>}
      />
      <progress
        aria-label="Daily Item limit usage"
        aria-valuetext={usage}
        value={Math.min(today.used, max)}
        max={max}
        className="block h-1.5 w-full appearance-none overflow-hidden rounded-full bg-border [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-border [&::-webkit-progress-value]:bg-primary"
      />
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
        <span>{today.completed} completed</span>
        <span
          className={
            today.failed > 0 ? "font-medium text-destructive" : undefined
          }
        >
          {today.failed} failed
        </span>
        <span>{today.skipped} skipped</span>
      </div>
      <p className="text-supporting text-muted-foreground">
        Usage counts Items reserved for inference today, including failed calls.
        Outcomes count jobs finished today, even if reserved earlier.
      </p>
      <p className="text-supporting text-warning-foreground">
        The daily Item limit is not a spending cap.
      </p>
    </section>
  );
}

/** Keep the configured model list and any fallback visible while editing defaults. */
function Settings({
  settings,
  models,
}: Pick<SummaryConfiguration, "settings" | "models">) {
  const model = selectedModel(models, settings.model);
  const { pending, feedback, save } = useSave();
  return (
    <section aria-labelledby="summary-defaults" className="border-t pt-5">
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
        <SectionHeading
          id="summary-defaults"
          title="Enable AI summaries"
          action={
            <Switch
              name="enabled"
              defaultChecked={settings.enabled}
              aria-labelledby="summary-defaults"
            />
          }
        />
        {!model ? (
          <p role="alert" className="text-sm text-destructive">
            Check AI_SUMMARY_MODELS. No valid model list is configured.
          </p>
        ) : (
          model !== settings.model && (
            <p
              role="alert"
              className="text-supporting wrap-anywhere text-warning-foreground"
            >
              The saved model {settings.model} is unavailable. Summaries now use{" "}
              {model}. Save settings to update your preference.
            </p>
          )
        )}
        <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
          <FormField label="Model">
            {(control) => (
              <NativeSelect
                {...control}
                key={model}
                name="model"
                defaultValue={model}
                disabled={!model}
                className="text-supporting"
              >
                {models.map((model) => (
                  <option key={model}>{model}</option>
                ))}
              </NativeSelect>
            )}
          </FormField>
          <FormField label="Daily Item limit · UTC">
            {(control) => (
              <Input
                {...control}
                required
                type="number"
                min={0}
                name="limit"
                defaultValue={settings.dailyLimit}
              />
            )}
          </FormField>
        </div>
        <FormField
          label="Default prompt"
          description={`The default prompt and each extension together must fit within ${promptBytes} UTF-8 bytes, including two separating newlines.`}
        >
          {(control) => (
            <Textarea
              {...control}
              required
              name="prompt"
              rows={3}
              defaultValue={settings.defaultPrompt}
            />
          )}
        </FormField>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-2xl text-supporting text-muted-foreground">
            Only new Items qualify. Prompt changes don’t regenerate past
            summaries. Disabling summaries restores original content on the next
            Reader request.
          </p>
          <Button disabled={pending || !model}>
            {pending ? "Saving…" : "Save settings"}
          </Button>
        </div>
        <SaveFeedback feedback={feedback} />
      </form>
    </section>
  );
}

// Focus on mount, not when validation or saving rerenders the editor.
function focusHostname(node: HTMLInputElement | null) {
  node?.focus();
}

/** Keep an add or edit draft inline and return focus to the action on cancel. */
function RuleEditor({
  rule,
  onSaved,
}: {
  rule?: SummaryConfiguration["rules"][number];
  onSaved: (renamed?: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { pending, feedback, save, clearFeedback } = useSave();
  const trigger = (
    <Button
      ref={triggerRef}
      id={rule ? `edit:${rule.hostname}` : undefined}
      size="sm"
      type="button"
      variant={rule ? "link" : "outline"}
      aria-label={rule ? `Edit ${rule.hostname}` : undefined}
      aria-expanded={editing}
      onClick={() => {
        if (!pending) {
          clearFeedback();
          setEditing(!editing);
        }
      }}
    >
      {rule ? (
        "Edit"
      ) : (
        <>
          <Plus aria-hidden="true" /> Add domain
        </>
      )}
    </Button>
  );

  function close() {
    setEditing(false);
    triggerRef.current?.focus();
  }

  return (
    <>
      {rule ? (
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <span className="col-span-2 font-semibold wrap-anywhere sm:col-span-1">
            {rule.hostname}
          </span>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Badge variant={rule.enabled ? "outline" : "secondary"}>
              {rule.enabled ? "Enabled" : "Disabled"}
            </Badge>
            <span className="text-supporting text-muted-foreground">
              {rule.used} used today
            </span>
          </div>
          {trigger}
        </div>
      ) : (
        <>
          <SectionHeading
            id="summary-rules"
            title="Domain rules"
            action={trigger}
          />
          <p className="text-supporting text-muted-foreground">
            Rules match the article hostname exactly, not its subdomains. When
            both switches are on, the Worker may fetch public articles from that
            host and send their text and prompts through Cloudflare AI Gateway
            to the selected model provider.
          </p>
        </>
      )}
      {editing && (
        <form
          className="my-3 space-y-3 rounded-md border bg-card p-3 sm:p-4"
          aria-label={
            rule ? `Edit rule for ${rule.hostname}` : "Add domain rule"
          }
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const hostname = String(data.get("hostname"));
            void save({
              previous: rule?.hostname ?? null,
              hostname,
              enabled: data.has("enabled"),
              promptExtension: String(data.get("extension")),
            }).then((ok) => {
              if (ok) {
                close();
                onSaved(
                  rule && rule.hostname !== hostname ? hostname : undefined,
                );
              }
            });
          }}
        >
          <div className="grid gap-3 sm:grid-cols-[2fr_1fr] sm:items-end">
            <FormField label="Exact hostname">
              {(control) => (
                <Input
                  {...control}
                  required
                  ref={focusHostname}
                  name="hostname"
                  placeholder="blog.cloudflare.com"
                  defaultValue={rule?.hostname}
                />
              )}
            </FormField>
            <label className="flex w-fit cursor-pointer items-center gap-3 py-2 text-sm font-medium">
              <Switch name="enabled" defaultChecked={rule?.enabled} />
              Enable rule
            </label>
          </div>
          <FormField
            label="Prompt extension"
            description="Optional. Add instructions after the default prompt for this hostname."
          >
            {(control) => (
              <Textarea
                {...control}
                name="extension"
                rows={3}
                defaultValue={rule?.promptExtension}
              />
            )}
          </FormField>
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={pending}>
              {pending ? "Saving…" : "Save rule"}
            </Button>
            <Button
              type="button"
              disabled={pending}
              variant="outline"
              onClick={close}
            >
              Cancel
            </Button>
          </div>
          {feedback?.type === "error" && <SaveFeedback feedback={feedback} />}
        </form>
      )}
    </>
  );
}

/** Keep each rule keyed by hostname so Feed detail links still land at their rule. */
function DomainRules({ rules }: Pick<SummaryConfiguration, "rules">) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  /** A rename replaces the old editor. Focus the saved row after the loader refreshes. */
  function onSaved(hostname?: string) {
    setFeedback({ type: "success", text: "Rule saved." });
    if (!hostname) {
      return;
    }
    const saved = hostname.trim().toLowerCase().replace(/\.$/, "");
    document.getElementById(`edit:${saved}`)?.focus();
  }
  return (
    <section
      aria-labelledby="summary-rules"
      className="space-y-2 border-t pt-5"
    >
      <RuleEditor onSaved={onSaved} />
      {rules.length > 0 ? (
        <ul className="divide-y border-t">
          {rules.map((rule) => (
            <li className="scroll-mt-32" key={rule.hostname} id={rule.hostname}>
              <RuleEditor rule={rule} onSaved={onSaved} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="py-2 text-sm text-muted-foreground">
          No domain rules yet.
        </p>
      )}
      <SaveFeedback feedback={feedback} />
    </section>
  );
}

/** Keep routine job details collapsed without hiding UTC outcomes or failure counts. */
function RecentActivity({ activity }: Pick<SummaryConfiguration, "activity">) {
  const router = useRouter();
  const [refreshing, setRefreshing] = useState(false);
  return (
    <Collapsible className="border-t">
      <h2>
        <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 rounded-sm py-4 text-section-title font-semibold tracking-tight">
          Recent activity
          <ChevronDown
            aria-hidden="true"
            className="size-4 group-data-[state=open]:rotate-180"
          />
        </CollapsibleTrigger>
      </h2>
      <CollapsibleContent className="space-y-2 pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-supporting text-muted-foreground">
            Latest summary jobs and diagnostics.
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={refreshing}
            onClick={() => {
              setRefreshing(true);
              void router.invalidate({ sync: true }).finally(() => {
                setRefreshing(false);
              });
            }}
          >
            {refreshing ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
        {!activity.length && (
          <p className="text-sm text-muted-foreground">No summary jobs yet.</p>
        )}
        <ul className="divide-y">
          {activity.map((job) => {
            const timestamp = new Date(job.time).toISOString();
            return (
              <li key={job.itemId} className="space-y-1 py-3">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <Badge
                    variant={
                      job.status === "failed"
                        ? "destructive"
                        : job.status === "completed"
                          ? "outline"
                          : "secondary"
                    }
                  >
                    {job.status}
                  </Badge>
                  <span className="min-w-0 font-medium wrap-anywhere">
                    {job.title || "Untitled Item"}
                  </span>
                  <time
                    className="text-supporting text-muted-foreground sm:ml-auto"
                    dateTime={timestamp}
                  >
                    {timestamp.slice(0, 16).replace("T", " ")} UTC
                  </time>
                </div>
                <p className="text-supporting wrap-anywhere text-muted-foreground">
                  {job.hostname} · {job.model ?? "No inference attempted"}
                  {job.promptTokens !== null && (
                    <> · {job.promptTokens} input tokens</>
                  )}
                  {job.completionTokens !== null && (
                    <> · {job.completionTokens} output tokens</>
                  )}
                </p>
                {job.diagnostic && (
                  <p className="wrap-anywhere">{job.diagnostic}</p>
                )}
              </li>
            );
          })}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Compose the summary dashboard from the existing settings loader. */
export function SummariesPage({ data }: { data: SummaryConfiguration }) {
  return (
    <div className="space-y-5 text-sm">
      <PageHeading
        title="Summaries"
        description="Generate summaries for new Items from selected domains."
      />
      <Today today={data.today} limit={data.settings.dailyLimit} />
      <Settings settings={data.settings} models={data.models} />
      <DomainRules rules={data.rules} />
      <RecentActivity activity={data.activity} />
    </div>
  );
}
