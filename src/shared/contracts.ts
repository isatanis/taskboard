import { z } from 'zod';

// Auth schemas (Task 1.2). Later tasks append their own request/response
// schemas to this module instead of creating per-route schema files.

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email());

export const passwordSchema = z
  .string()
  .min(12, 'Password must be at least 12 characters');

export const setupRequestSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
});

export const loginRequestSchema = z.object({
  email: emailSchema,
  password: z.string().min(1),
});

export const changePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: passwordSchema,
});

export const meResponseSchema = z.object({
  id: z.number(),
  email: z.string(),
});

export type SetupRequest = z.infer<typeof setupRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;
export type MeResponse = z.infer<typeof meResponseSchema>;

// API token schemas (Task 1.3). The plaintext `token` is returned exactly
// once, by the create endpoint; list responses carry metadata only.

export const createApiTokenRequestSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
});

export const createApiTokenResponseSchema = z.object({
  id: z.number(),
  name: z.string(),
  token: z.string(),
});

export const apiTokenMetadataSchema = z.object({
  id: z.number(),
  name: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});

export type CreateApiTokenRequest = z.infer<typeof createApiTokenRequestSchema>;
export type CreateApiTokenResponse = z.infer<typeof createApiTokenResponseSchema>;
export type ApiTokenMetadata = z.infer<typeof apiTokenMetadataSchema>;
