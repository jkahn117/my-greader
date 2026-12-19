/** @jsxImportSource react */
import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowUpRight, Star } from "lucide-react";
import type { ReaderResponse } from "../../shared/dashboard-api";
import { ReaderContent, webLink } from "../components/reader-content";
import { Button } from "../components/ui/button";
import { apiGet, apiPost } from "../lib/api";
import { cn } from "../lib/utils";

const shortDate = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

/** The list stays mounted so returning from the phone's article view preserves its position. */
export function ReaderPage({ data }: { data: ReaderResponse }) {
  const [{ items, continuation }, setPage] = useState(data);
  const [index, setIndex] = useState(0);
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"list" | "next" | "save">();
  const heading = useRef<HTMLHeadingElement>(null);
  const selection = useRef<HTMLButtonElement>(null);
  const item = items[index];
  const original = webLink(item?.url);

  // Move focus only on navigation, never when saving or appending older Items.
  useLayoutEffect(() => {
    if (reading) {
      selection.current?.scrollIntoView({ block: "nearest" });
      heading.current?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  }, [index, reading]);

  /** Next can cross a page boundary without changing the current Item on failure. */
  async function loadOlder(advance: boolean) {
    if (!continuation) {
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const page = await apiGet<ReaderResponse>(
        `/app/api/reader?continuation=${encodeURIComponent(continuation)}`,
      );
      setPage({
        items: [...items, ...page.items],
        continuation: page.continuation,
      });
      if (advance && page.items.length) {
        select(items.length);
      }
    } catch {
      setError(advance ? "next" : "list");
    } finally {
      setBusy(false);
    }
  }

  function select(next: number) {
    setError(undefined);
    setIndex(next);
    setReading(true);
  }

  /** Only an explicit, confirmed write changes the row and article controls. */
  async function toggleRead() {
    setBusy(true);
    setError(undefined);
    try {
      const { isRead } = await apiPost<{ isRead: boolean }>(
        "/app/api/reader/read",
        {
          itemId: item.id,
          isRead: !item.isRead,
        },
      );
      setPage({ items: items.with(index, { ...item, isRead }), continuation });
    } catch {
      setError("save");
    } finally {
      setBusy(false);
    }
  }

  if (!item) {
    return (
      <section>
        <h1 className="text-page-title font-bold tracking-tight">Starred</h1>
        <p className="mt-2 text-muted-foreground">
          Star an article in Current and sync to read it here.
        </p>
      </section>
    );
  }

  const next = items[index + 1];
  return (
    <div className="grid items-start gap-6 md:grid-cols-[30%_minmax(0,1fr)]">
      <aside
        aria-label="Starred items"
        className={cn("min-w-0 md:sticky md:top-4", reading && "max-md:hidden")}
      >
        <h2 className="mb-3 flex items-center gap-2 text-section-title font-semibold">
          <Star aria-hidden className="size-4 fill-current text-reading" />{" "}
          Starred
        </h2>
        <div className="max-h-[calc(100dvh-10rem)] overflow-y-auto">
          {items.map((row, i) => (
            <button
              key={row.id}
              ref={i === index ? selection : undefined}
              type="button"
              disabled={busy}
              aria-current={i === index || undefined}
              onClick={() => select(i)}
              className="group block w-full border-t border-l-3 border-l-transparent px-3 py-4 text-left text-sm wrap-anywhere hover:bg-accent focus-visible:-outline-offset-2 aria-[current=true]:rounded-r-lg aria-[current=true]:border-l-reading aria-[current=true]:bg-card"
            >
              <span className="mb-1 flex justify-between gap-2 text-supporting text-muted-foreground">
                <span className="group-aria-[current=true]:text-reading">
                  {row.feedTitle || "Untitled feed"}
                </span>
                {row.publishedAt !== null && (
                  <span className="shrink-0">
                    {shortDate.format(row.publishedAt)}
                  </span>
                )}
              </span>
              <span className={row.isRead ? "font-normal" : "font-semibold"}>
                <span className="sr-only">
                  {row.isRead ? "Read: " : "Unread: "}
                </span>
                {row.title || "Untitled article"}
              </span>
            </button>
          ))}
          {error === "list" && (
            <p role="alert" className="text-sm text-destructive">
              Could not load older items. Try again.
            </p>
          )}
          {continuation && (
            <Button
              disabled={busy}
              variant="link"
              onClick={() => void loadOlder(false)}
            >
              Load older items
            </Button>
          )}
        </div>
      </aside>
      <div className={cn("min-w-0", !reading && "max-md:hidden")}>
        <Button
          variant="link"
          disabled={busy}
          className="mb-3 px-0 md:hidden"
          onClick={() => {
            setReading(false);
            requestAnimationFrame(() => selection.current?.focus());
          }}
        >
          <ArrowLeft />
          All starred items
        </Button>
        <article className="rounded-xl border bg-card px-4 py-6 wrap-anywhere shadow-xs sm:px-8 lg:px-10 lg:py-8">
          <div className="flex flex-wrap items-center justify-between gap-2 text-supporting text-muted-foreground">
            {item.feedTitle || "Untitled feed"}
            {original && (
              <a
                className="inline-flex items-center gap-1 font-semibold text-primary hover:underline"
                href={original}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open original <ArrowUpRight aria-hidden className="size-4" />
              </a>
            )}
          </div>
          <h1
            tabIndex={-1}
            ref={heading}
            className="mt-5 text-2xl font-bold tracking-tight outline-none sm:text-page-title"
          >
            {item.title || "Untitled article"}
          </h1>
          <p className="mt-2 mb-6 text-supporting text-muted-foreground">
            {[
              item.author,
              item.publishedAt !== null && longDate.format(item.publishedAt),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <ReaderContent key={item.id} itemId={item.id} original={original} />
          <div className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t pt-4">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void toggleRead()}
            >
              {item.isRead ? "Mark as unread" : "Mark as read"}
            </Button>
            {(next || continuation) && (
              <Button
                variant="link"
                disabled={busy}
                onClick={() =>
                  next ? select(index + 1) : void loadOlder(true)
                }
              >
                Next <ArrowRight />
              </Button>
            )}
          </div>
          {(error === "next" || error === "save") && (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {error === "save"
                ? "Could not save your read status."
                : "Could not load older items."}{" "}
              Try again.
            </p>
          )}
        </article>
      </div>
    </div>
  );
}
