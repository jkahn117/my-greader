/** @jsxImportSource react */
import { useId } from "react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../../lib/utils";

type FieldControlProps = { id: string; "aria-describedby"?: string };

/** Pair a visible label and optional instructions with a native form control. */
export function FormField({
  label,
  description,
  children,
}: {
  label: string;
  description?: ReactNode;
  children: (props: FieldControlProps) => ReactNode;
}) {
  const id = useId();
  const descriptionId = description ? `${id}-hint` : undefined;
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      {children({ id, "aria-describedby": descriptionId })}
      {description && (
        <p id={descriptionId} className="text-supporting text-muted-foreground">
          {description}
        </p>
      )}
    </div>
  );
}

const fieldControl =
  "block w-full min-w-0 rounded-md border border-input bg-transparent text-base shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive md:text-sm";

export function NativeSelect({
  className,
  ...props
}: ComponentProps<"select">) {
  return (
    <select className={cn(fieldControl, "h-9 ps-2", className)} {...props} />
  );
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      className={cn(fieldControl, "resize-y px-3 py-2", className)}
      {...props}
    />
  );
}

/** A native checkbox with switch semantics that still submits through FormData. */
export function Switch({
  className,
  ...props
}: Omit<ComponentProps<"input">, "type" | "role">) {
  return (
    <input
      type="checkbox"
      role="switch"
      className={cn(
        "relative h-5 w-9 shrink-0 appearance-none rounded-full bg-muted-foreground checked:bg-primary disabled:opacity-50 before:absolute before:inset-s-0.5 before:top-0.5 before:size-4 before:rounded-full before:bg-card checked:before:inset-s-[1.125rem] forced-colors:appearance-auto forced-colors:before:hidden",
        className,
      )}
      {...props}
    />
  );
}
