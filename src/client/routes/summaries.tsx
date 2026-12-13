/** @jsxImportSource react */
import { useState } from "react";
import { useRouter } from "@tanstack/react-router";
import { promptBytes, summaryModels } from "../../shared/summary-settings";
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

function Settings({ settings }: { settings: SummarySettings }) {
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
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="min-w-0">
          Model
          <select name="model" className={field} defaultValue={settings.model}>
            {summaryModels.map((model) => (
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
        <Button disabled={pending}>Save settings</Button>
        <span role="status">{message}</span>
      </div>
    </form>
  );
}

function RuleEditor({ rule }: { rule?: SummaryRule }) {
  const [editing, setEditing] = useState(false);
  const { pending, message, save } = useSave();
  if (!editing) {
    return rule ? (
      <div className="flex flex-wrap items-center gap-3">
        <span className="break-all font-medium">{rule.hostname}</span>
        <Badge variant={rule.enabled ? "default" : "secondary"}>
          {rule.enabled ? "Enabled" : "Disabled"}
        </Badge>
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

export function SummariesPage({ data }: { data: SummaryConfiguration }) {
  return (
    <div className="space-y-5 text-sm">
      <h1 className="text-2xl font-semibold">Summaries</h1>
      <p>
        Only new Items qualify. Disabling summaries restores original content on
        the next Reader request. Changing prompts won’t regenerate past
        summaries.
      </p>
      <Card>
        <CardContent>
          <Settings settings={data.settings} />
        </CardContent>
      </Card>
      <Card>
        <CardContent className="space-y-4">
          <h2 className="text-lg font-semibold">Domain rules</h2>
          <p>
            Rules match the article hostname exactly, not its subdomains. When
            both switches are on, the Worker may fetch public articles from that
            host and send article text to Workers AI. The Item limit is not a
            spending cap.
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
    </div>
  );
}
