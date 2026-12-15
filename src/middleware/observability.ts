import { injectLogger } from "@workers-powertools/hono/logger";

// Create and emit one wide event for each request, including routine API calls.
export const observabilityMiddleware = injectLogger({
  service: "my-greader",
});
