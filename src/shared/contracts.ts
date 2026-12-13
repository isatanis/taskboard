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

// Project schemas (Task 2.1). NOTE: `keyPrefix` is intentionally absent from
// the update schema — it is immutable after creation (already-issued issue
// keys embed it), and unknown keys are stripped by zod, so a PATCH carrying
// `keyPrefix` applies its other fields and leaves the prefix unchanged.

export const onPrMergedSchema = z.enum(['none', 'review', 'done']);

export const keyPrefixSchema = z
  .string()
  .regex(/^[A-Z]{2,5}$/, 'Key prefix must be 2-5 uppercase letters');

export const repositoryIdsSchema = z
  .array(z.number().int('Repository id must be an integer').positive('Repository id must be positive'))
  .optional();

export const createProjectRequestSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  slug: z.string().trim().min(1, 'Slug is required'),
  descriptionMd: z.string().optional(),
  keyPrefix: keyPrefixSchema,
  onPrMerged: onPrMergedSchema.optional(),
  defaultRepositoryIds: repositoryIdsSchema,
});

export const updateProjectRequestSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').optional(),
  slug: z.string().trim().min(1, 'Slug is required').optional(),
  descriptionMd: z.string().optional(),
  onPrMerged: onPrMergedSchema.optional(),
  defaultRepositoryIds: repositoryIdsSchema,
});

export const projectResponseSchema = z.object({
  id: z.number(),
  name: z.string(),
  slug: z.string(),
  descriptionMd: z.string(),
  keyPrefix: z.string(),
  issueCounter: z.number(),
  onPrMerged: onPrMergedSchema,
  defaultRepositoryIds: z.array(z.number()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type OnPrMerged = z.infer<typeof onPrMergedSchema>;
export type CreateProjectRequest = z.infer<typeof createProjectRequestSchema>;
export type UpdateProjectRequest = z.infer<typeof updateProjectRequestSchema>;
export type ProjectResponse = z.infer<typeof projectResponseSchema>;

// Repository schemas (Task 2.2). Manual records are first-class: every
// GitHub field is nullable/optional so a hand-registered repository needs
// only name and slug. The GitHub import (Task 4.2) reuses createRepository
// with the GitHub fields populated.

const nullableNonEmptyString = (message: string) =>
  z.string().trim().min(1, message).nullable().optional();

const nullablePositiveInt = (label: string) =>
  z
    .number()
    .int(`${label} must be an integer`)
    .positive(`${label} must be positive`)
    .nullable()
    .optional();

export const createRepositoryRequestSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  slug: z.string().trim().min(1, 'Slug is required'),
  gitUrl: nullableNonEmptyString('Git URL must not be empty'),
  folderHint: nullableNonEmptyString('Folder hint must not be empty'),
  defaultBranch: z.string().trim().min(1, 'Default branch is required').optional(),
  descriptionMd: z.string().optional(),
  githubRepoId: nullablePositiveInt('GitHub repository id'),
  githubFullName: nullableNonEmptyString('GitHub full name must not be empty'),
  githubInstallationId: nullablePositiveInt('GitHub installation id'),
});

export const updateRepositoryRequestSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').optional(),
  slug: z.string().trim().min(1, 'Slug is required').optional(),
  gitUrl: nullableNonEmptyString('Git URL must not be empty'),
  folderHint: nullableNonEmptyString('Folder hint must not be empty'),
  defaultBranch: z.string().trim().min(1, 'Default branch is required').optional(),
  descriptionMd: z.string().optional(),
  githubRepoId: nullablePositiveInt('GitHub repository id'),
  githubFullName: nullableNonEmptyString('GitHub full name must not be empty'),
  githubInstallationId: nullablePositiveInt('GitHub installation id'),
});

export const repositoryResponseSchema = z.object({
  id: z.number(),
  name: z.string(),
  slug: z.string(),
  gitUrl: z.string().nullable(),
  folderHint: z.string().nullable(),
  defaultBranch: z.string(),
  descriptionMd: z.string(),
  githubRepoId: z.number().nullable(),
  githubFullName: z.string().nullable(),
  githubInstallationId: z.number().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type CreateRepositoryRequest = z.infer<typeof createRepositoryRequestSchema>;
export type UpdateRepositoryRequest = z.infer<typeof updateRepositoryRequestSchema>;
export type RepositoryResponse = z.infer<typeof repositoryResponseSchema>;

// Issue schemas (Task 2.4). `addCommentRequestSchema.authorKind` is optional
// at the REST layer (the UI posts as `user` by default); the service input
// itself always carries an explicit author kind.

export const issueStatusSchema = z.enum([
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'cancelled',
]);

export const prioritySchema = z.enum(['urgent', 'high', 'medium', 'low', 'none']);

export const assigneeKindSchema = z.enum(['unassigned', 'user', 'agent']);

export const authorKindSchema = z.enum(['user', 'agent', 'github']);

export const prStateSchema = z.enum(['open', 'merged', 'closed']);

export const activityKindSchema = z.enum([
  'created',
  'status_changed',
  'repo_linked',
  'pr_linked',
  'pr_merged',
]);

const positiveIntSchema = (label: string) =>
  z.number().int(`${label} must be an integer`).positive(`${label} must be positive`);

export const createIssueRequestSchema = z.object({
  projectId: positiveIntSchema('Project id'),
  title: z.string().trim().min(1, 'Title is required'),
  descriptionMd: z.string().optional(),
  acceptanceCriteriaMd: z.string().nullable().optional(),
  priority: prioritySchema.optional(),
  labels: z.array(z.string()).optional(),
  assigneeKind: assigneeKindSchema.optional(),
  repositoryIds: repositoryIdsSchema,
});

export const updateIssueRequestSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').optional(),
  descriptionMd: z.string().optional(),
  acceptanceCriteriaMd: z.string().nullable().optional(),
  status: issueStatusSchema.optional(),
  priority: prioritySchema.optional(),
  labels: z.array(z.string()).optional(),
  assigneeKind: assigneeKindSchema.optional(),
});

export const setIssueRepositoriesRequestSchema = z.object({
  repositoryIds: z.array(positiveIntSchema('Repository id')),
});

export const addCommentRequestSchema = z.object({
  authorKind: authorKindSchema.optional(),
  bodyMd: z.string().trim().min(1, 'Comment body is required'),
});

export const completeIssueRequestSchema = z.object({
  summary: z.string().trim().min(1, 'Summary is required'),
  pullRequestUrls: z.array(z.string().trim().min(1)).optional(),
});

// Pull-request link schemas (Task 2.5). Manual URL linking is the only
// REST entry point; `repositoryId` is optional because a GitHub PR URL
// resolves its repository by `github_full_name` when registered.
export const linkPullRequestByUrlRequestSchema = z.object({
  url: z.string().trim().min(1, 'URL is required'),
  repositoryId: positiveIntSchema('Repository id').optional(),
});

export const issueResponseSchema = z.object({
  id: z.number(),
  projectId: z.number(),
  key: z.string(),
  title: z.string(),
  descriptionMd: z.string(),
  acceptanceCriteriaMd: z.string().nullable(),
  status: issueStatusSchema,
  priority: prioritySchema,
  labels: z.array(z.string()),
  assigneeKind: assigneeKindSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const commentResponseSchema = z.object({
  id: z.number(),
  issueId: z.number(),
  authorKind: authorKindSchema,
  bodyMd: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const activityResponseSchema = z.object({
  id: z.number(),
  issueId: z.number(),
  kind: activityKindSchema,
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const pullRequestResponseSchema = z.object({
  id: z.number(),
  repositoryId: z.number(),
  number: z.number().nullable(),
  title: z.string().nullable(),
  url: z.string(),
  state: prStateSchema,
  branch: z.string().nullable(),
  authorLogin: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const timelineItemSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('comment'), comment: commentResponseSchema }),
  z.object({ kind: z.literal('activity'), activity: activityResponseSchema }),
]);

export const issueListItemResponseSchema = issueResponseSchema.extend({
  repositories: z.array(repositoryResponseSchema),
  pullRequests: z.array(pullRequestResponseSchema),
});

export const issueDetailResponseSchema = issueListItemResponseSchema.extend({
  timeline: z.array(timelineItemSchema),
});

export type IssueStatus = z.infer<typeof issueStatusSchema>;
export type Priority = z.infer<typeof prioritySchema>;
export type AssigneeKind = z.infer<typeof assigneeKindSchema>;
export type AuthorKind = z.infer<typeof authorKindSchema>;
export type PrState = z.infer<typeof prStateSchema>;
export type CreateIssueRequest = z.infer<typeof createIssueRequestSchema>;
export type UpdateIssueRequest = z.infer<typeof updateIssueRequestSchema>;
export type SetIssueRepositoriesRequest = z.infer<typeof setIssueRepositoriesRequestSchema>;
export type AddCommentRequest = z.infer<typeof addCommentRequestSchema>;
export type LinkPullRequestByUrlRequest = z.infer<typeof linkPullRequestByUrlRequestSchema>;
export type CompleteIssueRequest = z.infer<typeof completeIssueRequestSchema>;
export type IssueResponse = z.infer<typeof issueResponseSchema>;
export type CommentResponse = z.infer<typeof commentResponseSchema>;
export type ActivityResponse = z.infer<typeof activityResponseSchema>;
export type PullRequestResponse = z.infer<typeof pullRequestResponseSchema>;
export type TimelineItem = z.infer<typeof timelineItemSchema>;
export type IssueListItemResponse = z.infer<typeof issueListItemResponseSchema>;
export type IssueDetailResponse = z.infer<typeof issueDetailResponseSchema>;
