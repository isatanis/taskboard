import { z } from 'zod';

const optionalEnvString = z
  .string()
  .transform((value) => (value.trim() === '' ? undefined : value))
  .optional();

export const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  SESSION_SECRET: z.string().min(1),
  PORT: z.coerce.number().int().positive().default(8787),
  GITHUB_APP_ID: optionalEnvString,
  GITHUB_APP_PRIVATE_KEY: optionalEnvString,
  GITHUB_WEBHOOK_SECRET: optionalEnvString,
  // Opt-in wake hints (7D): exactly 'true' enables wait_for_work;
  // anything else (including unset/empty) keeps polling-only default.
  TASKBOARD_WAIT_FOR_WORK_ENABLED: optionalEnvString,
  // Commit this build runs; Coolify provides it as `SOURCE_COMMIT`. Exposed on
  // /healthz so post-deploy QA can tell when the new build is live.
  SOURCE_COMMIT: optionalEnvString,
  // Set by Compose: where to write the backup taken before pending migrations.
  BACKUP_DIR: optionalEnvString,
  BACKUP_ALLOW_UNBACKED_MIGRATION: optionalEnvString,
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return envSchema.parse(source);
}
