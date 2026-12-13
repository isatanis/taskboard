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
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return envSchema.parse(source);
}
