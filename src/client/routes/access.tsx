/** @jsxImportSource react */
import { useEffect, useRef, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import type {
  ApiTokenSummary,
  GenerateTokenResponse,
  TokensResponse,
} from "../../shared/dashboard-api";
import { ApiError, apiDelete, apiPost } from "../lib/api";
import { formatTime } from "../lib/time";
import { PageHeading, SectionHeading } from "../components/page-headings";
import { StatusText } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Skeleton } from "../components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";

export function AccessPending() {
  return (
    <div className="space-y-6">
      <PageHeading title="Access" />
      <p role="status" className="sr-only">
        Loading API Tokens…
      </p>
      <div aria-hidden="true" className="space-y-3">
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    </div>
  );
}

export function AccessError({ status }: { status?: number }) {
  const unauthorized = status === 401 || status === 403;

  return (
    <div className="space-y-6">
      <PageHeading title="Access" />
      <div role="alert" className="border-t py-6">
        <p className="text-sm font-medium text-destructive">
          {unauthorized ? "Not authorized" : "Failed to load API Tokens"}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          {unauthorized
            ? "Your session may have expired. Try reloading the page."
            : "Try reloading the page."}
        </p>
      </div>
    </div>
  );
}

/** Last use is only recorded hourly, so recent use is shown as a window. */
function lastUsedLabel(lastUsedAt: number | null, resolutionMinutes: number) {
  if (lastUsedAt === null || lastUsedAt === undefined) {
    return "Never";
  }

  if (Date.now() - lastUsedAt < resolutionMinutes * 60_000) {
    return "Within the last hour";
  }

  return formatTime(lastUsedAt);
}

/** Current and other compatible readers use the same connection settings. */
function ConnectionInstructions({
  connection,
}: Pick<TokensResponse, "connection">) {
  const rows = [
    ["Sync type", connection.mode],
    ["Server URL", connection.serverUrl],
    ["Username", connection.username],
    ["Password", "Use the API Token for this device."],
  ];

  return (
    <section
      aria-labelledby="connect-current"
      className="space-y-2 border-t pt-5"
    >
      <SectionHeading id="connect-current" title="Connect Current" />
      <p className="text-supporting text-muted-foreground">
        In Current, choose Settings → Sync → {connection.mode}. Other compatible
        readers use the same settings.
      </p>
      <dl className="divide-y border-t text-sm">
        {rows.map(([label, value]) => (
          <div
            key={label}
            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3"
          >
            <dt className="text-supporting text-muted-foreground">{label}</dt>
            <dd className="min-w-0 font-medium wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/**
 * One-time display of a freshly created token. The raw value lives only in
 * the page's component state, so a reload or navigation discards it.
 */
function TokenResult({
  rawToken,
  onDone,
}: {
  rawToken: string;
  onDone: () => void;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );

  const copyRef = useRef<HTMLButtonElement>(null);
  const codeRef = useRef<HTMLElement>(null);

  useEffect(() => {
    copyRef.current?.focus();
  }, []);

  /** Select the raw token for manual copy if the clipboard is unavailable. */
  async function copy() {
    try {
      await navigator.clipboard.writeText(rawToken);
      setCopyState("copied");
    } catch {
      // Clipboard API unavailable/denied — select the text for manual copy.
      const range = document.createRange();

      if (codeRef.current) {
        range.selectNodeContents(codeRef.current);
      }

      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      setCopyState("failed");
    }
  }

  return (
    <section
      aria-label="New API Token"
      className="space-y-3 rounded-lg border border-primary/30 bg-primary/5 p-4"
    >
      <p className="text-sm font-medium">
        Copy this API Token now. It will not be shown again.
      </p>
      <code
        ref={codeRef}
        data-testid="raw-token"
        className="block break-all rounded-md border border-border bg-card px-3 py-2 font-mono text-sm"
      >
        {rawToken}
      </code>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={copyRef}
          type="button"
          size="sm"
          onClick={() => {
            void copy();
          }}
        >
          {copyState === "copied" ? "Copied" : "Copy token"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="border-input"
          onClick={onDone}
        >
          Done
        </Button>
        <span role="status" className="text-sm text-muted-foreground">
          {copyState === "copied" && "Token copied to clipboard."}
          {copyState === "failed" &&
            "Copy failed. The token is selected so you can copy it manually."}
        </span>
      </div>
    </section>
  );
}

/** Inline named-creation form opened by the header's Create action. */
function CreateTokenForm({
  onCreated,
  onCancel,
}: {
  onCreated: (rawToken: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  /** Send the name to the API and hand off the one-time token to the page. */
  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);

    try {
      const res = await apiPost<GenerateTokenResponse>("/app/api/tokens", {
        name,
      });

      onCreated(res.rawToken);
    } catch (error_) {
      const status = error_ instanceof ApiError ? error_.status : undefined;
      setError(
        status === 400
          ? "Enter a token name (1–100 characters)."
          : `Token creation failed${status ? ` (${status})` : ""}. Try again.`,
      );
      inputRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={(event) => {
        void create(event);
      }}
      aria-label="Create API Token"
      className="space-y-2 rounded-lg border bg-muted/50 p-4"
    >
      <label htmlFor="token-name" className="text-sm font-medium">
        Token name
      </label>
      <p id="token-name-hint" className="text-xs text-muted-foreground">
        Name it after the client that will use it. Each token grants full
        read/write access to your Feeds.
      </p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          ref={inputRef}
          id="token-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Current on iPhone"
          maxLength={100}
          required
          aria-invalid={error ? true : undefined}
          aria-describedby={
            error ? "token-name-hint token-name-error" : "token-name-hint"
          }
          className="bg-card"
        />
        <div className="flex gap-2">
          <Button type="submit" disabled={busy}>
            Create
          </Button>
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
      {error && (
        <p
          id="token-name-error"
          role="alert"
          className="text-sm text-destructive"
        >
          {error}
        </p>
      )}
    </form>
  );
}

/** Token row with an inline confirmation step naming the affected token. */
function TokenRow({
  token,
  resolutionMinutes,
  onRevoked,
}: {
  token: ApiTokenSummary;
  resolutionMinutes: number;
  onRevoked: (token: ApiTokenSummary, error?: string) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const revokeRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const restoreFocusOnClose = useRef(false);

  useEffect(() => {
    if (confirming) {
      confirmRef.current?.focus();
    } else if (restoreFocusOnClose.current) {
      restoreFocusOnClose.current = false;
      revokeRef.current?.focus();
    }
  }, [confirming]);

  /** Revoke the named token only after the user confirms. */
  async function revoke() {
    setBusy(true);

    try {
      await apiDelete(`/app/api/tokens/${token.id}`);
      onRevoked(token);
    } catch (error) {
      onRevoked(
        token,
        `Revoking “${token.name}” failed` +
          `${error instanceof ApiError ? ` (${error.status})` : ""}.`,
      );
      // Restore focus after React remounts the Revoke control.
      restoreFocusOnClose.current = true;
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  const revoked = token.revokedAt !== null && token.revokedAt !== undefined;

  return (
    <TableRow>
      <TableCell className="font-semibold">{token.name}</TableCell>
      <TableCell mobileLabel="Last observed use">
        {lastUsedLabel(token.lastUsedAt, resolutionMinutes)}
      </TableCell>
      <TableCell>
        <StatusText>{revoked ? "Revoked" : "Active"}</StatusText>
        {revoked && (
          <p className="text-supporting text-muted-foreground">
            {formatTime(token.revokedAt)}
          </p>
        )}
      </TableCell>
      <TableCell className={confirming ? "max-md:col-span-2" : undefined}>
        {revoked && <span className="sr-only">No action</span>}
        {!revoked && !confirming && (
          <Button
            ref={revokeRef}
            size="sm"
            variant="outline"
            className="border-input text-destructive hover:text-destructive"
            aria-label={`Revoke ${token.name}`}
            onClick={() => setConfirming(true)}
          >
            Revoke
          </Button>
        )}
        {!revoked && confirming && (
          <div
            role="group"
            aria-label={`Confirm revoking ${token.name}`}
            className="flex flex-wrap items-center gap-2"
          >
            <span className="basis-full text-supporting text-muted-foreground">
              Revoke “{token.name}”? Clients using it lose access.
            </span>
            <Button
              ref={confirmRef}
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => {
                void revoke();
              }}
            >
              Confirm revoke
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                restoreFocusOnClose.current = true;
                setConfirming(false);
              }}
            >
              Cancel
            </Button>
          </div>
        )}
      </TableCell>
    </TableRow>
  );
}

/**
 * Access — compact named API Token management (create with one-time reveal,
 * coarse last use, revocation) with connection instructions secondary.
 */
export function AccessPage({ data }: { data: TokensResponse }) {
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const [rawToken, setRawToken] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const listRef = useRef<HTMLElement>(null);
  const createRef = useRef<HTMLButtonElement>(null);

  /** Announce the result and return focus to the list when the action disappears. */
  function handleRevoked(token: ApiTokenSummary, error?: string) {
    setNotice(error ?? `Revoked “${token.name}”.`);

    if (!error) {
      void router.invalidate();
      listRef.current?.focus();
    }
  }

  return (
    <div className="space-y-6">
      <PageHeading
        title="Access"
        description="Use a separate API Token for each reader."
        action={
          <Button
            ref={createRef}
            onClick={() => {
              setRawToken(null);
              setNotice(null);
              setCreating(true);
            }}
            aria-expanded={creating}
          >
            <Plus />
            Create API Token
          </Button>
        }
      />

      <section
        ref={listRef}
        tabIndex={-1}
        aria-labelledby="api-tokens"
        className="space-y-3 rounded-sm outline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <SectionHeading id="api-tokens" title="API Tokens" />
        {creating && (
          <CreateTokenForm
            onCreated={(raw) => {
              setCreating(false);
              setRawToken(raw);
              void router.invalidate();
            }}
            onCancel={() => {
              setCreating(false);
              createRef.current?.focus();
            }}
          />
        )}
        {rawToken && (
          <TokenResult
            key={rawToken}
            rawToken={rawToken}
            onDone={() => {
              setRawToken(null);
              createRef.current?.focus();
            }}
          />
        )}
        {notice && (
          <p
            role="status"
            className="text-sm wrap-anywhere text-muted-foreground"
          >
            {notice}
          </p>
        )}
        {data.tokens.length === 0 ? (
          <div className="border-t py-6">
            <p className="text-sm font-medium">No API Tokens yet</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Create one to connect Current or another GReader client.
            </p>
          </div>
        ) : (
          <Table variant="responsive" aria-labelledby="api-tokens">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-[35%]">Token name</TableHead>
                <TableHead className="w-[25%]">Last observed use</TableHead>
                <TableHead className="w-[18%]">State</TableHead>
                <TableHead>Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.tokens.map((t) => (
                <TokenRow
                  key={t.id}
                  token={t}
                  resolutionMinutes={data.lastUsedResolutionMinutes}
                  onRevoked={handleRevoked}
                />
              ))}
            </TableBody>
          </Table>
        )}
        <div className="space-y-1 text-supporting text-muted-foreground">
          <p>
            Last use updates at most once an hour. It does not show whether a
            client is connected.
          </p>
          <p>Raw API Tokens appear only at creation.</p>
        </div>
      </section>

      <ConnectionInstructions connection={data.connection} />
    </div>
  );
}
