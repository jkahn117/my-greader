import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  schema:  './src/db/schema.ts',
  out:     './drizzle',
  // Apply with `cf d1 migrations apply <DATABASE_ID> --dir drizzle --local` for local D1.
  driver:  'd1-http',
})
