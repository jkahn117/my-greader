import { clsx } from "clsx";
import type { ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/** Merge Tailwind classes — shadcn convention. */
export function cn(...inputs: Array<ClassValue>) {
  return twMerge(clsx(inputs));
}
