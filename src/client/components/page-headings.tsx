/** @jsxImportSource react */
import type { ReactNode } from "react";

/** Plain page title, with optional context and actions that can wrap below it. */
export function PageHeading({
  title,
  description,
  action,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        <h1 className="text-page-title font-bold tracking-tight wrap-anywhere">
          {title}
        </h1>
        {description && (
          <div className="mt-1 text-sm text-muted-foreground">
            {description}
          </div>
        )}
      </div>
      {action}
    </div>
  );
}

/** Section title and optional adjacent action. Use id to label an enclosing region. */
export function SectionHeading({
  title,
  id,
  action,
}: {
  title: string;
  id?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h2 id={id} className="text-section-title font-semibold tracking-tight">
        {title}
      </h2>
      {action}
    </div>
  );
}
