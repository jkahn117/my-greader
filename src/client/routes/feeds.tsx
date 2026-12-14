/** @jsxImportSource react */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps } from "react";
import { Link, useRouter } from "@tanstack/react-router";
import { Search, Upload } from "lucide-react";
import type {
  FeedsResponse,
  FeedListItem,
  ImportResponse,
} from "../../shared/dashboard-api";
import { ApiError, apiPostForm } from "../lib/api";
import { formatTime } from "../lib/time";
import { SyncButton } from "../components/sync-button";
import { PageHeading } from "../components/page-headings";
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

/**
 * Display state of a Subscription. Splits the API's single `deactivated`
 * status into deliberate manual pauses, automatic deactivation and legacy
 * deactivations whose reason was never recorded.
 */
type DisplayStatus =
  | "failing"
  | "auto_deactivated"
  | "legacy_deactivated"
  | "rate_limited"
  | "new"
  | "healthy"
  | "paused";

const STATUSES: Record<
  DisplayStatus,
  { label: string; tone?: ComponentProps<typeof StatusText>["tone"] }
> = {
  failing: { label: "Failing", tone: "destructive" },
  auto_deactivated: { label: "Auto-deactivated", tone: "destructive" },
  legacy_deactivated: { label: "Deactivated", tone: "destructive" },
  rate_limited: { label: "Rate limited", tone: "warning" },
  new: { label: "New" },
  healthy: { label: "Healthy" },
  paused: { label: "Paused" },
};

/** Severity rank — deteriorating Feeds sort first, deliberate pauses last. */
const RANK: Record<DisplayStatus, number> = {
  failing: 0,
  auto_deactivated: 1,
  legacy_deactivated: 2,
  rate_limited: 3,
  new: 4,
  healthy: 5,
  paused: 6,
};

const STATUS_OPTIONS: Array<[DisplayStatus | "deactivated" | "", string]> = [
  ["", "All statuses"],
  ["failing", "Failing"],
  ["rate_limited", "Rate limited"],
  ["deactivated", "Deactivated"],
  ["paused", "Manually paused"],
  ["new", "New"],
  ["healthy", "Healthy"],
];

/** Maps the API status + deactivation reason onto a labeled display state. */
function displayStatus(f: FeedListItem): DisplayStatus {
  if (f.status === "deactivated") {
    if (f.deactivatedReason === "manual") {
      return "paused";
    }

    if (f.deactivatedReason?.startsWith("automatic")) {
      return "auto_deactivated";
    }

    return "legacy_deactivated";
  }

  if (f.status === "active") {
    return "healthy";
  }

  return f.status;
}

/** Whether a row matches the status filter ("deactivated" spans auto + legacy). */
function matchesStatus(s: DisplayStatus, filter: string): boolean {
  if (filter === "") {
    return true;
  }

  if (filter === "deactivated") {
    return s === "auto_deactivated" || s === "legacy_deactivated";
  }

  return s === filter;
}

/** Next-eligibility cell text; deactivated Feeds are never scheduled. */
function nextEligibility(f: FeedListItem): string {
  if (f.deactivatedAt !== null && f.deactivatedAt !== undefined) {
    return "Not scheduled";
  }

  if (f.nextCheckAt === null || f.nextCheckAt === undefined) {
    return "Next cycle";
  }

  if (f.nextCheckAt <= Date.now()) {
    return "Eligible now";
  }

  return formatTime(f.nextCheckAt);
}

/** Older clients can leave invalid URLs; one must not hide the whole listing. */
function feedDomain(feedUrl: string): string {
  try {
    return new URL(feedUrl).hostname || "Invalid Feed URL";
  } catch {
    return "Invalid Feed URL";
  }
}

/** Missing older timestamps are unknown, not proof that a check never happened. */
function historyTime(timestamp: number | null): string {
  if (timestamp === null || timestamp === undefined) {
    return "Not recorded";
  }

  return formatTime(timestamp);
}

/** Secondary evidence line under a Feed title (reason and last error). */
function evidence(f: FeedListItem, s: DisplayStatus): Array<string> {
  const parts: Array<string> = [];

  if (s === "paused") {
    parts.push("Manually paused");
  }

  if (s === "legacy_deactivated") {
    parts.push("Deactivated before reason tracking — cause unknown");
  }

  if (s === "rate_limited") {
    parts.push("HTTP 429 on latest check");
  }

  if (f.lastError && s !== "healthy" && s !== "paused") {
    parts.push(f.lastError);
  }

  return parts;
}

export function FeedsPending() {
  return (
    <div className="space-y-6">
      <PageHeading title="Feeds" />
      <p role="status" className="sr-only">
        Loading subscriptions…
      </p>
      <div aria-hidden="true" className="space-y-3">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-10 w-full" />
        ))}
      </div>
    </div>
  );
}

export function FeedsError({ status }: { status?: number }) {
  const unauthorized = status === 401 || status === 403;

  return (
    <div className="space-y-6">
      <PageHeading title="Feeds" />
      <div role="alert" className="border-t py-6">
        <p className="text-sm font-medium text-destructive">
          {unauthorized ? "Not authorized" : "Failed to load feeds"}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          {unauthorized
            ? "Your session may have expired. Try reloading the page."
            : "The subscription list could not be loaded."}
        </p>
      </div>
    </div>
  );
}

/** Choosing an OPML file imports it immediately and refreshes the listing. */
function ImportOpml() {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!busy && notice) {
      buttonRef.current?.focus();
    }
  }, [busy, notice]);

  /** Submit the chosen file and refresh the Subscription list on success. */
  async function importFile(file: File) {
    setBusy(true);
    setNotice(null);

    try {
      const form = new FormData();
      form.set("opml", file);
      const res = await apiPostForm<ImportResponse>("/app/api/import", form);

      const parts = [
        `${res.imported} imported`,
        `${res.duplicates} duplicate${res.duplicates === 1 ? "" : "s"} skipped`,
      ];

      if (res.errors.length > 0) {
        parts.push(`${res.errors.length} failed (${res.errors.join(", ")})`);
      }

      setNotice(parts.join(" · "));
      await router.invalidate();
    } catch (error) {
      setNotice(
        `Import failed${error instanceof ApiError ? ` (${error.status})` : ""}.`,
      );
    } finally {
      if (fileRef.current) {
        fileRef.current.value = "";
      }

      setBusy(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <input
        ref={fileRef}
        type="file"
        accept=".opml,.xml,text/xml"
        aria-label="OPML file"
        className="sr-only"
        tabIndex={-1}
        onChange={(e) => {
          const file = e.target.files?.[0];

          if (file) {
            void importFile(file);
          }
        }}
      />
      <Button
        ref={buttonRef}
        disabled={busy}
        onClick={() => fileRef.current?.click()}
      >
        <Upload />
        {busy ? "Importing…" : "Import OPML"}
      </Button>
      {notice && (
        <p
          role="status"
          className="text-supporting wrap-anywhere text-muted-foreground"
        >
          {notice}
        </p>
      )}
    </div>
  );
}

/**
 * Feeds — the complete Subscription listing. Rows are sorted by severity so
 * deteriorating Feeds surface first; each row links to full Feed detail.
 */
export function FeedsPage({ data }: { data: FeedsResponse }) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [folder, setFolder] = useState("");

  const rows = useMemo(
    () =>
      data.feeds
        .map((feed) => ({ feed, status: displayStatus(feed) }))
        .sort(
          (a, b) =>
            RANK[a.status] - RANK[b.status] ||
            b.feed.consecutiveErrors - a.feed.consecutiveErrors ||
            (a.feed.title ?? a.feed.feedUrl).localeCompare(
              b.feed.title ?? b.feed.feedUrl,
            ),
        ),
    [data],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();

    return rows.filter(
      ({ feed: f, status: s }) =>
        (q === "" ||
          (f.title ?? "").toLowerCase().includes(q) ||
          f.feedUrl.toLowerCase().includes(q)) &&
        matchesStatus(s, status) &&
        (folder === "" || f.folder === folder),
    );
  }, [rows, query, status, folder]);

  const attention = rows.filter(
    (r) => RANK[r.status] <= RANK.rate_limited,
  ).length;

  const paused = rows.filter((r) => r.status === "paused").length;
  const filtering = query !== "" || status !== "" || folder !== "";

  const selectClass =
    "h-9 w-full min-w-0 rounded-md border border-input bg-card px-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";

  return (
    <div className="space-y-6">
      <PageHeading
        title="Feeds"
        description={
          <p>
            {data.feeds.length} subscription{data.feeds.length === 1 ? "" : "s"}{" "}
            · {attention} need{attention === 1 ? "s" : ""} attention
            {paused > 0 ? ` · ${paused} manually paused` : ""}
          </p>
        }
        action={
          <div className="flex flex-wrap items-start gap-2">
            <ImportOpml />
            <SyncButton variant="outline" />
          </div>
        }
      />

      <div className="space-y-2">
        <div
          role="search"
          aria-label="Subscriptions"
          className="grid grid-cols-2 gap-2 md:grid-cols-[2fr_1fr_1fr]"
        >
          <div className="relative col-span-2 min-w-0 md:col-span-1">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              placeholder="Search title or URL…"
              aria-label="Search subscriptions"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="bg-card pl-8"
            />
          </div>
          <select
            aria-label="Filter by status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            className={selectClass}
          >
            {STATUS_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by folder"
            value={folder}
            onChange={(e) => setFolder(e.target.value)}
            className={selectClass}
          >
            <option value="">All folders</option>
            {data.folders.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </div>
        {filtering && (
          <p className="text-supporting text-muted-foreground">
            Showing {filtered.length} of {data.feeds.length}
          </p>
        )}
      </div>

      {data.feeds.length === 0 ? (
        <div className="border-t py-6">
          <p className="text-sm font-medium">No subscriptions yet</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Import an OPML file or subscribe from your reader to get started.
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="border-t py-6">
          <p className="text-sm font-medium">
            No subscriptions match the current filters
          </p>
          <Button
            variant="link"
            size="sm"
            className="px-0"
            onClick={() => {
              setQuery("");
              setStatus("");
              setFolder("");
            }}
          >
            Clear filters
          </Button>
        </div>
      ) : (
        <Table variant="responsive" aria-label="Subscriptions">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-[32%]">Feed</TableHead>
              <TableHead className="w-[18%]">Status</TableHead>
              <TableHead className="w-[14%]">Last success</TableHead>
              <TableHead className="w-[14%]">Last new Item</TableHead>
              <TableHead className="w-[14%]">Next eligible</TableHead>
              <TableHead className="text-right" aria-label="Consecutive errors">
                Errors
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.map(({ feed: f, status: s }) => {
              const { label, tone } = STATUSES[s];
              const lines = evidence(f, s);
              const domain = feedDomain(f.feedUrl);

              return (
                <TableRow key={f.subscriptionId}>
                  <TableCell>
                    <Link
                      to="/feeds/$feedId"
                      params={{ feedId: f.feedId }}
                      className="rounded-sm font-semibold text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    >
                      {f.title ?? domain}
                    </Link>
                    <p className="mt-0.5 text-supporting text-muted-foreground">
                      {f.folder ? `${f.folder} · ${domain}` : domain}
                    </p>
                    {lines.length > 0 && (
                      <p className="mt-0.5 text-supporting text-muted-foreground">
                        {lines.join(" · ")}
                      </p>
                    )}
                  </TableCell>
                  <TableCell>
                    <StatusText tone={tone}>{label}</StatusText>
                  </TableCell>
                  <TableCell mobileLabel="Last success">
                    {historyTime(f.lastSuccessfulAt)}
                  </TableCell>
                  <TableCell mobileLabel="Last new Item">
                    {historyTime(f.lastNewItemAt)}
                  </TableCell>
                  <TableCell mobileLabel="Next eligible">
                    {nextEligibility(f)}
                  </TableCell>
                  <TableCell mobileLabel="Errors" className="md:text-right">
                    {f.consecutiveErrors}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
