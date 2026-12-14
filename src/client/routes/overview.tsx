/** @jsxImportSource react */
import type {
  OverviewPanelsResponse,
  OverviewResponse,
} from "../../shared/dashboard-api";
import { OverviewHeading } from "../components/overview-heading";
import { OverviewPanels } from "../components/overview-panels";
import { Card, CardContent } from "../components/ui/card";
import { Skeleton } from "../components/ui/skeleton";

/** Keep the loading layout close to the height of the heading and totals. */
export function OverviewPending() {
  return (
    <div role="status" className="space-y-5">
      <span className="sr-only">Loading Overview</span>
      <Skeleton className="h-40 rounded-xl" />
      <Skeleton className="h-36 sm:h-16" />
    </div>
  );
}

/** Safe failure / unauthorized state for the overview route. */
export function OverviewError({ status }: { status?: number }) {
  const unauthorized = status === 401 || status === 403;

  return (
    <Card>
      <CardContent className="py-10 text-center">
        <p className="text-sm font-medium text-destructive">
          {unauthorized
            ? "You are not authorized to view the dashboard"
            : "Failed to load overview"}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          {unauthorized
            ? "Sign in through Cloudflare Access to continue."
            : "Try reloading the page."}
        </p>
      </CardContent>
    </Card>
  );
}

/** The summary and Sync remain available even if the panel request fails. */
export function OverviewPage({
  data,
  panels,
}: {
  data: OverviewResponse;
  panels: OverviewPanelsResponse | null;
}) {
  const metrics = [
    { label: "Feeds", value: data.feedCount },
    { label: "New items · 7d", value: data.newItemsLast7Days },
    { label: "Marked read · 7d", value: data.markedReadLast7Days },
    {
      label: "Need attention",
      value: data.attention.total,
      warning: data.attention.total > 0,
    },
  ];

  return (
    <div className="space-y-5">
      <OverviewHeading cycle={data.latestCycle} />
      <dl
        aria-label="Overview totals"
        aria-description="New and marked-read items cover the last 168 hours."
        className="grid grid-cols-2 gap-y-4 border-b pb-5 sm:grid-cols-4"
      >
        {metrics.map(({ label, value, warning }) => (
          <div
            key={label}
            className="even:border-l even:pl-4 sm:not-first:border-l sm:not-first:pl-5"
          >
            <dt className="text-supporting text-muted-foreground">{label}</dt>
            <dd className="mt-1 text-2xl font-semibold tracking-tight wrap-anywhere sm:text-[1.75rem] sm:leading-tight">
              <span className={warning ? "text-warning-foreground" : undefined}>
                {value.toLocaleString("en-US")}
              </span>
            </dd>
          </div>
        ))}
      </dl>
      <OverviewPanels data={panels} summary={data} />
    </div>
  );
}
