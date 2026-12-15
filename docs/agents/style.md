# Coding style

Project-specific conventions that extend the global baseline.

## TypeScript

- Always use double quotes (strict; global says "prefer")
- Always use semicolons
- Strict mode

## CSS

- Tailwind v4 conventions for CSS variable names (design tokens)

## Validation

- **Valibot** for all API input validation: query params, form bodies, route params
- Import the Valibot functions you use as named imports; do not use a namespace import.

## Logging

- In Hono handlers, log through `c.var.log`. The middleware emits the request event after the handler returns. Add safe request-wide fields with `log.set()`.
- Outside HTTP, create a logger for the unit of work with `createLogger` from `@workers-powertools/logger`. Pass it to helpers that need it. Call `log.emit()` when the work finishes.
- Pass `log.requestId` to `createMetrics` so emitted metrics can be correlated with logs.
- Keep credentials and raw URLs out of log fields. Use the structured logger rather than `console.log` in handlers.

## Commenting

- Always include a comment on all but trivial functions.
- Focus on how the function / module fits into the larger application and its usage over what the function does.
