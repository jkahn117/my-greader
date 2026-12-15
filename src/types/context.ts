// Hono context variables set by middleware.
// Shared across all route handlers.
import type { LoggerVariables } from "@workers-powertools/hono/logger";

export interface Variables extends LoggerVariables {
  userId: string;
  email: string;
}
