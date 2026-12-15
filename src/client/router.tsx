/** @jsxImportSource react */
import {
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
} from "@tanstack/react-router";
import type {
  FeedDetailResponse,
  FeedsResponse,
  OverviewPanelsResponse,
  OverviewResponse,
  ReaderResponse,
  ReadingResponse,
  TokensResponse,
} from "../shared/dashboard-api";
import { apiGet, ApiError } from "./lib/api";
import type { SummaryConfiguration } from "../shared/summary-settings";
import { SummariesPage } from "./routes/summaries";
import { ReaderPage } from "./routes/reader";
import { Shell } from "./components/shell";
import {
  OverviewError,
  OverviewPage,
  OverviewPending,
} from "./routes/overview";
import { FeedsError, FeedsPage, FeedsPending } from "./routes/feeds";
import {
  FeedDetailError,
  FeedDetailPage,
  FeedDetailPending,
} from "./routes/feed-detail";
import { AccessError, AccessPage, AccessPending } from "./routes/access";
import {
  parseReadingSearch,
  ReadingError,
  ReadingPage,
  ReadingPending,
} from "./routes/reading";

const rootRoute = createRootRoute({ component: Shell });

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: () => redirect({ to: "/reader", throw: true }),
});

const readerRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/reader",
  // Each visit starts a fresh list, including changes synced by native clients.
  gcTime: 0,
  loader: {
    staleReloadMode: "blocking",
    handler: () => apiGet<ReaderResponse>("/app/api/reader"),
  },
  pendingComponent: () => <p>Loading starred items…</p>,
  errorComponent: () => (
    <p role="alert">Could not load starred items. Reload to try again.</p>
  ),
  component: function Reader() {
    return <ReaderPage data={readerRoute.useLoaderData()} />;
  },
});

const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/overview",
  pendingComponent: OverviewPending,
  errorComponent: ({ error }) => (
    <OverviewError
      status={error instanceof ApiError ? error.status : undefined}
    />
  ),
  // Router invalidation refreshes both projections; panel failure preserves the summary.
  loader: async () => {
    const [summary, panels] = await Promise.all([
      apiGet<OverviewResponse>("/app/api/overview"),
      apiGet<OverviewPanelsResponse>("/app/api/overview/panels").catch(
        () => null,
      ),
    ]);

    return { summary, panels };
  },
  component: function Overview() {
    const data = overviewRoute.useLoaderData();

    return <OverviewPage data={data.summary} panels={data.panels} />;
  },
});

const feedsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/feeds",
  pendingComponent: FeedsPending,
  errorComponent: ({ error }) => (
    <FeedsError status={error instanceof ApiError ? error.status : undefined} />
  ),
  loader: () => apiGet<FeedsResponse>("/app/api/feeds"),
  component: function Feeds() {
    const data = feedsRoute.useLoaderData();

    return <FeedsPage data={data} />;
  },
});

const feedDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/feeds/$feedId",
  pendingComponent: FeedDetailPending,
  errorComponent: ({ error }) => (
    <FeedDetailError
      status={error instanceof ApiError ? error.status : undefined}
    />
  ),
  loader: ({ params }) =>
    apiGet<FeedDetailResponse>(`/app/api/feeds/${params.feedId}`),
  component: function FeedDetail() {
    const data = feedDetailRoute.useLoaderData();

    return <FeedDetailPage key={data.feedId} data={data} />;
  },
});

const readingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/reading",
  validateSearch: parseReadingSearch,
  loaderDeps: ({ search }) => ({ days: search.days }),
  pendingComponent: ReadingPending,
  errorComponent: ({ error }) => (
    <ReadingError
      status={error instanceof ApiError ? error.status : undefined}
    />
  ),
  loader: ({ deps }) =>
    apiGet<ReadingResponse>(`/app/api/reading?days=${deps.days}`),
  component: function Reading() {
    const data = readingRoute.useLoaderData();

    return <ReadingPage data={data} />;
  },
});

const summariesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/summaries",
  loader: () => apiGet<SummaryConfiguration>("/app/api/summaries"),
  pendingComponent: () => <p>Loading summary settings…</p>,
  errorComponent: () => (
    <p role="alert">Could not load summary settings. Reload to try again.</p>
  ),
  component: function Summaries() {
    return <SummariesPage data={summariesRoute.useLoaderData()} />;
  },
});

const accessRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/access",
  pendingComponent: AccessPending,
  errorComponent: ({ error }) => (
    <AccessError
      status={error instanceof ApiError ? error.status : undefined}
    />
  ),
  loader: () => apiGet<TokensResponse>("/app/api/tokens"),
  component: function Access() {
    const data = accessRoute.useLoaderData();

    return <AccessPage data={data} />;
  },
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  readerRoute,
  overviewRoute,
  feedsRoute,
  feedDetailRoute,
  readingRoute,
  summariesRoute,
  accessRoute,
]);

export const router = createRouter({ routeTree, basepath: "/app" });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
