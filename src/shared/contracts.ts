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

export const setupStateResponseSchema = z.object({
  needsSetup: z.boolean(),
});

export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;
export type MeResponse = z.infer<typeof meResponseSchema>;
export type SetupStateResponse = z.infer<typeof setupStateResponseSchema>;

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

export type CreateApiTokenResponse = z.infer<typeof createApiTokenResponseSchema>;
export type ApiTokenMetadata = z.infer<typeof apiTokenMetadataSchema>;

// Project schemas (Task 2.1). NOTE: `keyPrefix` is intentionally absent from
// the update schema — it is immutable after creation (already-issued issue
// keys embed it), and unknown keys are stripped by zod, so a PATCH carrying
// `keyPrefix` applies its other fields and leaves the prefix unchanged.

export const onPrMergedSchema = z.enum(['none', 'review', 'done']);

// Project execution mode (managed execution, 2A literals). Declared here
// because project/issue responses carry it explicitly (4C activation):
// list consumers (notably the legacy runner) skip managed-family work
// from the field instead of discovering it by failed claims.
export const executionModeSchema = z.enum(['legacy', 'managed', 'paused']);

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
  executionMode: executionModeSchema,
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
  'blocked',
  'review',
  'done',
  'cancelled',
]);

export const issueKindSchema = z.enum(['task', 'review_step', 'qa_step']);

export const prioritySchema = z.enum(['urgent', 'high', 'medium', 'low', 'none']);

export const assigneeKindSchema = z.enum(['unassigned', 'user', 'agent']);

export const authorKindSchema = z.enum(['user', 'agent', 'github', 'system']);

export const prStateSchema = z.enum(['open', 'merged', 'closed']);

export const activityKindSchema = z.enum([
  'created',
  'status_changed',
  'repo_linked',
  'pr_linked',
  'pr_merged',
  'automation_applied',
  'agent_completed',
]);

const positiveIntSchema = (label: string) =>
  z.number().int(`${label} must be an integer`).positive(`${label} must be positive`);

export const startModeSchema = z.enum(['human_gated', 'autonomous']);

export const factoryRoleSchema = z.enum(['implementer', 'reviewer', 'qa']);

// The stage a run belongs to selects its skill ids. `refine` and `fix` are
// stages, not agent roles: they reuse the implementer agent role.
export const skillStageSchema = z.enum(['refine', 'implementer', 'fix', 'reviewer', 'qa']);
export type SkillStage = z.infer<typeof skillStageSchema>;

export const createIssueRequestSchema = z.object({
  projectId: positiveIntSchema('Project id'),
  title: z.string().trim().min(1, 'Title is required'),
  descriptionMd: z.string().optional(),
  acceptanceCriteriaMd: z.string().nullable().optional(),
  priority: prioritySchema.optional(),
  labels: z.array(z.string()).optional(),
  assigneeKind: assigneeKindSchema.optional(),
  repositoryIds: repositoryIdsSchema,
  // TB-3 single-level sub-issues: omitted/null creates a top-level issue.
  parentId: positiveIntSchema('Parent id').nullable().optional(),
  startMode: startModeSchema.optional(),
  // Draft uploads claimed in the same transaction that creates the issue,
  // so the first queued order already sees the files. MCP create omits this.
  attachmentIds: z
    .array(positiveIntSchema('Attachment id'))
    .max(20, 'An issue can have at most 20 files')
    .optional(),
});

export const updateIssueRequestSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').optional(),
  descriptionMd: z.string().optional(),
  acceptanceCriteriaMd: z.string().nullable().optional(),
  status: issueStatusSchema.optional(),
  priority: prioritySchema.optional(),
  labels: z.array(z.string()).optional(),
  assigneeKind: assigneeKindSchema.optional(),
  // TB-3: a number attaches the issue as a sub-issue of that parent;
  // null detaches it back to top-level. Absent leaves parent unchanged.
  parentId: positiveIntSchema('Parent id').nullable().optional(),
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

// Blocked-question schemas (Phase 2, TB-11). An agent asks a structured
// question (blocking the issue); the human answers it from the issue page.
// At most one question per issue is `open` at a time (enforced in the
// service + a partial unique index).

// `withdrawn` closes a question without an answer when a transition
// retires the block (PR merge, parent rollup, manual terminal move); it is
// excluded from both pending and last-answered.
export const questionStatusSchema = z.enum(['open', 'answered', 'withdrawn']);

export const askQuestionRequestSchema = z.object({
  questionMd: z.string().trim().min(1, 'Question is required'),
  options: z.array(z.string().trim().min(1)).optional(),
  recommendedDefaultMd: z.string().trim().min(1).nullable().optional(),
});

export const answerQuestionRequestSchema = z.object({
  answerMd: z.string().trim().min(1, 'Answer is required'),
});

export const issueQuestionResponseSchema = z.object({
  id: z.number(),
  issueId: z.number(),
  authorKind: authorKindSchema,
  questionMd: z.string(),
  options: z.array(z.string()),
  recommendedDefaultMd: z.string().nullable(),
  answerMd: z.string().nullable(),
  answeredByKind: authorKindSchema.nullable(),
  // Answer instant (null while open); the resume-eligibility signal is a
  // closed question whose answeredAt follows the ask that blocked the issue.
  answeredAt: z.string().nullable(),
  status: questionStatusSchema,
  // Originating managed attempt (2D); null on the legacy question path.
  runId: z.number().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// Managed-execution schemas (Phase 2, 2A). Exact state vocabulary from
// CONTRACT.md. `executionMode` plus the issue version counters and run
// owner fields are deliberately absent from every create/update request
// schema above (and the MCP inputs below): Zod strips unknown keys, so a
// patch carrying them can never change mode, versions, or ownership.
// Mode changes happen only through the explicit 4C work-route request
// schema at the end of this module. These schemas declare the persisted
// literals, the immutable approval snapshot, and the response shapes for
// the new tables.
export const workOrderStateSchema = z.enum([
  'queued',
  'running',
  'waiting_answer',
  'retry_wait',
  'held',
  'submitted',
  'accepted',
  'superseded',
  'cancelled',
]);

// 2A persisted implement/research; 7B adds `refine` (a read-only
// proposal-producing order — its delivery carries a proposal, never
// implementation evidence, and applying that proposal is an owner act,
// not acceptance). 7C adds `review` (an independent read-only verdict
// order on a distinctive review issue — its delivery records a verdict,
// never source acceptance; review orders are created only by the
// reviews service, never by generic approval). `qa` is a read-only
// post-deploy verification order on a QA issue, created only by the QA
// service when an implement order is accepted.
export const workOrderKindSchema = z.enum(['implement', 'research', 'refine', 'review', 'qa']);

export const agentKindSchema = z.enum(['runner', 'interactive']);

export const agentRunStateSchema = z.enum([
  'running',
  'succeeded',
  'waiting_answer',
  'failed',
  'expired',
  'cancelled',
  'released',
]);

export const workOrderCriterionSchema = z.object({
  id: z.string().trim().min(1, 'Criterion id is required'),
  text: z.string().trim().min(1, 'Criterion text is required'),
});

export const workArtifactKindSchema = z.enum(['pr', 'report', 'commit', 'test']);

export const workArtifactRoleSchema = z.object({
  role: z.string().trim().min(1, 'Artifact role is required'),
  kind: workArtifactKindSchema,
  repositoryId: positiveIntSchema('Repository id').optional(),
});

export const workBaseCommitSchema = z.object({
  repositoryId: positiveIntSchema('Repository id'),
  commitSha: z.string().trim().min(1, 'Commit SHA is required'),
});

// Strict model profiles (Phase 7, 7A). A registered profile names one
// exact local command mapping: immutable profile id, provider, exact
// model/version string, and the reasoning setting where the provider
// supports one. Matching is exact identity only — a provider alias,
// a differently-cased id, or an unknown model is never evidence of
// equivalence, and a requested profile is never silently downgraded
// or substituted. The order snapshot carries the approved policy;
// acquisition refuses any agent whose registered profile does not
// match it exactly.
export const modelProfileIdSchema = z
  .string()
  .trim()
  .min(1, 'Model profile id is required')
  .max(64, 'Model profile id is too long')
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/,
    'Model profile id may contain only letters, digits, and . _ : -',
  );

export const agentModelProfileSchema = z.object({
  profileId: modelProfileIdSchema,
  provider: z.string().trim().min(1, 'Model provider is required').max(64),
  // The exact model/version string the local command runs (for example
  // a dated snapshot id). An empty or alias value cannot register.
  model: z.string().trim().min(1, 'Exact model/version is required').max(128),
  reasoningEffort: z.string().trim().min(1).max(32).optional(),
  allowedKinds: z
    .array(workOrderKindSchema)
    .min(1, 'At least one allowed task kind is required'),
  // Operator assertion only: the operator states this local mapping
  // can produce a preflight cost estimate. The server runs no pricing
  // engine and never enforces a ceiling by estimation (7A review).
  pricingSupported: z.boolean().optional(),
});

// The full identity tuple of one profile (7A review C1): profile id,
// provider, exact model/version and reasoning setting. Stored in the
// approved snapshot at approval (approver-supplied, or resolved from
// the registered profile definition) and carried in work payloads so
// the runner can verify its local configured tuple field-by-field
// before spawn. `pricingSupported` rides along as the recorded
// operator assertion; it is not part of spawn-time identity equality.
export const modelProfileTupleSchema = z.object({
  profileId: modelProfileIdSchema,
  provider: z.string().trim().min(1, 'Model provider is required').max(64),
  model: z.string().trim().min(1, 'Exact model/version is required').max(128),
  reasoningEffort: z.string().trim().min(1).max(32).optional(),
  pricingSupported: z.boolean().optional(),
});

const modelTupleFields = {
  provider: z.string().trim().min(1, 'Model provider is required').max(64).optional(),
  model: z.string().trim().min(1, 'Exact model/version is required').max(128).optional(),
  reasoningEffort: z.string().trim().min(1).max(32).optional(),
  pricingSupported: z.boolean().optional(),
};

// The approved execution-profile policy snapshotted at approval:
// `inherit` names the controller (parent) profile explicitly, `exact`
// names the single required profile, and `allowed` is the
// owner-selected list any one of which may run the work. Tuple fields
// (provider/model/…) may be supplied by the approver; approval fills
// any missing tuple from the registered profile definition and stores
// the resolved tuple in the snapshot. Provider and model are supplied
// together or not at all — a partial tuple is never guessed.
export const modelPolicySchema = z
  .discriminatedUnion('mode', [
    z.object({
      mode: z.literal('inherit'),
      parent: modelProfileIdSchema,
      ...modelTupleFields,
    }),
    z.object({
      mode: z.literal('exact'),
      profileId: modelProfileIdSchema,
      ...modelTupleFields,
    }),
    z.object({
      mode: z.literal('allowed'),
      profileIds: z
        .array(modelProfileIdSchema)
        .min(1, 'At least one allowed profile is required'),
      profiles: z.array(modelProfileTupleSchema).optional(),
    }),
  ])
  .superRefine((policy, ctx) => {
    const partialTuple = (
      fields: { provider?: string; model?: string },
      path: string[],
    ) => {
      if ((fields.provider === undefined) !== (fields.model === undefined)) {
        ctx.addIssue({
          code: 'custom',
          path,
          message: 'Provider and model must be supplied together (a partial model tuple is never guessed)',
        });
      }
    };
    if (policy.mode === 'inherit' || policy.mode === 'exact') {
      partialTuple(policy, ['provider']);
    }
    if (policy.mode === 'allowed') {
      if (new Set(policy.profileIds).size !== policy.profileIds.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['profileIds'],
          message: 'Allowed profile ids must not contain duplicates',
        });
      }
      const seen = new Set<string>();
      (policy.profiles ?? []).forEach((entry, index) => {
        if (seen.has(entry.profileId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['profiles', index, 'profileId'],
            message: `Duplicate profile tuple for "${entry.profileId}"`,
          });
        }
        seen.add(entry.profileId);
        if (!policy.profileIds.includes(entry.profileId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['profiles', index, 'profileId'],
            message: `Profile tuple "${entry.profileId}" is not in the allowed profile list`,
          });
        }
      });
    }
  });

// Optional operator-approved cycle limits (7A). Attempts remain the
// snapshot's `maxAttempts`; this records the wall-time bound carried
// to the runner and a monetary ceiling. The ceiling is RECORDED ONLY:
// the server runs no pricing engine, performs no preflight estimate,
// and does not enforce the ceiling by estimation. Approval requires
// BOTH operator assertions (`pricingSupported` here and on the
// required profile definition); neither assertion is verified
// server-side, and no charge is ever assumed to be zero.
export const cycleLimitsSchema = z
  .object({
    maxWallTimeMs: z
      .number()
      .int('Wall-time limit must be an integer')
      .positive('Wall-time limit must be positive')
      .optional(),
    maxCostMicros: z
      .number()
      .int('Cost ceiling must be an integer')
      .nonnegative('Cost ceiling must not be negative')
      .optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, 'Currency must be a three-letter uppercase code')
      .optional(),
    pricingSupported: z.boolean().optional(),
  })
  .superRefine((limits, ctx) => {
    if (limits.maxCostMicros !== undefined && limits.currency === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['currency'],
        message: 'A monetary ceiling requires a currency',
      });
    }
  });

export type AgentModelProfile = z.infer<typeof agentModelProfileSchema>;
export type ModelProfileTuple = z.infer<typeof modelProfileTupleSchema>;
export type ModelPolicy = z.infer<typeof modelPolicySchema>;

// Submission caps shared by the snapshot schema and the deliveries
// service (single source): a submission carries one check per approved
// criterion and one artifact per required role, so an approved scope
// beyond these bounds could never be submitted against. Approval
// therefore rejects the same counts the submission path would.
export const MAX_WORK_ORDER_CRITERIA = 32;
export const MAX_WORK_ORDER_ARTIFACT_ROLES = 16;

// Post-deploy QA (factory loop v2): `healthUrl` must answer GET with JSON
// carrying the running `commit`; `appUrl` is what the QA child tests.
export const MIN_DEPLOY_TIMEOUT_MS = 60_000;
export const MAX_DEPLOY_TIMEOUT_MS = 3_600_000;
export const DEFAULT_DEPLOY_TIMEOUT_MS = 900_000;
export const qaProfileSchema = z.object({
  healthUrl: z.url('QA health URL must be a valid URL'),
  appUrl: z.url('QA app URL must be a valid URL'),
  deployTimeoutMs: z
    .number()
    .int()
    .min(MIN_DEPLOY_TIMEOUT_MS)
    .max(MAX_DEPLOY_TIMEOUT_MS)
    .default(DEFAULT_DEPLOY_TIMEOUT_MS),
  notes: z.string().trim().max(2000).optional(),
});
export type QaProfile = z.infer<typeof qaProfileSchema>;

export const qaLevelSchema = z.enum(['deploy_check', 'full']);
export type QaLevel = z.infer<typeof qaLevelSchema>;

/** Criterion a `deploy_check` order carries instead of the source issue's. */
export const DEPLOY_CHECK_CRITERION_ID = 'deploy';
export const DEPLOY_CHECK_CRITERION_TEXT =
  'The deployed app reports the merge commit or a descendant and the health URL returns OK';

// Snapshotted on a `qa` order: the merged commit(s) to wait for and where
// to look. Secrets never appear here. `level` is optional so orders
// written before TB-96 still parse; a missing level behaves as `full`.
export const qaTargetSchema = z.object({
  sourceIssueKey: z.string().min(1),
  mergeCommitShas: z
    .array(
      z.object({
        repositoryId: positiveIntSchema('Repository id'),
        sha: z.string().regex(/^[0-9a-fA-F]{7,64}$/),
      }),
    )
    .min(1),
  healthUrl: z.url(),
  appUrl: z.url(),
  deployTimeoutMs: z.number().int().min(MIN_DEPLOY_TIMEOUT_MS).max(MAX_DEPLOY_TIMEOUT_MS),
  level: qaLevelSchema.optional(),
});
export type QaTarget = z.infer<typeof qaTargetSchema>;

// The immutable snapshot captured at approval. Duplicate criterion ids,
// duplicate artifact roles, and repository references outside
// `allowedRepositoryIds` are rejected here so no stored snapshot can be
// internally inconsistent.
//
// Read/write split: the capped variant validates new approvals/revisions
// (input schemas), while the uncapped stored variant parses rows already
// in the database (response schemas) so a legacy oversized snapshot stays
// readable forever — submission still fail-closes against it. Same shape,
// same refinements; only the two `.max(...)` caps differ.
function createWorkOrderSnapshotSchema(capped: boolean) {
  const criteriaSchema = capped
    ? z
        .array(workOrderCriterionSchema)
        .min(1, 'At least one criterion is required')
        .max(MAX_WORK_ORDER_CRITERIA, `At most ${MAX_WORK_ORDER_CRITERIA} criteria are allowed`)
    : z.array(workOrderCriterionSchema).min(1, 'At least one criterion is required');
  const requiredArtifactRolesSchema = capped
    ? z
        .array(workArtifactRoleSchema)
        .min(1, 'At least one required artifact role is required')
        .max(
          MAX_WORK_ORDER_ARTIFACT_ROLES,
          `At most ${MAX_WORK_ORDER_ARTIFACT_ROLES} required artifact roles are allowed`,
        )
    : z.array(workArtifactRoleSchema).min(1, 'At least one required artifact role is required');
  return z
  .object({
    objective: z.string().trim().min(1, 'Objective is required'),
    description: z.string(),
    criteria: criteriaSchema,
    allowedRepositoryIds: z.array(positiveIntSchema('Repository id')).default([]),
    requiredCapabilities: z.array(z.string().trim().min(1)).default([]),
    requiredArtifactRoles: requiredArtifactRolesSchema,
    requiresHumanReview: z.boolean().default(true),
    // Independent-review gate (7C), preapproved at approval: when true,
    // neither auto-acceptance nor manual owner acceptance may complete
    // this order until an independent reviewer records a passing
    // verdict bound to the exact delivered revision digest. A pass
    // meets only this gate — it never bypasses `requiresHumanReview`,
    // the snapshotted merge policy, or verified-PR evidence. Default
    // (absent/false) is manual: an owner may still request a review at
    // submission review, which then gates that delivery until a pass
    // or an owner cancellation. Optional so pre-7C snapshots parse.
    requiresIndependentReview: z.boolean().optional(),
    // The `onPrMerged` policy in force at approval (4B). Optional on
    // input for pre-existing snapshots; the work-orders service fills
    // it from the project at approval time and never updates it after.
    // Reconciliation may tighten against a later project policy but
    // never silently relax the approved one.
    onPrMerged: onPrMergedSchema.optional(),
    maxAttempts: z
      .number()
      .int('Max attempts must be an integer')
      .min(1, 'Max attempts must be at least 1')
      .default(3),
    // Strict model policy and cycle limits captured at approval (7A).
    // Optional so pre-7A snapshots parse; when present, acquisition
    // honors the policy exactly and never substitutes another profile.
    modelPolicy: modelPolicySchema.optional(),
    cycleLimits: cycleLimitsSchema.optional(),
    initialBaseCommits: z.array(workBaseCommitSchema).default([]),
    // Explicit out-of-scope lines captured at approval (5B); rendered
    // directly after the objective. Optional so pre-5B snapshots parse.
    exclusions: z.array(z.string().trim().min(1)).optional(),
    // The newest approved project-guidance revision pinned at approval
    // (5B): the revision number plus its body, captured server-side —
    // never silently replaced during the run; a newer revision lands
    // only via a fresh approval. Absent/null on pre-5B snapshots.
    projectGuidanceRevision: positiveIntSchema('Guidance revision').nullable().optional(),
    projectGuidanceBodyMd: z.string().optional(),
    // Factory pin, start mode, cycle cap, and role skills captured at
    // approval. Optional so pre-factory snapshots parse; live orders
    // keep these values even if owner settings change later.
    skillPin: z
      .object({
        packId: positiveIntSchema('Skill pack id'),
        sha: z.string().regex(/^[0-9a-f]{40}$/),
      })
      .nullable()
      .optional(),
    startMode: startModeSchema.optional(),
    factoryCycleCap: z.number().int().min(1).max(20).optional(),
    roleSkillIds: z
      .object({
        implementer: z.array(z.string().trim().min(1)),
        reviewer: z.array(z.string().trim().min(1)),
        qa: z.array(z.string().trim().min(1)),
        refine: z.array(z.string().trim().min(1)).optional(),
        fix: z.array(z.string().trim().min(1)).optional(),
      })
      .optional(),
    // Always-on rule path captured at approval so a later profile edit
    // cannot change a live run. Optional so pre-factory snapshots parse.
    alwaysOnRulePath: z.string().trim().min(1).nullable().optional(),
    // Post-deploy target of a `qa` order; absent on every other kind.
    qaTarget: qaTargetSchema.optional(),
  })
  .superRefine((snapshot, ctx) => {
    const allowed = new Set(snapshot.allowedRepositoryIds);
    if (allowed.size !== snapshot.allowedRepositoryIds.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowedRepositoryIds'],
        message: 'Allowed repository ids must not contain duplicates',
      });
    }
    const criterionIds = new Set<string>();
    snapshot.criteria.forEach((criterion, index) => {
      if (criterionIds.has(criterion.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['criteria', index, 'id'],
          message: `Duplicate criterion id "${criterion.id}"`,
        });
      }
      criterionIds.add(criterion.id);
    });
    const roles = new Set<string>();
    snapshot.requiredArtifactRoles.forEach((artifactRole, index) => {
      if (roles.has(artifactRole.role)) {
        ctx.addIssue({
          code: 'custom',
          path: ['requiredArtifactRoles', index, 'role'],
          message: `Duplicate artifact role "${artifactRole.role}"`,
        });
      }
      roles.add(artifactRole.role);
      if (artifactRole.repositoryId !== undefined && !allowed.has(artifactRole.repositoryId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['requiredArtifactRoles', index, 'repositoryId'],
          message: `Artifact role "${artifactRole.role}" references repository ${artifactRole.repositoryId} outside the allowed repositories`,
        });
      }
    });
    const baseCommitRepos = new Set<number>();
    snapshot.initialBaseCommits.forEach((baseCommit, index) => {
      if (baseCommitRepos.has(baseCommit.repositoryId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['initialBaseCommits', index, 'repositoryId'],
          message: `Duplicate base commit for repository ${baseCommit.repositoryId}`,
        });
      }
      baseCommitRepos.add(baseCommit.repositoryId);
      if (!allowed.has(baseCommit.repositoryId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['initialBaseCommits', index, 'repositoryId'],
          message: `Base commit references repository ${baseCommit.repositoryId} outside the allowed repositories`,
        });
      }
    });
  });
}

/** Approval/revision input snapshot: submission caps enforced. */
export const workOrderSnapshotSchema = createWorkOrderSnapshotSchema(true);

/** Stored-row snapshot for responses: identical shape, caps lifted so
 * legacy oversized rows parse safely (reads never fail closed). */
export const storedWorkOrderSnapshotSchema = createWorkOrderSnapshotSchema(false);

export const ownerKeySchema = z
  .string()
  .regex(/^(user|token):[1-9]\d*$/, 'Owner key must be user:<id> or token:<id>');

export const agentResponseSchema = z.object({
  id: z.number(),
  tokenId: z.number(),
  displayName: z.string(),
  enabled: z.boolean(),
  kind: agentKindSchema,
  capacity: z.number().int().min(1).max(16),
  allowedProjectIds: z.array(z.number()),
  allowedRepositoryIds: z.array(z.number()),
  capabilityLabels: z.array(z.string()),
  // Registered exact model profile (7A); null for pre-7A registrations
  // and agents that declared no local profile mapping.
  modelProfile: agentModelProfileSchema.nullable(),
  factoryRole: factoryRoleSchema.nullable(),
  modelProfileRevision: z.number().int().min(1),
  runnerLabel: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// Service-level agent registration (2B). No REST/MCP surface accepts this
// yet (activation is 4C); the schema lives here so the agents service and
// future adapters share one validation. Allowlist ids are deduped and
// reference-checked by the service; an empty allowlist allows nothing.
export const registerAgentRequestSchema = z.object({
  tokenId: positiveIntSchema('Token id'),
  displayName: z.string().trim().min(1, 'Display name is required'),
  enabled: z.boolean().optional(),
  kind: agentKindSchema,
  capacity: z.number().int('Capacity must be an integer').min(1).max(16).optional(),
  allowedProjectIds: z.array(positiveIntSchema('Project id')).optional(),
  allowedRepositoryIds: z.array(positiveIntSchema('Repository id')).optional(),
  capabilityLabels: z.array(z.string().trim().min(1)).optional(),
  // Registration is a create path only. Owner updates go through
  // `updateAgent` / `PATCH /api/v1/work/agents/:id`. A live order keeps
  // the model tuple snapshotted at approval even if the registered
  // profile later changes (7A).
  modelProfile: agentModelProfileSchema.nullable().optional(),
  runnerLabel: z.string().trim().min(1).nullable().optional(),
});

export type RegisterAgentRequest = z.infer<typeof registerAgentRequestSchema>;

export const updateAgentRequestSchema = z.object({
  displayName: z.string().trim().min(1).optional(),
  enabled: z.boolean().optional(),
  factoryRole: factoryRoleSchema.nullable().optional(),
  capacity: z.number().int().min(1).max(16).optional(),
  allowedProjectIds: z.array(positiveIntSchema('Project id')).optional(),
  allowedRepositoryIds: z.array(positiveIntSchema('Repository id')).optional(),
  capabilityLabels: z.array(z.string().trim().min(1)).optional(),
  modelProfile: agentModelProfileSchema.nullable().optional(),
  runnerLabel: z.string().trim().min(1).nullable().optional(),
});

export type UpdateAgentRequest = z.infer<typeof updateAgentRequestSchema>;

const skillPackPinShaSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/, 'Pin SHA must be 40 lowercase hex characters');

function skillPackGitUrlHasHost(value: string): boolean {
  if (value.startsWith('https://')) {
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'https:' && parsed.hostname.length > 0;
    } catch {
      return false;
    }
  }
  const match = /^git@([^:\s/]+)[:/](.+)$/.exec(value);
  return match !== null && match[1]!.length > 0 && match[2]!.trim().length > 0;
}

const skillPackGitUrlSchema = z
  .string()
  .trim()
  .min(1, 'Git URL is required')
  .refine(
    (value) =>
      (value.startsWith('https://') || value.startsWith('git@')) &&
      skillPackGitUrlHasHost(value),
    'Git URL must be an https:// or git@ URL with a host',
  );

export const registerSkillPackRequestSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  gitUrl: skillPackGitUrlSchema,
  pinSha: skillPackPinShaSchema,
});

export type RegisterSkillPackRequest = z.infer<typeof registerSkillPackRequestSchema>;

const roleSkillIdsSchema = z.object({
  implementer: z.array(z.string().trim().min(1)),
  reviewer: z.array(z.string().trim().min(1)),
  qa: z.array(z.string().trim().min(1)),
  refine: z.array(z.string().trim().min(1)).optional(),
  fix: z.array(z.string().trim().min(1)).optional(),
});

export const upsertProjectFactoryProfileRequestSchema = z.object({
  skillPackId: positiveIntSchema('Skill pack id').nullable().optional(),
  skillPinSha: skillPackPinShaSchema.nullable().optional(),
  alwaysOnRulePath: z.string().trim().min(1).nullable().optional(),
  roleSkillIds: roleSkillIdsSchema,
  defaultStartMode: startModeSchema.optional(),
  defaultModelPolicy: modelPolicySchema.nullable().optional(),
  refineModelPolicy: modelPolicySchema.nullable().optional(),
  // A review order must name one exact profile (never an allowed list or
  // inherit), so the owner-configured reviewer tuple is unambiguous.
  reviewModelPolicy: modelPolicySchema
    .refine((policy) => policy.mode === 'exact', {
      message: 'Review model policy must be an exact profile (mode "exact")',
    })
    .nullable()
    .optional(),
  cycleCap: z.number().int().min(1).max(20).optional(),
  wallTimeCapMs: z.number().int().positive().nullable().optional(),
  requiresIndependentReview: z.boolean().optional(),
  autoMerge: z.boolean().optional(),
  qaProfile: qaProfileSchema.nullable().optional(),
  // When true, a skillPinSha that does not match the pack's current pin
  // updates skill_packs.pin_sha as well as the profile pin.
  updatePackPin: z.boolean().optional(),
});

export type UpsertProjectFactoryProfileRequest = z.infer<
  typeof upsertProjectFactoryProfileRequestSchema
>;

export const skillPackSchema = z.object({
  id: z.number(),
  name: z.string(),
  gitUrl: z.string(),
  pinSha: skillPackPinShaSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const projectFactoryProfileSchema = z.object({
  projectId: z.number(),
  skillPackId: z.number().nullable(),
  skillPinSha: skillPackPinShaSchema.nullable(),
  alwaysOnRulePath: z.string().nullable(),
  roleSkillIds: roleSkillIdsSchema,
  defaultStartMode: startModeSchema,
  defaultModelPolicy: modelPolicySchema.nullable(),
  refineModelPolicy: modelPolicySchema.nullable(),
  reviewModelPolicy: modelPolicySchema.nullable(),
  cycleCap: z.number().int().min(1).max(20),
  wallTimeCapMs: z.number().int().positive().nullable(),
  requiresIndependentReview: z.boolean(),
  autoMerge: z.boolean(),
  qaProfile: z.unknown().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type StartMode = z.infer<typeof startModeSchema>;
export type FactoryRole = z.infer<typeof factoryRoleSchema>;
export type SkillPack = z.infer<typeof skillPackSchema>;
export type ProjectFactoryProfile = z.infer<typeof projectFactoryProfileSchema>;

export const workOrderResponseSchema = z.object({
  id: z.number(),
  issueId: z.number(),
  state: workOrderStateSchema,
  kind: workOrderKindSchema,
  scopeVersion: z.number().int().min(1),
  // Stored-row read variant: uncapped so legacy oversized snapshots
  // remain readable (see createWorkOrderSnapshotSchema).
  snapshot: storedWorkOrderSnapshotSchema,
  consecutiveFailures: z.number().int().nonnegative(),
  retryAt: z.string().nullable(),
  holdReason: z.string().nullable(),
  approvedAt: z.string(),
  submittedAt: z.string().nullable(),
  acceptedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const agentRunResponseSchema = z.object({
  id: z.number(),
  orderId: z.number(),
  issueId: z.number(),
  agentId: z.number(),
  ownerTokenId: z.number(),
  attempt: z.number().int().min(1),
  state: agentRunStateSchema,
  startedAt: z.string(),
  heartbeatAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  failureCode: z.string().nullable(),
  handoffMd: z.string().nullable(),
  progressMd: z.string().nullable(),
  agentDisplayName: z.string(),
  runnerLabel: z.string().nullable(),
  // Requested vs observed model-profile identities (7A), recorded
  // separately at acquisition: requested is the snapshot policy's
  // resolved profile, observed is the acquiring agent's registered
  // profile. Both null when the order carries no model policy.
  requestedModelProfileId: z.string().nullable(),
  observedModelProfileId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type ExecutionMode = z.infer<typeof executionModeSchema>;
export type WorkOrderState = z.infer<typeof workOrderStateSchema>;
export type WorkOrderKind = z.infer<typeof workOrderKindSchema>;
export type AgentRunState = z.infer<typeof agentRunStateSchema>;
export type WorkOrderSnapshot = z.infer<typeof workOrderSnapshotSchema>;
export type WorkOrderResponse = z.infer<typeof workOrderResponseSchema>;
export type AgentRunResponse = z.infer<typeof agentRunResponseSchema>;

// Managed acquisition, leases and retry (Phase 2, 2C; service-level only
// until activation in 4C). The owner is always derived from the
// authenticated token server-side — never from a run payload — and every
// logical mutation carries a client-generated UUID `requestId` reused on
// transport retry. `maxAttempts` counts consecutive failures including
// the first attempt (retry policy), so a third failure at the default
// cap is held for a human instead of scheduling a retry.
export const tokenOwnerSchema = z.object({
  tokenId: positiveIntSchema('Token id'),
  tokenName: z.string().trim().min(1, 'Token name is required'),
});

export const acquireWorkRequestSchema = z.object({
  agentId: positiveIntSchema('Agent id'),
  issueKey: z.string().trim().min(1, 'Issue key is required').optional(),
  projectKey: z.string().trim().min(1, 'Project key is required').optional(),
  requestId: z.uuid(),
});

export const workRepositorySchema = z.object({
  id: z.number(),
  slug: z.string(),
  defaultBranch: z.string(),
  baseSha: z.string().nullable(),
});

// Agent-facing attachment metadata (TB-56). Bytes never appear here.
export const agentAttachmentMetaSchema = z.object({
  id: z.number(),
  name: z.string(),
  type: z.string(),
  size: z.number(),
  issueKey: z.string(),
});

export type AgentAttachmentMeta = z.infer<typeof agentAttachmentMetaSchema>;

export const workSchema = z.object({
  runId: z.number(),
  orderId: z.number(),
  issueKey: z.string(),
  attempt: z.number().int().min(1),
  expiresAt: z.string(),
  scopeVersion: z.number().int().min(1),
  contextVersion: z.number().int().min(1),
  // Order kind (7C): additive so runner provisioning can treat review
  // runs as read-only detached checkouts. Absent on pre-7C payloads.
  kind: workOrderKindSchema.optional(),
  prompt: z.string(),
  repositories: z.array(workRepositorySchema),
  // Strict model policy carried to the runner (7A). Optional for
  // pre-7A payloads; when the snapshot carries a policy the work
  // names the single resolved profile this run must use.
  modelPolicy: modelPolicySchema.nullable().optional(),
  requiredModelProfileId: z.string().nullable().optional(),
  // Full required identity tuple (7A review C1): snapshot-sourced at
  // approval (for `allowed`, the matched entry's tuple). The runner
  // verifies its local configured tuple equals this before spawn.
  requiredModelProfile: modelProfileTupleSchema.nullable().optional(),
  cycleLimits: cycleLimitsSchema.nullable().optional(),
  projectSlug: z.string().trim().min(1).optional(),
  // Stable per-issue branch for implement/research work; null for
  // read-only review and refine orders.
  workBranch: z.string().min(1).nullable().optional(),
  // Key of the issue under review (review orders only): the runner
  // checks the delivered head out inside that issue's workspace tree.
  sourceIssueKey: z.string().min(1).nullable().optional(),
  // Deployed-app target of a `qa` order: the runner waits for the app to
  // report the merge commit before it spawns the QA child.
  qaTarget: qaTargetSchema.nullable().optional(),
  factoryRole: factoryRoleSchema.nullable().optional(),
  skillIndex: z
    .object({
      role: skillStageSchema,
      alwaysOnRulePath: z.string().nullable(),
      skillIds: z.array(z.string()),
      pinSha: z.string().nullable(),
    })
    .nullable()
    .optional(),
  // Issue and parent file metadata (TB-56). Absent on older servers.
  attachments: z.array(agentAttachmentMetaSchema).optional(),
});

export const acquisitionResponseSchema = z.object({
  work: workSchema.nullable(),
  retryAfterMs: z.number().int().nonnegative(),
});

export const runRefSchema = z.object({
  runId: positiveIntSchema('Run id'),
  requestId: z.uuid(),
});

export const heartbeatRunResponseSchema = z.object({
  expiresAt: z.string(),
  contextVersion: z.number().int().min(1),
});

export const reportProgressRequestSchema = z.object({
  summary: z.string().min(1, 'Progress summary is required').max(4000, 'Progress summary is too long'),
});

export const progressRunResponseSchema = z.object({
  contextVersion: z.number().int().min(1),
});

// Bounded reason code on release: `voluntary` gives work back without a
// failure; `invalid_result`/`workspace_uncertain`/`deploy_not_observed`
// are nonretryable failures; `crash`/`timeout` are retryable runner
// failures; `usage_limit` (the agent's account is limited) re-queues the
// work without counting a failure.
export const releaseReasonSchema = z.enum([
  'voluntary',
  'invalid_result',
  'workspace_uncertain',
  'deploy_not_observed',
  'crash',
  'timeout',
  'usage_limit',
]);

// Optional observed usage for one run (6B). SELF-REPORTED by the
// reporting agent/runner and UNVERIFIED: the server validates shape
// and ranges only, cannot verify values against any provider or
// transport, and takes `measurementSource` as declarer-claimed. Every
// field is optional and unknown stays null — the server never
// estimates tokens or price, and usage never controls acceptance. A
// priced measurement must name its currency and its claimed source;
// cost is integer micros, currencies are never mixed.
export const usageMeasurementSourceSchema = z.enum([
  'provider_reported',
  'runner_observed',
]);

export const observedUsageSchema = z
  .object({
    provider: z.string().trim().min(1).max(64).optional(),
    model: z.string().trim().min(1).max(128).optional(),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    promptBytes: z.number().int().nonnegative().optional(),
    durationMs: z.number().int().nonnegative().optional(),
    costMicros: z.number().int().nonnegative().optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, 'Currency must be a three-letter uppercase code')
      .optional(),
    measurementSource: usageMeasurementSourceSchema.optional(),
  })
  .superRefine((usage, ctx) => {
    if (usage.costMicros !== undefined) {
      if (usage.currency === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['currency'],
          message: 'A priced usage measurement requires a currency',
        });
      }
      if (usage.measurementSource === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['measurementSource'],
          message: 'A priced usage measurement requires a measurement source',
        });
      }
    }
  });

export type ObservedUsage = z.infer<typeof observedUsageSchema>;

export const releaseRunRequestSchema = z.object({
  reason: releaseReasonSchema,
  retryable: z.boolean(),
  usage: observedUsageSchema.optional(),
});

export const releaseRunResponseSchema = z.object({
  orderState: workOrderStateSchema,
});

export type TokenOwner = z.infer<typeof tokenOwnerSchema>;
/** CONTRACT owner: the authenticated token identity checked server-side. */
export type Owner = TokenOwner;
export type AcquireWorkRequest = z.infer<typeof acquireWorkRequestSchema>;
export type WorkRepositoryRef = z.infer<typeof workRepositorySchema>;
export type Work = z.infer<typeof workSchema>;
export type Acquisition = z.infer<typeof acquisitionResponseSchema>;
export type RunRef = z.infer<typeof runRefSchema>;
export type HeartbeatRunResponse = z.infer<typeof heartbeatRunResponseSchema>;
export type ProgressRunResponse = z.infer<typeof progressRunResponseSchema>;
export type ReleaseReason = z.infer<typeof releaseReasonSchema>;
export type ReleaseRunResponse = z.infer<typeof releaseRunResponseSchema>;

// Delivery submission (Phase 4, 4A). One run submits exactly once: the
// submission carries one check per approved criterion and one artifact
// per required role (exact sets, validated against the order snapshot in
// the deliveries service — duplicate/missing/unknown criteria or roles
// and out-of-scope repositories are `INVALID_RESULT` there, so the MCP
// adapter can surface the stable error code). Bounds enforced by the
// service: at most 32 checks, 16 artifacts (the shared snapshot caps
// above, so every approved scope stays submittable), 32 KiB per report value and
// 64 KiB total. A `pr` artifact requires `repositoryId` and the immutable
// `headSha` it claims (a full 40-hex commit SHA, trimmed and
// shape-checked by the deliveries service); non-pr artifacts may carry
// a repository only inside the approved scope. Fail/unknown checks
// are valid evidence for
// review — submission is never acceptance.
export const deliveryCheckResultSchema = z.enum(['pass', 'fail', 'unknown']);

export const deliveryCheckSchema = z.object({
  criterionId: z.string(),
  result: deliveryCheckResultSchema,
  evidence: z.string(),
});

export const deliveryArtifactInputSchema = z.object({
  role: z.string(),
  kind: workArtifactKindSchema,
  value: z.string(),
  repositoryId: positiveIntSchema('Repository id').optional(),
  headSha: z.string().optional(),
});

export const deliverySubmissionSchema = z.object({
  summary: z.string(),
  checks: z.array(deliveryCheckSchema),
  artifacts: z.array(deliveryArtifactInputSchema),
});

export const submitWorkResponseSchema = z.object({
  deliveryId: z.number().int().positive(),
  issueStatus: issueStatusSchema,
});

export type DeliveryCheck = z.infer<typeof deliveryCheckSchema>;
export type DeliverySubmission = z.infer<typeof deliverySubmissionSchema>;
export type SubmitWorkResponse = z.infer<typeof submitWorkResponseSchema>;

// Run-bound structured questions (Phase 2, 2D; service-level only until
// activation in 4C). Only the fenced live run owner may ask: the owner
// comes from the authenticated token server-side, never from the
// payload, and `handoffMd` is required together with the run reference
// so the next attempt inherits exactly what this attempt left behind.
// The question is recorded against the originating run and the response
// is the shared `issueQuestionResponseSchema` shape (with `runId` set);
// the human recommendation stays optional, as on the legacy path.
export const askRunQuestionRequestSchema = z.object({
  questionMd: z.string().trim().min(1, 'Question is required'),
  options: z.array(z.string().trim().min(1)).optional(),
  recommendedDefaultMd: z.string().trim().min(1).nullable().optional(),
  handoffMd: z
    .string()
    .trim()
    .min(1, 'Handoff is required for a run-bound question')
    .max(4000, 'Handoff is too long'),
  usage: observedUsageSchema.optional(),
});

export type AskRunQuestionRequest = z.infer<typeof askRunQuestionRequestSchema>;

// Machine-readable managed-operation error codes (Phase 3A). Services
// attach a code to the `ApiError` they throw; the MCP adapter copies it
// into tool-error metadata (`_meta.errorCode`) so clients branch on the
// code, never on English message text. REST responses keep the existing
// `{ error: message }` shape and ignore the code.
export const managedErrorCodeSchema = z.enum([
  'NOT_ELIGIBLE',
  'STALE_RUN',
  'NOT_OWNER',
  'CAPACITY',
  'SCOPE_CHANGED',
  'REQUEST_MISMATCH',
  'UNSUPPORTED_PROTOCOL',
  'INVALID_RESULT',
  // 5B: required context content alone exceeds the 24 KiB prompt budget
  // at approval, or later required decisions/handoff outgrow it. Typed
  // hold for human consolidation — never a silently truncated prompt.
  'CONTEXT_BUDGET_EXCEEDED',
]);

export type ManagedErrorCode = z.infer<typeof managedErrorCodeSchema>;

// Pull-request link schemas (Task 2.5). Manual URL linking is the only
// REST entry point; `repositoryId` is optional because a GitHub PR URL
// resolves its repository by `github_full_name` when registered.
export const linkPullRequestByUrlRequestSchema = z.object({
  url: z.string().trim().min(1, 'URL is required'),
  repositoryId: positiveIntSchema('Repository id').optional(),
});

// Sub-issue progress (TB-3): `done`/`cancelled` count direct sub-issues in
// those states; `total` is the direct sub-issue count. Terminal progress is
// `done + cancelled` because the parent rollup treats both as finished.
export const subIssueCountsSchema = z.object({
  total: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
});

export const issueResponseSchema = z.object({
  id: z.number(),
  projectId: z.number(),
  key: z.string(),
  kind: issueKindSchema,
  sourceIssueId: z.number().nullable(),
  sourceKey: z.string().nullable(),
  title: z.string(),
  descriptionMd: z.string(),
  acceptanceCriteriaMd: z.string().nullable(),
  status: issueStatusSchema,
  priority: prioritySchema,
  labels: z.array(z.string()),
  assigneeKind: assigneeKindSchema,
  claimedAt: z.string().nullable(),
  heartbeatAt: z.string().nullable(),
  parentId: z.number().nullable(),
  parentKey: z.string().nullable(),
  subIssueCounts: subIssueCountsSchema,
  // Its project's execution mode (4C): list consumers skip
  // managed-family issues explicitly instead of failing legacy claims.
  executionMode: executionModeSchema,
  // Factory start mode written on create. An omitted value uses the
  // project's factory-profile default, or autonomous when no profile
  // exists. Approval snapshots the stored value onto the work order.
  startMode: startModeSchema,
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
  actorKind: authorKindSchema.nullable(),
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
  // Direct sub-issues (TB-3), ordered by id; empty for a sub-issue itself.
  subIssues: z.array(issueListItemResponseSchema),
});
export type IssueStatus = z.infer<typeof issueStatusSchema>;
export type IssueKind = z.infer<typeof issueKindSchema>;
export type Priority = z.infer<typeof prioritySchema>;
export type AssigneeKind = z.infer<typeof assigneeKindSchema>;
export type AuthorKind = z.infer<typeof authorKindSchema>;
export type PrState = z.infer<typeof prStateSchema>;
export type CreateIssueRequest = z.infer<typeof createIssueRequestSchema>;
export type UpdateIssueRequest = z.infer<typeof updateIssueRequestSchema>;
export type IssueResponse = z.infer<typeof issueResponseSchema>;
export type CommentResponse = z.infer<typeof commentResponseSchema>;
export type ActivityResponse = z.infer<typeof activityResponseSchema>;
export type PullRequestResponse = z.infer<typeof pullRequestResponseSchema>;
export type IssueQuestionResponse = z.infer<typeof issueQuestionResponseSchema>;
export type TimelineItem = z.infer<typeof timelineItemSchema>;
export type IssueListItemResponse = z.infer<typeof issueListItemResponseSchema>;
export type IssueDetailResponse = z.infer<typeof issueDetailResponseSchema>;
export type SubIssueCounts = z.infer<typeof subIssueCountsSchema>;

// MCP tool schemas (Task 3.2). Tool inputs are the snake_case agent-facing
// layer from the plan's Service Contracts table; handlers in
// `src/server/mcp/tools.ts` translate them to the camelCase service inputs
// (`project_key` resolves to a project id by `keyPrefix` there). Outputs
// reuse the REST response schemas above, so MCP structured content and REST
// bodies share one shape; `structuredContent` is always an object root
// (lists wrap their rows: `{ projects }`, `{ repositories }`, `{ issues }`).

export const mcpListProjectsInputSchema = z.object({});

export const mcpCreateProjectInputSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  slug: z.string().trim().min(1, 'Slug is required'),
  key_prefix: keyPrefixSchema,
  description_md: z.string().optional(),
  on_pr_merged: onPrMergedSchema.optional(),
  default_repository_ids: repositoryIdsSchema,
});

export const mcpListRepositoriesInputSchema = z.object({});

export const mcpRegisterRepositoryInputSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  slug: z.string().trim().min(1, 'Slug is required'),
  git_url: nullableNonEmptyString('Git URL must not be empty'),
  folder_hint: nullableNonEmptyString('Folder hint must not be empty'),
  default_branch: z.string().trim().min(1, 'Default branch is required').optional(),
  description_md: z.string().optional(),
});

export const mcpUpdateRepositoryInputSchema = z.object({
  id: positiveIntSchema('Repository id'),
  name: z.string().trim().min(1, 'Name is required').optional(),
  slug: z.string().trim().min(1, 'Slug is required').optional(),
  git_url: nullableNonEmptyString('Git URL must not be empty'),
  folder_hint: nullableNonEmptyString('Folder hint must not be empty'),
  default_branch: z.string().trim().min(1, 'Default branch is required').optional(),
  description_md: z.string().optional(),
});

export const mcpCreateIssueInputSchema = z.object({
  // Optional only because `parent_key` supplies the project (the sub inherits
  // it); the tool handler rejects a call carrying neither.
  project_key: z.string().trim().min(1, 'Project key is required').optional(),
  title: z.string().trim().min(1, 'Title is required'),
  description_md: z.string().optional(),
  acceptance_criteria_md: z.string().nullable().optional(),
  priority: prioritySchema.optional(),
  labels: z.array(z.string()).optional(),
  assignee_kind: assigneeKindSchema.optional(),
  repository_ids: repositoryIdsSchema,
  // TB-3: create as a sub-issue of this parent issue key (e.g. `IS-1`).
  parent_key: z.string().trim().min(1, 'Parent key is required').optional(),
});

export const mcpListIssuesInputSchema = z.object({
  project_key: z.string().trim().min(1, 'Project key is required').optional(),
  status: issueStatusSchema.optional(),
  repository_id: positiveIntSchema('Repository id').optional(),
  assignee_kind: assigneeKindSchema.optional(),
  search: z.string().optional(),
});

export const mcpGetIssueInputSchema = z.object({
  issue_key: z.string().trim().min(1, 'Issue key is required'),
});

export const mcpUpdateIssueInputSchema = z.object({
  issue_key: z.string().trim().min(1, 'Issue key is required'),
  title: z.string().trim().min(1, 'Title is required').optional(),
  description_md: z.string().optional(),
  acceptance_criteria_md: z.string().nullable().optional(),
  status: issueStatusSchema.optional(),
  priority: prioritySchema.optional(),
  labels: z.array(z.string()).optional(),
  assignee_kind: assigneeKindSchema.optional(),
  // TB-3: a parent key attaches this issue as a sub-issue; null detaches it.
  parent_key: z.string().trim().min(1, 'Parent key is required').nullable().optional(),
  // Removed. Declared so the key is not stripped as unknown: the tool
  // refuses any call that sends it.
  if_claimed_at: z.unknown().optional(),
});

export const mcpAddCommentInputSchema = z.object({
  issue_key: z.string().trim().min(1, 'Issue key is required'),
  body_md: z.string().trim().min(1, 'Comment body is required'),
});

export const mcpClaimIssueInputSchema = z.object({
  issue_key: z.string().trim().min(1, 'Issue key is required'),
});

export const mcpHeartbeatIssueInputSchema = z.object({
  issue_key: z.string().trim().min(1, 'Issue key is required'),
});

export const mcpCompleteIssueInputSchema = z.object({
  issue_key: z.string().trim().min(1, 'Issue key is required'),
  summary: z.string().trim().min(1, 'Summary is required'),
  pull_request_urls: z.array(z.string().trim().min(1)).optional(),
});

// `ask_question` carries two modes (3A): the legacy shape
// (`issue_key` + question, unchanged) and the managed run-bound shape
// (`run_id` + `request_id` + `handoff_md`, required together). Mixing
// the modes is rejected so a managed question can never be recorded
// unscoped, and a legacy ask can never drive managed work. Owner fields
// are never accepted here: Zod strips unknown keys and the fence owner
// always comes from the authenticated bearer token server-side.
// Wire shape of `observedUsageSchema` (6B) for the terminal managed
// operations; snake_case per the MCP convention.
export const mcpObservedUsageSchema = z
  .object({
    provider: z.string().trim().min(1).max(64).optional(),
    model: z.string().trim().min(1).max(128).optional(),
    input_tokens: z.number().int().nonnegative().optional(),
    output_tokens: z.number().int().nonnegative().optional(),
    prompt_bytes: z.number().int().nonnegative().optional(),
    duration_ms: z.number().int().nonnegative().optional(),
    cost_micros: z.number().int().nonnegative().optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, 'Currency must be a three-letter uppercase code')
      .optional(),
    measurement_source: usageMeasurementSourceSchema.optional(),
  })
  .superRefine((usage, ctx) => {
    if (usage.cost_micros !== undefined) {
      if (usage.currency === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['currency'],
          message: 'A priced usage measurement requires a currency',
        });
      }
      if (usage.measurement_source === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['measurement_source'],
          message: 'A priced usage measurement requires a measurement source',
        });
      }
    }
  });

export type McpObservedUsage = z.infer<typeof mcpObservedUsageSchema>;

export const mcpAskQuestionInputSchema = z
  .object({
    issue_key: z.string().trim().min(1, 'Issue key is required').optional(),
    question_md: z.string().trim().min(1, 'Question is required'),
    options: z.array(z.string().trim().min(1)).optional(),
    recommended_default_md: z.string().trim().min(1).nullable().optional(),
    run_id: positiveIntSchema('Run id').optional(),
    request_id: z.uuid().optional(),
    handoff_md: z
      .string()
      .trim()
      .min(1, 'Handoff is required for a run-bound question')
      .max(4000, 'Handoff is too long')
      .optional(),
    usage: mcpObservedUsageSchema.optional(),
  })
  .superRefine((input, ctx) => {
    const managedParts = [input.run_id, input.request_id, input.handoff_md].filter(
      (value) => value !== undefined,
    );
    if (managedParts.length > 0) {
      if (managedParts.length < 3) {
        ctx.addIssue({
          code: 'custom',
          path: ['run_id'],
          message: 'run_id, request_id and handoff_md are required together for a managed question',
        });
      }
      if (input.issue_key !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['issue_key'],
          message: 'issue_key belongs to the legacy ask_question shape; omit it when run_id is given',
        });
      }
    } else if (input.issue_key === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['issue_key'],
        message: 'Issue key is required',
      });
    }
  });

export const mcpLinkPullRequestInputSchema = z.object({
  issue_key: z.string().trim().min(1, 'Issue key is required'),
  url: z.string().trim().min(1, 'URL is required'),
  repository_id: positiveIntSchema('Repository id').optional(),
});

export const mcpGetIssueContextInputSchema = z.object({
  issue_key: z.string().trim().min(1, 'Issue key is required'),
});

// Compact issue reference used for parent/sibling/sub-issue context (TB-3).
export const issueContextSummarySchema = z.object({
  key: z.string(),
  title: z.string(),
  status: issueStatusSchema,
});

export const issueContextResponseSchema = z.object({
  issue: z.object({
    key: z.string(),
    title: z.string(),
    descriptionMd: z.string(),
    acceptanceCriteriaMd: z.string().nullable(),
    status: issueStatusSchema,
    priority: prioritySchema,
  }),
  // TB-3: the parent when this issue is a sub-issue, else null.
  parent: issueContextSummarySchema.nullable(),
  // TB-3: other sub-issues of the same parent (empty for a top-level issue).
  siblings: z.array(issueContextSummarySchema),
  // TB-3: direct sub-issues when this issue is a parent (empty for a sub).
  subIssues: z.array(issueContextSummarySchema),
  subIssueCounts: subIssueCountsSchema,
  repositories: z.array(
    z.object({
      id: z.number(),
      slug: z.string(),
      name: z.string(),
      githubFullName: z.string().nullable(),
      folderHint: z.string().nullable(),
      defaultBranch: z.string(),
    }),
  ),
  pullRequests: z.array(
    z.object({
      state: prStateSchema,
      url: z.string(),
      branch: z.string().nullable(),
    }),
  ),
  pendingQuestion: issueQuestionResponseSchema.nullable(),
  lastAnsweredQuestion: issueQuestionResponseSchema.nullable(),
  recentComments: z.array(commentResponseSchema),
  instruction: z.string(),
  // The one authoritative rendering (server `renderIssueContextPrompt`),
  // identical to the `work_on_issue` prompt body. Required so clients
  // (notably the runner) detect old servers instead of re-rendering a
  // divergent copy locally. The prompt is rendered from the service
  // context, never recursively from this output.
  prompt: z.string().min(1),
});

export type IssueContextResponse = z.infer<typeof issueContextResponseSchema>;
export type IssueContextSummary = z.infer<typeof issueContextSummarySchema>;

// Managed work operations over MCP (Phase 3A; test-only until 4C
// activation). Inputs are snake_case per CONTRACT; `request_id` is a
// client-generated UUID per logical mutation, reused only on transport
// retry. Acquisition outputs reuse `acquisitionResponseSchema` (a named
// ineligible start is a conflict error; an empty `claim_next_issue`
// poll returns `{ work: null, retryAfterMs }`). `get_work_context`
// honors `since_version` from 5B: equal to the issue's current
// `contextVersion` (checked after the full owner/fence checks) answers
// `{ unchanged: true, contextVersion }`; an older, future, or omitted
// version returns the full bounded context.
export const mcpStartWorkInputSchema = z.object({
  issue_key: z.string().trim().min(1, 'Issue key is required'),
  agent_id: positiveIntSchema('Agent id'),
  request_id: z.uuid(),
});

export const mcpClaimNextIssueInputSchema = z.object({
  agent_id: positiveIntSchema('Agent id'),
  project_key: z.string().trim().min(1, 'Project key is required').optional(),
  request_id: z.uuid(),
});

// Wake hints (Phase 7, 7D): `wait_for_work` is a bounded long-poll hint,
// never work itself. It returns only the per-project queue-revision map
// plus `changed`; a changed hint merely tells an idle consumer to
// re-enter the authoritative acquisition path, which still decides
// eligibility under locks. `after_revision` is the map the caller last
// saw, keyed by project id (string keys on the wire) — a per-project
// map, never a cross-project maximum that would hide a bump in a
// quieter project. `timeout_ms` is clamped server-side to 15 seconds.
export const WAIT_FOR_WORK_MAX_TIMEOUT_MS = 15_000;

export const waitQueueRevisionSchema = z.record(
  z.string(),
  z.number().int().nonnegative(),
);

export const mcpWaitForWorkInputSchema = z.object({
  agent_id: positiveIntSchema('Agent id'),
  project_key: z.string().trim().min(1, 'Project key is required').optional(),
  after_revision: waitQueueRevisionSchema.optional(),
  timeout_ms: z.number().int().nonnegative().optional(),
});

export const waitForWorkResponseSchema = z.object({
  revision: waitQueueRevisionSchema,
  changed: z.boolean(),
});

export const waitForWorkRequestSchema = z.object({
  agentId: positiveIntSchema('Agent id'),
  projectKey: z.string().trim().min(1, 'Project key is required').optional(),
  afterRevision: waitQueueRevisionSchema.optional(),
  timeoutMs: z.number().int().nonnegative().optional(),
});

export const mcpGetWorkContextInputSchema = z.object({
  run_id: positiveIntSchema('Run id'),
  since_version: positiveIntSchema('Since version').optional(),
});

export const mcpHeartbeatRunInputSchema = z.object({
  run_id: positiveIntSchema('Run id'),
  request_id: z.uuid(),
});

export const mcpReportProgressInputSchema = z.object({
  run_id: positiveIntSchema('Run id'),
  request_id: z.uuid(),
  summary: z.string().min(1, 'Progress summary is required').max(4000, 'Progress summary is too long'),
});

export const mcpReleaseWorkInputSchema = z.object({
  run_id: positiveIntSchema('Run id'),
  request_id: z.uuid(),
  reason: releaseReasonSchema,
  retryable: z.boolean(),
  usage: mcpObservedUsageSchema.optional(),
});

// `submit_work` wire input (4A): snake_case per CONTRACT, including the
// nested submission (`criterion_id`, `repository_id`, `head_sha`). The
// handler translates to the camelCase service submission; exact-set and
// bound validation lives in the deliveries service so failures carry
// `INVALID_RESULT` in `_meta.errorCode` over the transport. Owner fields
// are never accepted: ownership comes from the bearer token server-side.
export const mcpDeliveryCheckInputSchema = z.object({
  criterion_id: z.string(),
  result: deliveryCheckResultSchema,
  evidence: z.string(),
});

export const mcpDeliveryArtifactInputSchema = z.object({
  role: z.string(),
  kind: workArtifactKindSchema,
  value: z.string(),
  repository_id: positiveIntSchema('Repository id').optional(),
  head_sha: z.string().optional(),
});

export const mcpSubmitWorkInputSchema = z.object({
  run_id: positiveIntSchema('Run id'),
  request_id: z.uuid(),
  submission: z.object({
    summary: z.string(),
    checks: z.array(mcpDeliveryCheckInputSchema),
    artifacts: z.array(mcpDeliveryArtifactInputSchema),
  }),
  usage: mcpObservedUsageSchema.optional(),
});

// Follow-ups (Phase 5, 5C). A live run owner may capture an observed
// defect spotted while working. A likely duplicate of an open or
// recently closed issue in the same project is merged as a comment on
// that issue; otherwise a new unassigned backlog issue is created,
// linked `related_to` the source — never a sub-issue, a `blocks` edge,
// an approval, or a closing reference, so capturing a suggestion can
// never expand the approved scope or the queue. `repositoryIds` omitted
// defaults to the approved scope's repositories; explicit ids must stay
// inside that scope (enforced in the runs service). The response is the
// compact follow-up receipt: the created or matched issue plus the
// source and link ids a replay returns unchanged. `outcome` is
// `created` or `merged`; earlier fields stay valid for older runners.
export const createFollowupRequestSchema = z.object({
  title: z.string().trim().min(1, 'Title is required'),
  descriptionMd: z.string(),
  repositoryIds: z
    .array(positiveIntSchema('Repository id'))
    .optional(),
});

export const mcpCreateFollowupInputSchema = z.object({
  run_id: positiveIntSchema('Run id'),
  request_id: z.uuid(),
  title: z.string().trim().min(1, 'Title is required'),
  description_md: z.string(),
  repository_ids: z
    .array(positiveIntSchema('Repository id'))
    .optional(),
});

export const followupOutcomeSchema = z.enum(['created', 'merged']);

export const followupResponseSchema = z.object({
  issueId: z.number().int().positive(),
  key: z.string(),
  title: z.string(),
  status: issueStatusSchema,
  projectId: z.number().int().positive(),
  sourceIssueId: z.number().int().positive(),
  sourceKey: z.string(),
  linkId: z.number().int().positive(),
  repositoryIds: z.array(z.number().int().positive()),
  outcome: followupOutcomeSchema,
});

export type FollowupResponse = z.infer<typeof followupResponseSchema>;

export type WaitForWorkRequest = z.infer<typeof waitForWorkRequestSchema>;
export type WaitForWorkResponse = z.infer<typeof waitForWorkResponseSchema>;

// Versioned bounded context (Phase 5, 5B): owner-approved project
// guidance revisions and reviewed issue decisions. Guidance rows are
// immutable per revision (append-only, owner-only through the work
// routes); the newest revision is pinned into each new order snapshot
// and never swapped during a run. Decisions are concise reviewed facts
// — never transcript copies — recorded either from an answered question
// (`question`, carrying its question id) or directly by the owner
// (`owner`), keyed to the work order/scope they belong to, with
// `supersedesId` marking the decision a correction replaces.
export const issueDecisionSourceSchema = z.enum(['question', 'owner']);

export const projectGuidanceResponseSchema = z.object({
  id: z.number(),
  projectId: z.number(),
  revision: z.number().int().min(1),
  bodyMd: z.string(),
  approvedAt: z.string(),
});

export const appendProjectGuidanceRequestSchema = z.object({
  requestId: z.uuid(),
  bodyMd: z
    .string()
    .trim()
    .min(1, 'Guidance is required')
    .max(20000, 'Guidance is too long'),
});

export const issueDecisionResponseSchema = z.object({
  id: z.number(),
  issueId: z.number(),
  workOrderId: z.number().nullable(),
  scopeVersion: z.number().int().min(1),
  questionId: z.number().nullable(),
  sourceKind: issueDecisionSourceSchema,
  bodyMd: z.string(),
  supersedesId: z.number().nullable(),
  createdAt: z.string(),
});

export const appendIssueDecisionRequestSchema = z.object({
  requestId: z.uuid(),
  bodyMd: z
    .string()
    .trim()
    .min(1, 'Decision is required')
    .max(4000, 'Decision is too long'),
  questionId: positiveIntSchema('Question id').optional(),
  supersedesId: positiveIntSchema('Superseded decision id').optional(),
  workOrderId: positiveIntSchema('Work order id').optional(),
});

export type ProjectGuidanceResponse = z.infer<typeof projectGuidanceResponseSchema>;
export type AppendProjectGuidanceRequest = z.infer<typeof appendProjectGuidanceRequestSchema>;
export type IssueDecisionResponse = z.infer<typeof issueDecisionResponseSchema>;
export type AppendIssueDecisionRequest = z.infer<typeof appendIssueDecisionRequestSchema>;

// Work-context projections (5B): the pinned guidance, the previous
// attempt's handoff, known-good commit references carried from earlier
// deliveries (commit artifacts and verified PR head SHAs — data for the
// next session, never shell snippets to execute), dependency facts,
// linked PRs, explicit issue decisions, and how much optional history
// the byte budget omitted from the prompt (retrievable by issue key).
export const workContextIssueDecisionSchema = issueDecisionResponseSchema.extend({
  historical: z.boolean(),
  supersededById: z.number().nullable(),
});

export const workContextKnownGoodCommitSchema = z.object({
  repositoryId: z.number().nullable(),
  commitSha: z.string(),
  source: z.enum(['commit_artifact', 'pr_head_sha']),
});

export const workContextDependencySchema = z.object({
  linkId: z.number(),
  // Same literals as the stored `issue_links.kind` / request relations
  // (defined with the 5A schemas below); `relation` is from this issue.
  kind: z.enum(['blocks', 'related_to', 'duplicate_of']),
  relation: z.enum(['blocks', 'blocked_by', 'related_to', 'duplicate_of', 'has_duplicate']),
  otherKey: z.string(),
  otherTitle: z.string(),
  otherStatus: issueStatusSchema,
});

export const workContextHandoffSchema = z.object({
  runId: z.number(),
  attempt: z.number().int().min(1),
  handoffMd: z.string(),
});

export type WorkContextIssueDecision = z.infer<typeof workContextIssueDecisionSchema>;
export type WorkContextKnownGoodCommit = z.infer<typeof workContextKnownGoodCommitSchema>;
export type WorkContextDependency = z.infer<typeof workContextDependencySchema>;
export type WorkContextHandoff = z.infer<typeof workContextHandoffSchema>;

// One answered run-bound question on the current order: the specific
// human decision plus the originating attempt's handoff (2D). Scoped to
// the current order only — a superseded scope's decisions never appear.
export const workContextDecisionSchema = z.object({
  runId: z.number(),
  attempt: z.number().int().min(1),
  questionMd: z.string(),
  answerMd: z.string().nullable(),
  handoffMd: z.string().nullable(),
});

// Current-order requirements snapshot for `get_work_context`: what this
// attempt must satisfy (kind, criteria, required artifacts, review and
// attempt policy) without exposing the full stored order row.
export const workContextOrderSchema = z.object({
  kind: workOrderKindSchema,
  criteria: z.array(workOrderCriterionSchema),
  requiredArtifactRoles: z.array(workArtifactRoleSchema),
  requiresHumanReview: z.boolean(),
  maxAttempts: z.number().int().min(1),
  allowedRepositoryIds: z.array(z.number()),
  // Approved strict model policy and cycle limits (7A); null when the
  // snapshot carries none.
  modelPolicy: modelPolicySchema.nullable().optional(),
  requiredModelProfile: modelProfileTupleSchema.nullable().optional(),
  cycleLimits: cycleLimitsSchema.nullable().optional(),
});

export const workContextResponseSchema = workSchema.extend({
  family: z.object({
    parent: issueContextSummarySchema.nullable(),
    siblings: z.array(issueContextSummarySchema),
    subIssues: z.array(issueContextSummarySchema),
    subIssueCounts: subIssueCountsSchema,
  }),
  decisions: z.array(workContextDecisionSchema),
  order: workContextOrderSchema,
  // 5B additions: the guidance revision pinned in this order's snapshot
  // (null when the project had none at approval), the previous attempt's
  // handoff on this order, known-good commits from earlier deliveries,
  // dependency facts, linked PRs, explicit reviewed decisions (current
  // and historical labelled), and per-section omitted-history counts.
  guidance: z
    .object({
      revision: z.number().int().min(1),
      bodyMd: z.string(),
    })
    .nullable(),
  handoff: workContextHandoffSchema.nullable(),
  knownGoodCommits: z.array(workContextKnownGoodCommitSchema),
  dependencies: z.array(workContextDependencySchema),
  pullRequests: z.array(pullRequestResponseSchema),
  issueDecisions: z.array(workContextIssueDecisionSchema),
  omittedHistory: z.record(z.string(), z.number().int().nonnegative()),
  attachments: z.array(agentAttachmentMetaSchema).optional(),
});

// `since_version` equal to the current `contextVersion` (5B): the caller
// already holds this exact context. Older, future, or omitted versions
// always return the full response above. The owner/fence checks run
// before this shortcut on both paths.
export const workContextUnchangedSchema = z.object({
  unchanged: z.literal(true),
  contextVersion: z.number().int().min(1),
});

export const workContextResultSchema = z.union([
  workContextResponseSchema,
  workContextUnchangedSchema,
]);

export type WorkContextDecision = z.infer<typeof workContextDecisionSchema>;
export type WorkContextOrder = z.infer<typeof workContextOrderSchema>;
export type WorkContextResult = z.infer<typeof workContextResultSchema>;

// Server capabilities (wire contract v1). `get_capabilities` lets clients
// detect feature support from the server itself (after `tools/list`
// discovery) instead of guessing a deployment version from tool counts.
// `tools` carries the actual registered tool names.
export const mcpGetCapabilitiesInputSchema = z.object({});

export const capabilitiesResponseSchema = z.object({
  protocolVersion: z.literal(1),
  features: z.array(z.string()),
  tools: z.array(z.string()),
});

export type CapabilitiesResponse = z.infer<typeof capabilitiesResponseSchema>;

// Automation schemas (TB-4). A rule is name + enabled + trigger +
// AND-combined conditions + actions, evaluated server-side in creation
// order (later rules win on a shared field). Triggers/actions are a
// deliberately small v1 catalog; shapes are stored as jsonb and validated
// here so REST, MCP, and the engine share one contract.

export const automationTriggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('issue_created') }),
  z.object({ type: z.literal('status_changed'), status: issueStatusSchema }),
  z.object({ type: z.literal('pr_merged') }),
  z.object({ type: z.literal('agent_comment') }),
  z.object({ type: z.literal('agent_claimed') }),
  // Typed managed-run facts (Phase 7, 7D). These are additive trigger
  // names for real run lifecycle facts — they do not redefine the
  // historic `agent_claimed`/`agent_comment` triggers, and the
  // `work_submitted` automation trigger is not the inbox
  // `agent_completed` notification. Rules keep the managed action
  // restrictions (labels/priority/system notes only on managed work).
  z.object({ type: z.literal('run_started') }),
  z.object({ type: z.literal('work_submitted') }),
  z.object({ type: z.literal('question_opened') }),
]);

// Absent or null fields impose no condition; present fields must all match.
export const automationConditionsSchema = z.object({
  projectId: positiveIntSchema('Project id').nullable().optional(),
  labelIncludes: z.string().trim().min(1, 'Label is required').nullable().optional(),
  priority: prioritySchema.nullable().optional(),
  assigneeKind: assigneeKindSchema.nullable().optional(),
});

export const automationActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('set_status'), status: issueStatusSchema }),
  z.object({ type: z.literal('set_priority'), priority: prioritySchema }),
  z.object({ type: z.literal('add_label'), label: z.string().trim().min(1, 'Label is required') }),
  z.object({
    type: z.literal('set_assignee_kind'),
    assigneeKind: assigneeKindSchema,
  }),
  z.object({
    type: z.literal('post_comment'),
    bodyMd: z.string().trim().min(1, 'Comment body is required'),
  }),
]);

export const createAutomationRequestSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  enabled: z.boolean().optional(),
  trigger: automationTriggerSchema,
  conditions: automationConditionsSchema.optional(),
  actions: z.array(automationActionSchema).min(1, 'At least one action is required'),
});

export const updateAutomationRequestSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').optional(),
  enabled: z.boolean().optional(),
  trigger: automationTriggerSchema.optional(),
  conditions: automationConditionsSchema.optional(),
  actions: z.array(automationActionSchema).min(1, 'At least one action is required').optional(),
});

export const automationResponseSchema = z.object({
  id: z.number(),
  name: z.string(),
  enabled: z.boolean(),
  trigger: automationTriggerSchema,
  conditions: automationConditionsSchema,
  actions: z.array(automationActionSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type AutomationTrigger = z.infer<typeof automationTriggerSchema>;
export type AutomationConditions = z.infer<typeof automationConditionsSchema>;
export type AutomationAction = z.infer<typeof automationActionSchema>;
export type AutomationResponse = z.infer<typeof automationResponseSchema>;

// Automation MCP schemas (TB-4). Snake_case agent-facing layer mirroring
// the REST shapes above; handlers translate to the camelCase service
// inputs. `conditions.project_id` is the numeric project id (agents can
// resolve it via `list_projects`).

export const mcpListAutomationsInputSchema = z.object({});

export const mcpAutomationConditionsSchema = z.object({
  project_id: positiveIntSchema('Project id').nullable().optional(),
  label_includes: z.string().trim().min(1, 'Label is required').nullable().optional(),
  priority: prioritySchema.nullable().optional(),
  assignee_kind: assigneeKindSchema.nullable().optional(),
});

export const mcpAutomationActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('set_status'), status: issueStatusSchema }),
  z.object({ type: z.literal('set_priority'), priority: prioritySchema }),
  z.object({ type: z.literal('add_label'), label: z.string().trim().min(1, 'Label is required') }),
  z.object({
    type: z.literal('set_assignee_kind'),
    assignee_kind: assigneeKindSchema,
  }),
  z.object({
    type: z.literal('post_comment'),
    body_md: z.string().trim().min(1, 'Comment body is required'),
  }),
]);

export const mcpCreateAutomationInputSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  enabled: z.boolean().optional(),
  trigger: automationTriggerSchema,
  conditions: mcpAutomationConditionsSchema.optional(),
  actions: z.array(mcpAutomationActionSchema).min(1, 'At least one action is required'),
});

export const mcpUpdateAutomationInputSchema = z.object({
  id: positiveIntSchema('Automation id'),
  name: z.string().trim().min(1, 'Name is required').optional(),
  enabled: z.boolean().optional(),
  trigger: automationTriggerSchema.optional(),
  conditions: mcpAutomationConditionsSchema.optional(),
  actions: z.array(mcpAutomationActionSchema).min(1, 'At least one action is required').optional(),
});

export const mcpDeleteAutomationInputSchema = z.object({
  id: positiveIntSchema('Automation id'),
});

// GitHub picker schemas (Task 4.2). The list endpoint returns the client's
// normalized installation repositories verbatim; the import endpoint takes
// the selected GitHub ids and reports per-item outcomes in `failed` while
// the pinned `{ created, updated }` counters stay at the top level.
export const githubInstallationRepositorySchema = z.object({
  githubRepoId: positiveIntSchema('GitHub repository id'),
  fullName: z.string(),
  htmlUrl: z.string(),
  defaultBranch: z.string(),
  description: z.string().nullable(),
});

export const githubInstallationSchema = z.object({
  id: positiveIntSchema('GitHub installation id'),
  // Account the GitHub App is installed on (an organization, a user, or an
  // enterprise). Null when GitHub reports no account for the installation;
  // the web UI then falls back to the numeric installation id.
  accountLogin: z.string().min(1).nullable(),
  accountType: z.string().min(1).nullable(),
});

export const githubStatusResponseSchema = z.object({
  configured: z.boolean(),
  installations: z.array(githubInstallationSchema),
});

export const importRepositoriesRequestSchema = z.object({
  installationId: positiveIntSchema('GitHub installation id'),
  githubRepoIds: z.array(positiveIntSchema('GitHub repository id')),
});

export const importRepositoriesResponseSchema = z.object({
  created: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  failed: z.array(
    z.object({
      githubRepoId: positiveIntSchema('GitHub repository id'),
      error: z.string(),
    }),
  ),
});

export type GitHubInstallationRepositoryResponse = z.infer<
  typeof githubInstallationRepositorySchema
>;
export type GitHubInstallationResponse = z.infer<typeof githubInstallationSchema>;
export type GitHubStatusResponse = z.infer<typeof githubStatusResponseSchema>;
export type ImportRepositoriesResponse = z.infer<typeof importRepositoriesResponseSchema>;

// Insights schemas (TB-5). Read-only aggregation over the existing
// issue/activity/comment/PR history. Durations are milliseconds; a null
// average/median means "no sample in range yet" — the UI must render that
// as an honest empty state, never as 0. `rangeStart` is null for `all`.
// Stuck and open-PR counts describe the current moment (not the selected
// range), so the UI labels them as such.

export const insightsRangeSchema = z.enum(['7d', '30d', '90d', 'all']);

export const insightsFlowBucketSchema = z.object({
  weekStart: z.string(),
  created: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
});

export const insightsDurationStatsSchema = z.object({
  averageMs: z.number().nullable(),
  medianMs: z.number().nullable(),
  sampleCount: z.number().int().nonnegative(),
});

export const insightsTimeInStatusSchema = z.object({
  status: z.enum(['backlog', 'todo', 'in_progress', 'blocked', 'review']),
  averageMs: z.number().nullable(),
  sampleCount: z.number().int().nonnegative(),
});

export const insightsStuckIssueSchema = z.object({
  issueKey: z.string(),
  title: z.string(),
  status: issueStatusSchema,
  priority: prioritySchema,
  since: z.string(),
  ageMs: z.number().nonnegative(),
  olderThan7d: z.boolean(),
});

// Managed outcome measures (6B), computed from immutable attempt and
// delivery facts (`work_events`, `agent_runs` intervals/states,
// `work_orders` timestamps) — never from the issue's current
// assignee or first-done proxy. Every rate carries its numerator and
// denominator; `rate` is null at a zero denominator (never presented
// as 0 or 1). Outcomes are reported by acceptance time in the
// half-open window [rangeStart, generatedAt). Durations are
// milliseconds; costs are integer micros per currency.
export const managedRateSchema = z.object({
  numerator: z.number().int().nonnegative(),
  denominator: z.number().int().nonnegative(),
  rate: z.number().nullable(),
});

export const managedInsightsSchema = z.object({
  // First immutable work-event instant; cycles approved before it are
  // partial history and stay out of the rate denominators.
  coverageStart: z.string().nullable(),
  acceptedCycles: z.number().int().nonnegative(),
  partialHistoryAcceptedCycles: z.number().int().nonnegative(),
  firstPass: managedRateSchema,
  rework: managedRateSchema,
  intervention: managedRateSchema,
  reopen: managedRateSchema,
  activeTime: insightsDurationStatsSchema.extend({
    estimatedExpiredRunCount: z.number().int().nonnegative(),
  }),
  queueWait: insightsDurationStatsSchema,
  answerWait: insightsDurationStatsSchema,
  reviewWait: insightsDurationStatsSchema,
  costByCurrency: z.array(
    z.object({
      currency: z.string(),
      acceptedCycles: z.number().int().positive(),
      totalCostMicros: z.number().int().nonnegative(),
      costPerAcceptedCycleMicros: z.number().nonnegative(),
    }),
  ),
  costCoverage: z.object({
    acceptedCycles: z.number().int().nonnegative(),
    fullyPricedAcceptedCycles: z.number().int().nonnegative(),
    mixedCurrencyAcceptedCycles: z.number().int().nonnegative(),
  }),
  cancelledCycles: z.number().int().nonnegative(),
  runOutcomes: z.object({
    succeeded: z.number().int().nonnegative(),
    waitingAnswer: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    expired: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
    released: z.number().int().nonnegative(),
  }),
  openCycles: z.number().int().nonnegative(),
  byAgent: z.array(
    z.object({
      agentId: z.number(),
      agentDisplayName: z.string(),
      acceptedCycles: z.number().int().positive(),
    }),
  ),
});

export type ManagedRate = z.infer<typeof managedRateSchema>;
export type ManagedInsights = z.infer<typeof managedInsightsSchema>;

export const insightsResponseSchema = z.object({
  range: insightsRangeSchema,
  rangeStart: z.string().nullable(),
  generatedAt: z.string(),
  createdInRange: z.number().int().nonnegative(),
  completedInRange: z.number().int().nonnegative(),
  flow: z.array(insightsFlowBucketSchema),
  // Legacy proxy, labelled as such: first move to done per issue, not
  // managed accepted-cycle facts. Prefer `managed` for outcomes.
  leadTime: insightsDurationStatsSchema.extend({
    basis: z.literal('legacy_proxy'),
  }),
  timeInStatus: z.array(insightsTimeInStatusSchema),
  stuck: z.array(insightsStuckIssueSchema),
  stuckOlderThan3d: z.number().int().nonnegative(),
  stuckOlderThan7d: z.number().int().nonnegative(),
  prHandoff: z.object({
    // Legacy proxy, labelled as such: merged→done on the first-done
    // measure above, not managed acceptance facts.
    basis: z.literal('legacy_proxy'),
    averageMergedToDoneMs: z.number().nullable(),
    sampleCount: z.number().int().nonnegative(),
    openLinkedOlderThan7dCount: z.number().int().nonnegative(),
  }),
  agentThroughput: z.object({
    // Legacy proxy, labelled as such: completions are credited by the
    // issue's *current* assignee and the first move to done, not by
    // managed attempt facts. Prefer `managed` for accepted outcomes.
    basis: z.literal('legacy_proxy'),
    completedInRange: z.number().int().nonnegative(),
    averageClaimToCompletionMs: z.number().nullable(),
    claimDurationSampleCount: z.number().int().nonnegative(),
    agentCommentsInRange: z.number().int().nonnegative(),
  }),
  managed: managedInsightsSchema,
  byPriority: z.array(
    z.object({
      priority: prioritySchema,
      count: z.number().int().nonnegative(),
    }),
  ),
  topLabels: z.array(
    z.object({
      label: z.string(),
      count: z.number().int().positive(),
    }),
  ),
  byProject: z.array(
    z.object({
      projectId: z.number(),
      projectName: z.string(),
      projectKey: z.string(),
      count: z.number().int().positive(),
    }),
  ),
});

export type InsightsRange = z.infer<typeof insightsRangeSchema>;
export type InsightsResponse = z.infer<typeof insightsResponseSchema>;
// Inbox schemas (TB-2). Items are derived server-side from existing
// comments/activities (see `src/server/services/inbox.ts`); these schemas
// only describe the derived wire shape plus the read/snooze mutations the
// web UI drives. `sourceKind`+`sourceId` identify the originating
// comment/activity row — the join key into `inbox_states`.
export const inboxSourceKindSchema = z.enum(['comment', 'activity']);

export const inboxEventKindSchema = z.enum([
  'agent_comment',
  'agent_completion',
  'agent_claimed',
  'agent_status_changed',
  'pr_linked',
  'pr_merged',
  'issue_created',
]);

export const inboxGroupSchema = z.enum(['needs_review', 'other']);

export const snoozePresetSchema = z.enum(['tomorrow', 'next_week']);

export const inboxItemResponseSchema = z.object({
  sourceKind: inboxSourceKindSchema,
  sourceId: z.number(),
  kind: inboxEventKindSchema,
  group: inboxGroupSchema,
  issue: z.object({
    id: z.number(),
    key: z.string(),
    title: z.string(),
    status: issueStatusSchema,
  }),
  snippet: z.string().nullable(),
  pullRequestUrl: z.string().nullable(),
  fromStatus: issueStatusSchema.nullable(),
  toStatus: issueStatusSchema.nullable(),
  read: z.boolean(),
  readAt: z.string().nullable(),
  snoozedUntil: z.string().nullable(),
  createdAt: z.string(),
});

export const inboxUnreadCountResponseSchema = z.object({
  unreadCount: z.number().int().nonnegative(),
  // Unresolved operator actions (6A), counted separately from unread
  // history: marking items read never changes this number — only the
  // underlying answer/accept/stop/retry does.
  attentionCount: z.number().int().nonnegative(),
});

export const snoozeInboxItemRequestSchema = z.object({
  preset: snoozePresetSchema,
});

export const inboxActionResponseSchema = z.object({
  updated: z.number().int().nonnegative(),
});

export type InboxSourceKind = z.infer<typeof inboxSourceKindSchema>;
export type InboxEventKind = z.infer<typeof inboxEventKindSchema>;
export type InboxGroup = z.infer<typeof inboxGroupSchema>;
export type SnoozePreset = z.infer<typeof snoozePresetSchema>;
export type InboxItemResponse = z.infer<typeof inboxItemResponseSchema>;
export type InboxUnreadCountResponse = z.infer<typeof inboxUnreadCountResponseSchema>;
export type InboxActionResponse = z.infer<typeof inboxActionResponseSchema>;

// Human work controls (Phase 4, 4C activation). Session-owner surface
// mounted at `/api/v1/work`: project mode switches, agent pairing,
// approval of the inspected scope version, order lifecycle actions,
// manual delivery acceptance/revision, parent acknowledgment, and the
// explicit project reconcile. Every mutation carries a client-generated
// `requestId` UUID (reused only to replay the same logical operation);
// accept/revise additionally pin the expected delivery and scope
// versions so a stale screen conflicts instead of overwriting newer
// facts. No route here is destructive via GET, and machine (token)
// owners can never act through these schemas — the services require a
// `user:<id>` owner derived from the session server-side.
export const workActionSchema = z.enum([
  'approve',
  'stop',
  'cancel',
  'retry',
  'supersede',
  'accept',
  'revise',
  'acknowledge_children',
  // Independent review (7C): owner actions on a submitted delivery.
  'request_review',
  'cancel_review',
  // Owner exception: complete merged work without accepting a delivery.
  'mark_shipped',
  // Owner re-queue of one issue that has no live order.
  'queue',
]);

export const setProjectExecutionModeRequestSchema = z.object({
  mode: executionModeSchema,
  // Explicit confirmation is required by the service whenever the mode
  // actually changes; `false` is a client error, not a silent switch.
  confirm: z.boolean(),
  requestId: z.uuid(),
});

export const approveWorkOrderRequestSchema = z.object({
  requestId: z.uuid(),
  expectedScopeVersion: positiveIntSchema('Expected scope version'),
  kind: workOrderKindSchema.optional(),
  // Omitted snapshot: the server derives scope from the issue and the
  // project's repositories. Explicit snapshots stay valid for clients
  // that still send a fully specified order.
  snapshot: workOrderSnapshotSchema.optional(),
});

export const workOrderActionRequestSchema = z.object({
  requestId: z.uuid(),
});

export const acceptDeliveryRequestSchema = z.object({
  requestId: z.uuid(),
  expectedDeliveryId: positiveIntSchema('Expected delivery id'),
});

export const reviseDeliveryRequestSchema = z.object({
  requestId: z.uuid(),
  expectedScopeVersion: positiveIntSchema('Expected scope version'),
  expectedDeliveryId: positiveIntSchema('Expected delivery id').optional(),
  // Written feedback is mandatory: revision is how incomplete evidence
  // is answered, never an override of the acceptance gate.
  feedbackMd: z
    .string()
    .trim()
    .min(1, 'Revision feedback is required')
    .max(8000, 'Revision feedback is too long'),
  kind: workOrderKindSchema.optional(),
  snapshot: workOrderSnapshotSchema.optional(),
});

export const acknowledgeChildrenRequestSchema = z.object({
  requestId: z.uuid(),
  // The exact current direct child ids, and the exact cancelled subset
  // the owner is acknowledging. Both are revalidated server-side.
  childIds: z.array(positiveIntSchema('Child id')).min(1, 'At least one child id is required'),
  cancelledChildIds: z.array(positiveIntSchema('Cancelled child id')),
});

export const reconcileProjectWorkRequestSchema = z.object({
  requestId: z.uuid().optional(),
  limit: z
    .number()
    .int('Limit must be an integer')
    .min(1, 'Limit must be at least 1')
    .max(25, 'Limit must be at most 25')
    .optional(),
  // Resumable scan cursor (I7): resume strictly after this work
  // order id in the stable ascending-id submitted scan. Omit/null
  // starts from the lowest submitted order; the response's
  // `nextCursor` continues the scan until it is null.
  afterOrderId: positiveIntSchema('After order id').nullable().optional(),
});

// Agent registration view (4C): the stored profile plus the paired
// token's public metadata (never a hash or plaintext secret).
export const workAgentResponseSchema = agentResponseSchema.extend({
  tokenName: z.string().nullable(),
  tokenRevoked: z.boolean(),
});

export const deliveryArtifactViewSchema = z.object({
  role: z.string(),
  kind: workArtifactKindSchema,
  value: z.string(),
  repositoryId: z.number().nullable(),
  pullRequestId: z.number().nullable(),
  headSha: z.string().nullable(),
});

export const workDeliveryViewSchema = z.object({
  id: z.number(),
  runId: z.number(),
  orderId: z.number(),
  scopeVersion: z.number().int().min(1),
  summary: z.string(),
  checks: z.array(deliveryCheckSchema),
  artifacts: z.array(deliveryArtifactViewSchema),
  createdAt: z.string(),
});

export const workIssueChildViewSchema = z.object({
  id: z.number(),
  key: z.string(),
  title: z.string(),
  status: issueStatusSchema,
});

// Independent review (Phase 7, 7C). A review request binds one
// immutable delivered revision (delivery + revision digest: delivery
// identity, scope version, implementer run/agent/token, checks and
// artifacts including claimed head SHAs) to a distinct review issue
// linked `related_to` the source — never a sub-issue, so the review
// can never roll up into source completion. The reviewer must be a
// different registered agent (and token) than the implementer, on a
// fresh run, under the same exact profile for strict work; the
// verdict is a recorded fact (`pass | changes_requested |
// inconclusive`) carried by the review order's `verdict` report
// artifact — it is explicitly not source acceptance.
export const reviewVerdictSchema = z.enum(['pass', 'changes_requested', 'inconclusive']);

export const reviewRequestStateSchema = z.enum([
  'pending',
  'decided',
  'invalidated',
  'cancelled',
]);

export const reviewAuthorizationSchema = z.enum(['preapproved', 'owner_at_review']);

export const reviewFindingSchema = z
  .object({
    criterionId: z.string().trim().min(1, 'Finding criterion id is required').max(64).optional(),
    path: z.string().trim().min(1, 'Finding path is required').max(500).optional(),
    // Line in the reviewed head revision; lets the GitHub review anchor
    // the finding inline. Ignored without a path.
    line: z.number().int().positive().optional(),
    message: z.string().trim().min(1, 'Finding message is required').max(2000),
  })
  .superRefine((finding, ctx) => {
    if (finding.criterionId === undefined && finding.path === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['criterionId'],
        message: 'A finding must reference a criterion id and/or a path',
      });
    }
  });

export const reviewVerdictDocumentSchema = z
  .object({
    verdict: reviewVerdictSchema,
    summary: z.string().trim().min(1, 'Verdict summary is required').max(4000),
    findings: z.array(reviewFindingSchema).max(32).default([]),
  })
  .superRefine((doc, ctx) => {
    if (doc.verdict === 'changes_requested' && doc.findings.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['findings'],
        message: 'A changes_requested verdict requires at least one finding',
      });
    }
  });

export const reviewRequestResponseSchema = z.object({
  id: z.number(),
  deliveryId: z.number(),
  revisionDigest: z.string(),
  sourceIssueId: z.number(),
  sourceKey: z.string(),
  sourceOrderId: z.number(),
  reviewIssueId: z.number(),
  reviewKey: z.string(),
  reviewOrderId: z.number().nullable(),
  implementerAgentId: z.number(),
  reviewerAgentId: z.number().nullable(),
  state: reviewRequestStateSchema,
  verdict: reviewVerdictSchema.nullable(),
  summary: z.string().nullable(),
  findings: z.array(reviewFindingSchema),
  authorization: reviewAuthorizationSchema,
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const requestReviewRequestSchema = z.object({
  requestId: z.uuid(),
  // Explicit exact/inherit policy for the review order when the source
  // snapshot cannot supply one (allowed/none). Approval-time strict
  // resolution still applies: a review order never snapshots `allowed`.
  modelPolicy: modelPolicySchema.optional(),
});

export const requestFullQaRequestSchema = z.object({
  requestId: z.uuid(),
});
export type RequestFullQaRequest = z.infer<typeof requestFullQaRequestSchema>;

export const cancelReviewRequestSchema = z.object({
  requestId: z.uuid(),
});

export type ReviewVerdict = z.infer<typeof reviewVerdictSchema>;
export type ReviewFinding = z.infer<typeof reviewFindingSchema>;
export type ReviewVerdictDocument = z.infer<typeof reviewVerdictDocumentSchema>;

// ---------------------------------------------------------------------------
// Why queued work has not started
// ---------------------------------------------------------------------------

/** Why a runner is not claiming. A closed set: no CLI output reaches the server. */
export const runnerPauseReasonSchema = z.enum(['usage_cap', 'account_limit']);
export type RunnerPauseReason = z.infer<typeof runnerPauseReasonSchema>;

export const mcpReportRunnerPauseInputSchema = z.object({
  reason: runnerPauseReasonSchema,
  until: z.string().datetime({ message: 'until must be an ISO 8601 UTC time' }),
});
export type ReportRunnerPauseRequest = z.infer<typeof mcpReportRunnerPauseInputSchema>;

export const reportRunnerPauseResponseSchema = z.object({ pausedUntil: z.string() });

export const waitingReasonSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('project_paused') }),
  z.object({
    kind: z.literal('prerequisites'),
    issues: z.array(z.object({ key: z.string(), status: z.string() })).min(1),
  }),
  z.object({ kind: z.literal('duplicate'), key: z.string() }),
  z.object({ kind: z.literal('scope_changed') }),
  z.object({ kind: z.literal('missing_repository') }),
  z.object({ kind: z.literal('retry_wait'), until: z.string() }),
  z.object({ kind: z.literal('no_agent') }),
  z.object({ kind: z.literal('no_reviewer') }),
  z.object({ kind: z.literal('busy') }),
  z.object({ kind: z.literal('paused'), cause: runnerPauseReasonSchema, until: z.string() }),
  z.object({ kind: z.literal('offline') }),
]);
export type WaitingReason = z.infer<typeof waitingReasonSchema>;

export const workIssueStepSchema = z.object({
  id: z.number(),
  key: z.string(),
  kind: z.enum(['review_step', 'qa_step']),
  title: z.string(),
  status: issueStatusSchema,
  orderId: z.number().nullable(),
  orderState: workOrderStateSchema.nullable(),
  holdReason: z.string().nullable(),
  agentDisplayName: z.string().nullable(),
  runState: agentRunStateSchema.nullable(),
  // Clock expiry leaves the stored run `running` until acquire or
  // reconcile reaps it; the source page still has to treat it as expired.
  runExpired: z.boolean(),
  openQuestion: issueQuestionResponseSchema.nullable(),
  review: z
    .object({
      state: reviewRequestStateSchema,
      verdict: reviewVerdictSchema.nullable(),
      summary: z.string().nullable(),
      findings: z.array(reviewFindingSchema),
    })
    .nullable(),
  qa: z
    .object({
      summary: z.string().nullable(),
      checks: z.array(deliveryCheckSchema),
      level: qaLevelSchema.nullable(),
    })
    .nullable(),
  followups: z.array(
    z.object({
      outcome: followupOutcomeSchema,
      issueId: z.number().int().positive(),
      key: z.string(),
      title: z.string(),
    }),
  ),
});
export type WorkIssueStep = z.infer<typeof workIssueStepSchema>;

// The owner issue view behind GET /work/issues/:id: current order and
// its immutable scope, last run, the delivery under review, the gate
// verdicts (automatic vs manual acceptance), and the actions the
// server says are currently available. `blockedReasons` is the 4B
// automatic-acceptance verdict; `acceptBlockedReasons` is the manual
// subset (human-review/policy/kind gates drop out, evidence gates do
// not). `mergeWaitReason` says why auto-merge is waiting when only the
// merge evidence is missing. Views are reads only — no GET here launches or mutates work.
export const workIssueViewResponseSchema = z.object({
  issue: z.object({
    id: z.number(),
    key: z.string(),
    title: z.string(),
    descriptionMd: z.string(),
    acceptanceCriteriaMd: z.string().nullable(),
    status: issueStatusSchema,
    assigneeKind: assigneeKindSchema,
    scopeVersion: z.number().int().min(1),
    contextVersion: z.number().int().min(1),
    executionMode: executionModeSchema,
  }),
  project: z.object({
    id: z.number(),
    keyPrefix: z.string(),
    executionMode: executionModeSchema,
    onPrMerged: onPrMergedSchema,
  }),
  currentOrder: workOrderResponseSchema.nullable(),
  lastRun: agentRunResponseSchema.nullable(),
  delivery: workDeliveryViewSchema.nullable(),
  openQuestion: issueQuestionResponseSchema.nullable(),
  blockedReasons: z.array(z.string()),
  acceptBlockedReasons: z.array(z.string()),
  mergeWaitReason: z.enum(['no_checks']).nullable(),
  availableActions: z.array(workActionSchema),
  children: z.array(workIssueChildViewSchema),
  subIssueCounts: subIssueCountsSchema,
  // Independent review of the delivery under review (7C): the request
  // bound to the exact current revision digest, or null. The manual
  // flag is true when the gate is unmet and no eligible independent
  // reviewer is currently registered — the work waits for manual
  // review, never a lowered policy.
  independentReview: reviewRequestResponseSchema.nullable(),
  independentReviewManualRequired: z.boolean(),
  // Merged pull requests that "mark as shipped" would name; empty when
  // the action is unavailable.
  mergedPullRequests: z.array(z.string()),
  // The issue is done because the owner marked it as shipped.
  markedShipped: z.boolean(),
  // Why Queue for an agent is unavailable when there is no live order
  // and the issue is not done. Null when the button is offered, a live
  // order exists, or the issue is done.
  queueBlockedReason: z.string().nullable(),
  // Why the queued order has not started, when the server knows.
  waiting: waitingReasonSchema.nullable(),
  // Review and QA steps of this source issue, oldest first, including
  // superseded and cancelled attempts.
  steps: z.array(workIssueStepSchema),
  // True when the owner may queue a full QA of the latest merged delivery.
  canRequestFullQa: z.boolean(),
});

export type WorkAction = z.infer<typeof workActionSchema>;
export type SetProjectExecutionModeRequest = z.infer<
  typeof setProjectExecutionModeRequestSchema
>;
export type WorkAgentResponse = z.infer<typeof workAgentResponseSchema>;
export type WorkIssueViewResponse = z.infer<typeof workIssueViewResponseSchema>;

// Issue dependency links (Phase 5, 5A). Stored rows are canonical:
// `blocks(source, target)` means the source must be `done` before the
// target may be acquired; `related_to` is stored with sorted ids;
// `duplicate_of(source, target)` marks the source as a duplicate of the
// canonical target. `blocked_by` / `has_duplicate` exist only as
// request/presentation synonyms normalized to the canonical row — never
// as a second stored row. Link mutations are owner-only (session, via
// the work routes) and receipted by `requestId`; deleting an
// unresolved scheduling link requires explicit `confirmUnresolved`.
export const issueLinkKindSchema = z.enum(['blocks', 'related_to', 'duplicate_of']);

export const issueLinkRelationSchema = z.enum([
  'blocks',
  'blocked_by',
  'related_to',
  'duplicate_of',
  'has_duplicate',
]);

export const createIssueLinkRequestSchema = z.object({
  requestId: z.uuid(),
  otherIssueId: positiveIntSchema('Other issue id'),
  relation: issueLinkRelationSchema,
});

export const deleteIssueLinkRequestSchema = z.object({
  requestId: z.uuid(),
  confirmUnresolved: z.boolean().optional(),
});

export const issueLinkResponseSchema = z.object({
  id: z.number(),
  kind: issueLinkKindSchema,
  sourceId: z.number(),
  targetId: z.number(),
  sourceKey: z.string(),
  targetKey: z.string(),
  sourceTitle: z.string(),
  targetTitle: z.string(),
  sourceStatus: issueStatusSchema,
  targetStatus: issueStatusSchema,
  createdAt: z.string(),
});

export type IssueLinkKind = z.infer<typeof issueLinkKindSchema>;
export type IssueLinkRelation = z.infer<typeof issueLinkRelationSchema>;
export type IssueLinkResponse = z.infer<typeof issueLinkResponseSchema>;

// Operator work overview (Phase 6, 6A). One derived primary location per
// issue — needsAttention (an owner decision or blocker is unresolved),
// running (a live, unexpired attempt), ready (structurally eligible for
// an agent, dependency-free), delivered (submitted and waiting on a
// verified merge), or recentlyAccepted — never a stored copy and never
// two sections at once. Each section is bounded (25 items per page)
// with its total and a stable per-section continuation offset. Items
// name the specific pending person, criterion, role or blocker; the
// detail page behind each item stays the authoritative action surface.
export const workOverviewSectionSchema = z.enum([
  'needsAttention',
  'running',
  'ready',
  'delivered',
  'recentlyAccepted',
]);

export const workOverviewAttentionKindSchema = z.enum([
  'open_question',
  'held',
  'expired_run',
  'failed_evidence',
  'owner_review',
  'scope_changed',
  'dependency_waiting',
  'duplicate_of',
  'missing_repository',
  'retry_cooldown',
  'context_budget_hold',
  // 7A: queued strict work whose required model profile no registered
  // enabled agent carries — it waits, never substituted.
  'model_profile_unavailable',
  // Autonomous issue with no factory profile: first slice does not
  // auto-approve, so the owner must create a profile (or approve).
  'missing_factory_profile',
]);

export const workOverviewRunSchema = z.object({
  id: z.number().int().positive(),
  attempt: z.number().int().min(1),
  actor: z.string(),
  state: agentRunStateSchema,
  startedAt: z.string(),
  heartbeatAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
});

export const workOverviewQuestionSchema = z.object({
  id: z.number().int().positive(),
  runId: z.number().int().positive().nullable(),
  questionMd: z.string(),
});

export const workOverviewOrderSchema = z.object({
  id: z.number().int().positive(),
  state: workOrderStateSchema,
  kind: workOrderKindSchema,
  scopeVersion: z.number().int().min(1),
  holdReason: z.string().nullable(),
  retryAt: z.string().nullable(),
  approvedAt: z.string(),
  submittedAt: z.string().nullable(),
  acceptedAt: z.string().nullable(),
});

export const workOverviewCriterionSchema = z.object({
  id: z.string(),
  text: z.string(),
  result: deliveryCheckResultSchema.nullable(),
});

export const workOverviewDependencySchema = z.object({
  issueId: z.number().int().positive(),
  key: z.string(),
  title: z.string(),
  status: issueStatusSchema,
});

export const workOverviewItemSchema = z.object({
  issueId: z.number().int().positive(),
  issueKey: z.string(),
  title: z.string(),
  status: issueStatusSchema,
  priority: prioritySchema,
  projectId: z.number().int().positive(),
  projectKeyPrefix: z.string(),
  executionMode: executionModeSchema,
  section: workOverviewSectionSchema,
  attentionKind: workOverviewAttentionKindSchema.nullable(),
  summary: z.string(),
  blocker: z.string().nullable(),
  order: workOverviewOrderSchema.nullable(),
  run: workOverviewRunSchema.nullable(),
  question: workOverviewQuestionSchema.nullable(),
  delivery: workDeliveryViewSchema.nullable(),
  criteria: z.array(workOverviewCriterionSchema),
  dependencies: z.array(workOverviewDependencySchema),
  duplicateOf: workOverviewDependencySchema.nullable(),
  waiting: waitingReasonSchema.nullable(),
});

const workOverviewPageSchema = z.object({
  items: z.array(workOverviewItemSchema),
  total: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
});

export const workOverviewResponseSchema = z.object({
  generatedAt: z.string(),
  limit: z.number().int().min(1).max(25),
  sections: z.object({
    needsAttention: workOverviewPageSchema,
    running: workOverviewPageSchema,
    ready: workOverviewPageSchema,
    delivered: workOverviewPageSchema,
    recentlyAccepted: workOverviewPageSchema,
  }),
});

export type WorkOverviewSection = z.infer<typeof workOverviewSectionSchema>;
export type WorkOverviewAttentionKind = z.infer<typeof workOverviewAttentionKindSchema>;
export type WorkOverviewItem = z.infer<typeof workOverviewItemSchema>;
export type WorkOverviewResponse = z.infer<typeof workOverviewResponseSchema>;

// Refinement proposals (Phase 7, 7B). A `refine` order's only output is
// one bounded proposal, carried as the JSON value of its required
// `proposal` report artifact and stored keyed by the delivery that
// submitted it. The proposal suggests objective/criteria changes and up
// to eight child drafts with local ids and dependency edges; it creates
// nothing and approves nothing by itself. Applying is an explicit owner
// act (preview → edit → apply/reject under /api/v1/work/proposals/:id)
// that returns the source to backlog as an updated draft or planning
// container — never acceptance of an implementation. Bounds are
// structural here; referential checks (repositories inside the project,
// candidate keys resolving in-project, graph soundness against current
// state) are enforced by the proposals service at apply time.
export const workProposalStateSchema = z.enum(['pending', 'applied', 'rejected']);

export const workProposalLocalIdSchema = z
  .string()
  .trim()
  .min(1, 'Local child id is required')
  .max(64, 'Local child id is too long')
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
    'Local child id may contain only letters, digits, _ and -, starting with a letter or digit',
  );

const proposalLineSchema = z.string().trim().min(1).max(2000);

export const workProposalChildSchema = z
  .object({
    localId: workProposalLocalIdSchema,
    title: z.string().trim().min(1, 'Child title is required').max(200),
    descriptionMd: z.string().max(4000).default(''),
    acceptanceCriteriaMd: z.string().max(4000).nullable().optional(),
    repositoryIds: z.array(positiveIntSchema('Repository id')).max(16).default([]),
    criteria: z.array(proposalLineSchema).max(16).default([]),
    dependsOnLocalIds: z.array(workProposalLocalIdSchema).max(8).default([]),
  })
  .superRefine((child, ctx) => {
    if (new Set(child.repositoryIds).size !== child.repositoryIds.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['repositoryIds'],
        message: `Child "${child.localId}" lists a repository more than once`,
      });
    }
    if (new Set(child.dependsOnLocalIds).size !== child.dependsOnLocalIds.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['dependsOnLocalIds'],
        message: `Child "${child.localId}" lists a dependency more than once`,
      });
    }
    if (child.dependsOnLocalIds.includes(child.localId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['dependsOnLocalIds'],
        message: `Child "${child.localId}" cannot depend on itself`,
      });
    }
  });

export const workProposalContentSchema = z.object({
  objective: z.string().trim().min(1, 'Proposal objective is required').max(2000),
  nonGoals: z.array(proposalLineSchema).max(16).default([]),
  repositorySuggestions: z.array(positiveIntSchema('Repository id')).max(16).default([]),
  candidateDuplicateKeys: z
    .array(z.string().trim().min(1).max(32))
    .max(16)
    .default([]),
  criteria: z.array(proposalLineSchema).max(16).default([]),
  unresolvedDecisions: z.array(proposalLineSchema).max(16).default([]),
  testPlan: z.string().max(4000).default(''),
  children: z.array(workProposalChildSchema).max(8).default([]),
});

export const workProposalResponseSchema = z.object({
  id: z.number(),
  deliveryId: z.number(),
  orderId: z.number(),
  issueId: z.number(),
  sourceKey: z.string(),
  state: workProposalStateSchema,
  revision: z.number().int().min(1),
  sourceScopeVersion: z.number().int().min(1),
  content: workProposalContentSchema,
  childIds: z.array(z.number()),
  childKeys: z.array(z.string()),
  appliedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const workProposalDiffFieldSchema = z.object({
  from: z.string().nullable(),
  to: z.string().nullable(),
  changed: z.boolean(),
});

export const workProposalDiffChildSchema = z.object({
  localId: workProposalLocalIdSchema,
  title: z.string(),
  descriptionMd: z.string(),
  acceptanceCriteriaMd: z.string().nullable(),
  repositoryIds: z.array(z.number()),
  criteria: z.array(z.string()),
  dependsOnLocalIds: z.array(workProposalLocalIdSchema),
});

export const workProposalDiffSchema = z.object({
  descriptionMd: workProposalDiffFieldSchema,
  acceptanceCriteriaMd: workProposalDiffFieldSchema,
  children: z.array(workProposalDiffChildSchema),
});

export const workProposalPreviewResponseSchema = z.object({
  proposal: workProposalResponseSchema,
  sourceIssue: z.object({
    id: z.number(),
    key: z.string(),
    title: z.string(),
    descriptionMd: z.string(),
    acceptanceCriteriaMd: z.string().nullable(),
    status: issueStatusSchema,
    scopeVersion: z.number().int().min(1),
    contextVersion: z.number().int().min(1),
    parentId: z.number().nullable(),
  }),
  diff: workProposalDiffSchema,
  applyBlockers: z.array(z.string()),
});

export const editWorkProposalRequestSchema = z.object({
  requestId: z.uuid(),
  expectedRevision: positiveIntSchema('Expected proposal revision'),
  content: workProposalContentSchema,
});

export const applyWorkProposalRequestSchema = z.object({
  requestId: z.uuid(),
  expectedScopeVersion: positiveIntSchema('Expected scope version'),
  expectedRevision: positiveIntSchema('Expected proposal revision'),
});

export const rejectWorkProposalRequestSchema = z.object({
  requestId: z.uuid(),
  expectedRevision: positiveIntSchema('Expected proposal revision'),
});

export const applyWorkProposalResponseSchema = z.object({
  proposalId: z.number().int().positive(),
  state: z.literal('applied'),
  sourceIssueId: z.number().int().positive(),
  sourceKey: z.string(),
  sourceScopeVersion: z.number().int().min(1),
  childIds: z.array(z.number()),
  childKeys: z.array(z.string()),
});

export const rejectWorkProposalResponseSchema = z.object({
  proposalId: z.number().int().positive(),
  state: z.literal('rejected'),
  sourceIssueId: z.number().int().positive(),
  sourceKey: z.string(),
  sourceStatus: issueStatusSchema,
  orderId: z.number().int().positive(),
});

export type WorkProposalState = z.infer<typeof workProposalStateSchema>;
export type WorkProposalChild = z.infer<typeof workProposalChildSchema>;
export type WorkProposalContent = z.infer<typeof workProposalContentSchema>;
export type WorkProposalResponse = z.infer<typeof workProposalResponseSchema>;
export type WorkProposalPreviewResponse = z.infer<typeof workProposalPreviewResponseSchema>;
export type ApplyWorkProposalResponse = z.infer<typeof applyWorkProposalResponseSchema>;
export type RejectWorkProposalResponse = z.infer<typeof rejectWorkProposalResponseSchema>;

// ---------------------------------------------------------------------------
// Web push notifications
// ---------------------------------------------------------------------------

export const PUSH_DEVICE_LIMIT = 10;

// The server POSTs to whatever endpoint a subscription names, so only the
// browser vendors' push services are accepted (SSRF).
const PUSH_HOSTS = ['fcm.googleapis.com'];
const PUSH_HOST_SUFFIXES = [
  '.push.services.mozilla.com',
  '.push.apple.com',
  '.notify.windows.com',
];

function parsePushEndpoint(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') {
    return null;
  }
  const host = url.hostname;
  // The send library's legacy parser ends the host at characters such as `;`
  // or `{`, so `127.0.0.1;.push.apple.com` would connect to 127.0.0.1.
  if (!/^[a-z0-9.-]+$/.test(host)) return null;
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
    ? url
    : null;
}

const base64Url = (length: number) =>
  z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${String(length)}}={0,2}$`), 'Invalid key');

export const createPushSubscriptionRequestSchema = z.object({
  endpoint: z
    .string()
    .max(2048)
    .refine((value) => parsePushEndpoint(value) !== null, 'Unsupported push service endpoint')
    // The send library parses URLs with a different parser; hand it the
    // normalised form the host check was made against.
    .transform((value) => parsePushEndpoint(value)!.href),
  keys: z.object({
    p256dh: base64Url(87),
    auth: base64Url(22),
  }),
  label: z.string().trim().min(1, 'Label is required').max(80),
});

export type CreatePushSubscriptionRequest = z.input<typeof createPushSubscriptionRequestSchema>;

export interface PushPublicKeyResponse {
  publicKey: string;
}

export interface PushDeviceResponse {
  id: number;
  label: string;
  /** SHA-256 (hex) of the endpoint, so a browser can recognise itself. */
  endpointHash: string;
  createdAt: string;
  lastSuccessAt: string | null;
}

export interface PushTestResponse {
  sent: number;
  failed: number;
}

// Issue attachments (TB-54). Bytes never appear on these shapes.

export const issueAttachmentResponseSchema = z.object({
  id: z.number(),
  issueId: z.number().nullable(),
  filename: z.string(),
  contentType: z.string(),
  byteSize: z.number(),
  createdAt: z.string(),
});

export type IssueAttachmentResponse = z.infer<typeof issueAttachmentResponseSchema>;

export const mcpIssueDetailResponseSchema = issueDetailResponseSchema.extend({
  attachments: z.array(agentAttachmentMetaSchema),
});

export type McpIssueDetailResponse = z.infer<typeof mcpIssueDetailResponseSchema>;

export const ATTACHMENT_READ_DEFAULT_BYTES = 16 * 1024;
export const ATTACHMENT_READ_MAX_BYTES = 32 * 1024;

export const mcpReadAttachmentInputSchema = z.object({
  attachment_id: positiveIntSchema('Attachment id'),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(ATTACHMENT_READ_MAX_BYTES).optional(),
});

export const readAttachmentResponseSchema = z.object({
  id: z.number(),
  name: z.string(),
  type: z.string(),
  size: z.number(),
  offset: z.number().int().nonnegative(),
  text: z.string(),
  nextOffset: z.number().int().nonnegative().nullable(),
  done: z.boolean(),
});

export type ReadAttachmentResponse = z.infer<typeof readAttachmentResponseSchema>;
