import { defineConfig } from 'drizzle-kit'

/**
 * drizzle-kit config: migrations are generated SQL files in ./drizzle and
 * committed (`pnpm db:generate`), applied with `pnpm db:migrate`. Never
 * push-at-boot — deploy runs the migrations explicitly.
 *
 * dbCredentials.url is only used by drizzle-kit's live commands (studio,
 * check); `generate` does not connect.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgres://bwa:bwa@localhost:54321/bwa_dev',
  },
})
