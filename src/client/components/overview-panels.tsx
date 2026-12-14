/** @jsxImportSource react */
import { Link } from "@tanstack/react-router";
import { ChevronDown, ChevronRight } from "lucide-react";
import type {
  AttentionFeed,
  CycleData,
  OverviewPanelsResponse,
  OverviewResponse,
  ReadingPanelData,
} from "../../shared/dashboard-api";
import { formatTime } from "../lib/time";
import { SectionHeading } from "./page-headings";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";

const actionStyle =
  "text-sm font-medium text-primary underline-offset-4 hover:underline";

/** Use the server's calendar days, not the landscape's local date. */
function ReadingChart({
  reading,
  timezone,
}: {
  reading: ReadingPanelData;
  timezone: string;
}) {
  const { daily, windowDays } = reading;
  const lastDate = daily.at(-1)?.date;
  const partialDay = lastDate
    ? new Date(`${lastDate}T12:00:00`).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
      })
    : null;
  const max = Math.max(1, ...daily.map((day) => day.count));

  return (
    <figure>
      <ol
        aria-label="Items marked read per day"
        className="mt-4 grid h-36 grid-cols-7 items-end text-center text-xs font-medium text-muted-foreground"
      >
        {daily.map(({ date, count }) => {
          const partial = date === lastDate;
          const weekday = new Date(`${date}T12:00:00`).toLocaleDateString(
            "en-US",
            { weekday: "short" },
          );
          return (
            <li key={date} className="flex flex-col-reverse items-center gap-1">
              <time dateTime={date} title={date}>
                <span aria-hidden="true">{weekday}</span>
                <span className="sr-only">
                  {date}
                  {partial && ", partial"}:{" "}
                </span>
              </time>
              <span
                aria-hidden="true"
                className={
                  partial
                    ? "w-6 rounded-t bg-[repeating-linear-gradient(-45deg,var(--color-reading)_0_3px,transparent_3px_5px)] opacity-60 sm:w-8"
                    : "w-6 rounded-t bg-linear-to-b from-reading/80 to-reading sm:w-8"
                }
                style={{ height: `${(count / max) * 96}px` }}
              />
              <span className="max-w-full wrap-anywhere">{count}</span>
            </li>
          );
        })}
      </ol>
      <figcaption className="mt-3 text-supporting text-muted-foreground">
        Read marks synced over {windowDays} calendar days in {timezone}
        {partialDay && ` · ${partialDay} is partial`}
      </figcaption>
    </figure>
  );
}

/** Pair the daily receipts with the most-read Feeds in that reporting window. */
function ReadingActivity({
  reading,
  timezone,
}: {
  reading: ReadingPanelData | undefined;
  timezone: string;
}) {
  return (
    <div className="grid gap-6 pb-6 md:grid-cols-[1.55fr_1fr] md:gap-7">
      <section aria-labelledby="daily-reading">
        <SectionHeading
          id="daily-reading"
          title="Daily reading"
          action={
            <Link to="/reading" search={{ days: 7 }} className={actionStyle}>
              View activity <span aria-hidden="true">→</span>
            </Link>
          }
        />
        {reading ? (
          <ReadingChart reading={reading} timezone={timezone} />
        ) : (
          <p className="mt-3 text-sm text-muted-foreground" role="alert">
            Overview panels could not be loaded. The summary above is still
            available. Use Sync now to refresh.
          </p>
        )}
      </section>
      {reading && (
        <section aria-labelledby="most-read" className="md:border-l md:pl-6">
          <SectionHeading
            id="most-read"
            title={`Most read · ${reading.windowDays} days`}
          />
          {reading.topFeeds.length > 0 ? (
            <ol className="mt-3 space-y-3 text-sm md:mt-5 md:space-y-5">
              {reading.topFeeds.slice(0, 3).map((feed) => (
                <li key={feed.feedId}>
                  <Link
                    to="/feeds/$feedId"
                    params={{ feedId: feed.feedId }}
                    className="flex justify-between gap-4 underline-offset-4 hover:text-primary hover:underline"
                  >
                    <span className="wrap-anywhere">
                      {feed.title ?? feed.feedId}
                    </span>
                    <span className="font-semibold">{feed.count}</span>
                  </Link>
                </li>
              ))}
            </ol>
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">
              Nothing marked read in this window.
            </p>
          )}
        </section>
      )}
    </div>
  );
}

const attentionLabels = {
  rate_limited: "Rate limited",
  failing: "Failing",
  auto_deactivated: "Auto-deactivated",
};

/** Keep the entire diagnostic row clickable, including long error messages. */
function AttentionRow({ feed }: { feed: AttentionFeed }) {
  const tone =
    feed.kind === "rate_limited"
      ? "text-warning-foreground"
      : "text-destructive";
  return (
    <li>
      <Link
        to="/feeds/$feedId"
        params={{ feedId: feed.feedId }}
        className="group grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1 py-3 wrap-anywhere md:grid-cols-[1fr_1.25fr_auto]"
      >
        <span className="text-sm font-semibold underline-offset-4 group-hover:underline">
          {feed.title ?? feed.feedId}
        </span>
        <span className={`col-start-1 text-supporting md:col-start-2 ${tone}`}>
          <span
            aria-hidden="true"
            className="mr-2 inline-block size-1.5 rounded-full bg-current align-middle"
          />
          {attentionLabels[feed.kind]} · {feed.detail}
        </span>
        <ChevronRight
          aria-hidden="true"
          className="col-start-2 row-span-2 row-start-1 size-4 text-muted-foreground md:col-start-3 md:row-span-1"
        />
      </Link>
    </li>
  );
}

/** The list is capped, so use the summary for full counts even when panels fail. */
function attentionBreakdown(attention: OverviewResponse["attention"]) {
  return [
    attention.rateLimited && `${attention.rateLimited} rate limited`,
    attention.failing && `${attention.failing} failing`,
    attention.autoDeactivated &&
      `${attention.autoDeactivated} auto-deactivated`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Include the lifecycle and checked count alongside per-Feed outcomes. */
function cycleLabel(cycle: CycleData): string {
  switch (cycle.state) {
    case "unknown":
      return "Last Cycle Run has no lifecycle information";
    case "running":
      return "A Cycle Run is in progress";
    case "completed":
      return `Last Cycle Run completed ${formatTime(cycle.ranAt)} · ${cycle.checkedFeeds} ${cycle.checkedFeeds === 1 ? "feed" : "feeds"} checked`;
    case "empty":
      return `Last Cycle Run ${formatTime(cycle.ranAt)} checked nothing`;
    default:
      return "No Cycle Runs recorded yet";
  }
}

/** Optional Analytics Engine data can be unavailable independently of D1. */
function IngestTrend({
  analytics,
}: {
  analytics: OverviewPanelsResponse["analyticsEngine"];
}) {
  const trend =
    analytics.status === "ok" ? analytics.trend30d.slice().reverse() : [];
  const max = Math.max(1, ...trend.map((day) => day.newArticles));
  return (
    <div className="space-y-2">
      <p className="font-medium">30-day ingest (Analytics Engine)</p>
      {trend.length ? (
        <div className="flex h-12 items-end gap-0.5">
          {trend.map(({ day, newArticles }) => (
            <div
              key={day}
              title={`${day}: ${newArticles}`}
              className="flex-1 rounded-t bg-primary/70"
              style={{ height: `${Math.max(4, (newArticles / max) * 100)}%` }}
            >
              <span className="sr-only">
                {day}: {newArticles}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p>
          Analytics Engine data unavailable. The other panels are unaffected.
        </p>
      )}
    </div>
  );
}

/** Routine diagnostics stay out of the way until the user opens Feed health. */
function HealthDetails({ data }: { data: OverviewPanelsResponse }) {
  const healthRows: Array<[string, number, string?]> = [
    ["Unchanged / not modified", data.feedHealth.empty],
    ["New Items", data.feedHealth.successful, "text-primary"],
    ["Rate limited", data.feedHealth.rateLimited, "text-warning-foreground"],
    ["Failed", data.feedHealth.failed, "text-destructive"],
    ["Skipped (deliberate)", data.feedHealth.skipped],
    ["Check running", data.feedHealth.running],
    ["No recorded activity", data.feedHealth.missing],
  ];

  return (
    <div className="grid gap-6 md:grid-cols-2">
      <div>
        <p className="mb-2 font-medium">Latest check per subscribed Feed</p>
        <ul className="space-y-1">
          {healthRows.map(([label, count, tone]) => (
            <li
              key={label}
              className={`flex justify-between gap-4 ${tone ?? ""}`}
            >
              <span>{label}</span>
              <span className="font-medium">{count}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="space-y-4">
        <p>{cycleLabel(data.cycle)}</p>
        <IngestTrend analytics={data.analyticsEngine} />
      </div>
    </div>
  );
}

/** Keep the summary's counts and navigation available during a partial failure. */
export function OverviewPanels({
  data,
  summary,
}: {
  data: OverviewPanelsResponse | null;
  summary: OverviewResponse;
}) {
  const paused = data?.manuallyPaused ?? summary.attention.manuallyPaused;
  const breakdown = attentionBreakdown(summary.attention);
  return (
    <div className="divide-y">
      <ReadingActivity reading={data?.reading} timezone={summary.timezone} />
      <section aria-labelledby="needs-attention" className="pt-5">
        <SectionHeading
          id="needs-attention"
          title="Needs attention"
          action={
            <Link to="/feeds" className={actionStyle}>
              All feeds <span aria-hidden="true">→</span>
            </Link>
          }
        />
        {data && data.needsAttention.length > 0 ? (
          <ul className="divide-y">
            {data.needsAttention.map((feed) => (
              <AttentionRow key={feed.feedId} feed={feed} />
            ))}
          </ul>
        ) : (
          <p className="py-3 text-sm text-muted-foreground">
            {breakdown || "Nothing needs attention right now."}
          </p>
        )}
        {paused > 0 && (
          <p className="pb-3 text-supporting text-muted-foreground">
            {paused} Feed{paused === 1 ? " is" : "s are"} manually paused, not
            counted as a failure.
          </p>
        )}
      </section>
      <Collapsible>
        <CollapsibleTrigger className="group flex w-full items-center gap-3 py-4 text-left text-sm font-semibold">
          Feed health
          <span className="ml-auto text-right text-supporting font-normal text-muted-foreground">
            {summary.activeFeedCount} active · {summary.deactivatedFeedCount}{" "}
            deactivated
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-4 shrink-0 group-aria-expanded:rotate-180"
          />
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-3 text-supporting text-muted-foreground">
          {breakdown && <p>{breakdown}</p>}
          {data ? (
            <HealthDetails data={data} />
          ) : (
            <p>{cycleLabel(summary.latestCycle)}</p>
          )}
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
