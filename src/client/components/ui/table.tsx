/** @jsxImportSource react */
import { forwardRef } from "react";
import type { HTMLAttributes, TdHTMLAttributes, ThHTMLAttributes } from "react";

import { cn } from "../../lib/utils";

type TableProps = HTMLAttributes<HTMLTableElement> & {
  variant?: "default" | "responsive";
};

/**
 * Responsive tables reflow existing cells without changing their reading order.
 * Explicit roles preserve table semantics when CSS changes display on mobile.
 */
const Table = forwardRef<HTMLTableElement, TableProps>(
  ({ className, variant = "default", ...props }, ref) => (
    <div className="relative w-full overflow-auto">
      <table
        ref={ref}
        role="table"
        className={cn(
          "w-full caption-bottom text-sm",
          variant === "responsive" &&
            "table-fixed [--table-row-padding:--spacing(3)] [&_td]:wrap-anywhere [&_th]:text-xs max-md:block max-md:[&_thead]:sr-only max-md:[&_tbody]:block max-md:[&_tbody]:border-t max-md:[&_tbody>tr]:grid max-md:[&_tbody>tr]:grid-cols-2 max-md:[&_tbody>tr]:items-start max-md:[&_tbody>tr]:gap-y-2 max-md:[&_tbody>tr]:py-(--table-row-padding) max-md:[&_td]:py-0 md:[&_td]:py-(--table-row-padding)",
          className,
        )}
        {...props}
      />
    </div>
  ),
);

Table.displayName = "Table";

const TableHeader = forwardRef<
  HTMLTableSectionElement,
  HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <thead
    ref={ref}
    role="rowgroup"
    className={cn("[&_tr]:border-b", className)}
    {...props}
  />
));

TableHeader.displayName = "TableHeader";

const TableBody = forwardRef<
  HTMLTableSectionElement,
  HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <tbody
    ref={ref}
    role="rowgroup"
    className={cn("[&_tr:last-child]:border-0", className)}
    {...props}
  />
));

TableBody.displayName = "TableBody";

const TableFooter = forwardRef<
  HTMLTableSectionElement,
  HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <tfoot
    ref={ref}
    className={cn(
      "border-t bg-muted/50 font-medium [&>tr]:last:border-b-0",
      className,
    )}
    {...props}
  />
));

TableFooter.displayName = "TableFooter";

const TableRow = forwardRef<
  HTMLTableRowElement,
  HTMLAttributes<HTMLTableRowElement>
>(({ className, ...props }, ref) => (
  <tr
    ref={ref}
    role="row"
    className={cn(
      "border-b transition-colors hover:bg-muted/50 data-[state=selected]:bg-muted",
      className,
    )}
    {...props}
  />
));

TableRow.displayName = "TableRow";

const TableHead = forwardRef<
  HTMLTableCellElement,
  ThHTMLAttributes<HTMLTableCellElement>
>(({ className, ...props }, ref) => (
  <th
    ref={ref}
    role="columnheader"
    scope="col"
    className={cn(
      "h-10 px-2 text-left align-middle font-medium text-muted-foreground [&:has([role=checkbox])]:pr-0",
      className,
    )}
    {...props}
  />
));

TableHead.displayName = "TableHead";

const TableCell = forwardRef<
  HTMLTableCellElement,
  TdHTMLAttributes<HTMLTableCellElement> & { mobileLabel?: string }
>(({ className, mobileLabel, children, ...props }, ref) => (
  <td
    ref={ref}
    role="cell"
    className={cn("p-2 align-middle [&:has([role=checkbox])]:pr-0", className)}
    {...props}
  >
    {mobileLabel && (
      <span
        aria-hidden="true"
        className="block text-xs text-muted-foreground md:hidden"
      >
        {mobileLabel}
      </span>
    )}
    {children}
  </td>
));

TableCell.displayName = "TableCell";

const TableCaption = forwardRef<
  HTMLTableCaptionElement,
  HTMLAttributes<HTMLTableCaptionElement>
>(({ className, ...props }, ref) => (
  <caption
    ref={ref}
    className={cn("mt-4 text-sm text-muted-foreground", className)}
    {...props}
  />
));

TableCaption.displayName = "TableCaption";

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
};
