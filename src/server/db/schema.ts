import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type {
  AgentModelProfile,
  AutomationAction,
  AutomationConditions,
  AutomationTrigger,
  DeliveryCheck,
  ModelPolicy,
  ReviewFinding,
  WorkOrderSnapshot,
  WorkProposalContent,
} from '../../shared/contracts.js';

export const issueStatusEnum = pgEnum('issue_status', [
  'backlog',
  'todo',
  'in_progress',
  'blocked',
  'review',
  'done',
  'cancelled',
]);

// Review and QA runs are steps of their source issue, not tasks. `task`
// is every ordinary issue; the two step kinds stay backed by their own
// work orders but never appear as separate work items.
export const issueKindEnum = pgEnum('issue_kind', [
  'task',
  'review_step',
  'qa_step',
]);

export const priorityEnum = pgEnum('priority', [
  'urgent',
  'high',
  'medium',
  'low',
  'none',
]);

export const assigneeKindEnum = pgEnum('assignee_kind', [
  'unassigned',
  'user',
  'agent',
]);

export const onPrMergedEnum = pgEnum('on_pr_merged', [
  'none',
  'review',
  'done',
]);

export const prStateEnum = pgEnum('pr_state', ['open', 'merged', 'closed']);

export const authorKindEnum = pgEnum('author_kind', [
  'user',
  'agent',
  'github',
  'system',
]);

export const questionStatusEnum = pgEnum('question_status', [
  'open',
  'answered',
  // Closed without an answer when a system transition (PR merge, parent
  // rollup) or a manual terminal move retires the block; never counts as
  // answered and never fabricates a human answer.
  'withdrawn',
]);

export const activityKindEnum = pgEnum('activity_kind', [
  'created',
  'status_changed',
  'repo_linked',
  'pr_linked',
  'pr_merged',
  'automation_applied',
  'agent_completed',
]);

export const inboxSourceKindEnum = pgEnum('inbox_source_kind', ['comment', 'activity']);

// Managed execution (Phase 2, 2A). Exact literals come from CONTRACT.md;
// `paused` is managed mode with admission disabled, never a legacy
// fallback. `refine` joins in 7B (read-only proposal orders); `review`
// joins in 7C (independent verdict orders on distinct review issues).
export const executionModeEnum = pgEnum('execution_mode', ['legacy', 'managed', 'paused']);

export const startModeEnum = pgEnum('start_mode', ['human_gated', 'autonomous']);

export const runnerPauseReasonEnum = pgEnum('runner_pause_reason', ['usage_cap', 'account_limit']);

export const factoryRoleEnum = pgEnum('factory_role', ['implementer', 'reviewer', 'qa']);

export const workOrderStateEnum = pgEnum('work_order_state', [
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

export const workOrderKindEnum = pgEnum('work_order_kind', [
  'implement',
  'research',
  'refine',
  'review',
  'qa',
]);

export const qaLevelEnum = pgEnum('qa_level', ['deploy_check', 'full']);

export const qaOriginEnum = pgEnum('qa_origin', ['automatic', 'owner']);

export const agentKindEnum = pgEnum('agent_kind', ['runner', 'interactive']);

export const agentRunStateEnum = pgEnum('agent_run_state', [
  'running',
  'succeeded',
  'waiting_answer',
  'failed',
  'expired',
  'cancelled',
  'released',
]);

// Immutable lifecycle facts for honest managed metrics (6B). One row
// per actual transition, written inside the lifecycle transaction that
// performs it — never replayed from automations or fabricated after
// the fact. `fromState`/`toState` carry work-order states for order
// and run events and the issue status for `issue_reopened`;
// `supersedesOrderId` links a revision approval to the order it
// replaces. No updated_at: facts never change once written.
export const workEventKindEnum = pgEnum('work_event_kind', [
  'order_approved',
  'order_superseded',
  'order_cancelled',
  'order_held',
  'order_retried',
  'order_accepted',
  'run_started',
  'run_failed',
  'run_expired',
  'run_released',
  'run_cancelled',
  // Independent review facts (7C), recorded against the review
  // issue/order — never as source acceptance.
  'review_requested',
  'review_decided',
  'review_invalidated',
  'question_opened',
  'question_answered',
  'delivery_submitted',
  'issue_reopened',
]);

// Typed delivery evidence kinds (4A). Same literals as the snapshot's
// artifact roles, as their own column enum: a stored artifact's kind is
// checked by the database, not only by the service validator.
export const deliveryArtifactKindEnum = pgEnum('delivery_artifact_kind', [
  'pr',
  'report',
  'commit',
  'test',
]);

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdateFn(() => new Date()),
};

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
  fromDriver(value) {
    return Buffer.isBuffer(value) ? value : Buffer.from(value);
  },
});

export const users = pgTable('users', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  ...timestamps,
});

export const sessions = pgTable('sessions', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const apiTokens = pgTable('api_tokens', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

export const projects = pgTable('projects', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  descriptionMd: text('description_md').notNull().default(''),
  keyPrefix: text('key_prefix').notNull().unique(),
  issueCounter: integer('issue_counter').notNull().default(0),
  onPrMerged: onPrMergedEnum('on_pr_merged').notNull().default('review'),
  // Managed is the default. The `legacy` enum label remains so Postgres
  // does not need a type rewrite; live mode switches accept only
  // managed ↔ paused. No request schema accepts this as a patchable field.
  executionMode: executionModeEnum('execution_mode').notNull().default('managed'),
  // Monotonic per-project queue revision (7D): bumped inside
  // readiness-changing mutations (the transition writer, approval,
  // human retry, execution-mode switch, scheduling-link changes) so an
  // idle `wait_for_work` consumer can be woken by a hint. It is a hint
  // only — acquisition rechecks every eligibility condition under
  // locks and never treats a revision as ownership or eligibility.
  queueRevision: integer('queue_revision').notNull().default(0),
  ...timestamps,
});

export const repositories = pgTable('repositories', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  gitUrl: text('git_url'),
  folderHint: text('folder_hint'),
  defaultBranch: text('default_branch').notNull().default('main'),
  descriptionMd: text('description_md').notNull().default(''),
  githubRepoId: integer('github_repo_id').unique(),
  githubFullName: text('github_full_name'),
  githubInstallationId: integer('github_installation_id'),
  ...timestamps,
});

export const projectRepositories = pgTable(
  'project_repositories',
  {
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repositoryId: integer('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.repositoryId] })],
);

export const issues = pgTable(
  'issues',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    kind: issueKindEnum('kind').notNull().default('task'),
    // Set on review/QA steps so the source page can list every attempt,
    // including ones a re-request detached from `review_requests`.
    sourceIssueId: integer('source_issue_id').references((): AnyPgColumn => issues.id, {
      onDelete: 'cascade',
    }),
    title: text('title').notNull(),
    descriptionMd: text('description_md').notNull().default(''),
    acceptanceCriteriaMd: text('acceptance_criteria_md'),
    status: issueStatusEnum('status').notNull().default('backlog'),
    priority: priorityEnum('priority').notNull().default('none'),
    labels: text('labels').array().notNull().default(sql`'{}'::text[]`),
    assigneeKind: assigneeKindEnum('assignee_kind').notNull().default('unassigned'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    // Single-level only (TB-3): a sub-issue cannot have children, enforced
    // in the issues service. Cascade so deleting a parent deletes its subs.
    parentId: integer('parent_id').references((): AnyPgColumn => issues.id, {
      onDelete: 'cascade',
    }),
    // Managed scope/context revisions (default 1 for every legacy issue).
    // Bumped only by managed services, never by ordinary issue patches.
    scopeVersion: integer('scope_version').notNull().default(1),
    contextVersion: integer('context_version').notNull().default(1),
    startMode: startModeEnum('start_mode').notNull().default('autonomous'),
    // Stable branch every implement/repair attempt of this issue pushes to.
    // Assigned once at the first implement acquisition, never changed.
    workBranch: text('work_branch'),
    // Set once a refine proposal is applied (or when a proposal creates the
    // issue as a child); auto-queue implements only refined issues in
    // factory projects. Never writable through generic patch schemas.
    refinedAt: timestamp('refined_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique('issues_project_id_key_unique').on(table.projectId, table.key),
    index('issues_parent_id_idx').on(table.parentId),
    index('issues_source_issue_id_idx').on(table.sourceIssueId),
    check('issues_scope_version_positive', sql`${table.scopeVersion} >= 1`),
    check('issues_context_version_positive', sql`${table.contextVersion} >= 1`),
    check(
      'issues_kind_source_shape',
      sql`(${table.kind}::text = 'task' AND ${table.sourceIssueId} IS NULL) OR (${table.kind}::text <> 'task' AND ${table.sourceIssueId} IS NOT NULL)`,
    ),
  ],
);

export const issueRepositories = pgTable(
  'issue_repositories',
  {
    issueId: integer('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    repositoryId: integer('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
  },
  (table) => [primaryKey({ columns: [table.issueId, table.repositoryId] })],
);

export const pullRequests = pgTable(
  'pull_requests',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    repositoryId: integer('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    number: integer('number'),
    title: text('title'),
    url: text('url').notNull(),
    state: prStateEnum('state').notNull().default('open'),
    branch: text('branch'),
    authorLogin: text('author_login'),
    // `pull_request.merge_commit_sha` from the merged webhook; used only as
    // the QA deploy target. The merge observation keeps the head SHA.
    mergeCommitSha: text('merge_commit_sha'),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('pull_requests_repository_number_unique')
      .on(table.repositoryId, table.number)
      .where(sql`${table.number} IS NOT NULL`),
  ],
);

export const issuePullRequests = pgTable(
  'issue_pull_requests',
  {
    issueId: integer('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    pullRequestId: integer('pull_request_id')
      .notNull()
      .references(() => pullRequests.id, { onDelete: 'cascade' }),
  },
  (table) => [primaryKey({ columns: [table.issueId, table.pullRequestId] })],
);

export const comments = pgTable('comments', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  issueId: integer('issue_id')
    .notNull()
    .references(() => issues.id, { onDelete: 'cascade' }),
  authorKind: authorKindEnum('author_kind').notNull(),
  bodyMd: text('body_md').notNull(),
  ...timestamps,
});

export const followupDispositionEnum = pgEnum('followup_disposition', ['created', 'merged']);

// One row per captured follow-up so the source step (or the implement
// timeline) can show whether a new issue was opened or the report was
// merged into an existing one. Replay is handled by work receipts; this
// table is the owner-visible record.
export const followupCaptures = pgTable(
  'followup_captures',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    sourceIssueId: integer('source_issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    stepIssueId: integer('step_issue_id').references(() => issues.id, { onDelete: 'cascade' }),
    runId: integer('run_id')
      .notNull()
      .references((): AnyPgColumn => agentRuns.id, { onDelete: 'cascade' }),
    disposition: followupDispositionEnum('disposition').notNull(),
    issueId: integer('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    commentId: integer('comment_id').references(() => comments.id, { onDelete: 'set null' }),
    title: text('title').notNull().default(''),
    descriptionMd: text('description_md').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('followup_captures_source_issue_id_idx').on(table.sourceIssueId),
    index('followup_captures_step_issue_id_idx').on(table.stepIssueId),
    index('followup_captures_run_id_idx').on(table.runId),
  ],
);

// Metadata only: issue, list, and context queries must never join the
// bytes table. `issue_id` is null while the upload is an unused draft.
export const issueAttachments = pgTable(
  'issue_attachments',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    issueId: integer('issue_id').references(() => issues.id, { onDelete: 'cascade' }),
    uploadedBy: integer('uploaded_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    byteSize: integer('byte_size').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('issue_attachments_issue_id_idx').on(table.issueId),
    index('issue_attachments_draft_created_at_idx')
      .on(table.createdAt)
      .where(sql`${table.issueId} IS NULL`),
    check(
      'issue_attachments_byte_size_range',
      sql`${table.byteSize} > 0 AND ${table.byteSize} <= 10485760`,
    ),
    check(
      'issue_attachments_filename_length',
      sql`char_length(${table.filename}) BETWEEN 1 AND 255`,
    ),
  ],
);

export const issueAttachmentBytes = pgTable('issue_attachment_bytes', {
  attachmentId: integer('attachment_id')
    .primaryKey()
    .references(() => issueAttachments.id, { onDelete: 'cascade' }),
  bytes: bytea('bytes').notNull(),
});

// Managed-execution registrations (2A). One `agents` row per
// machine/profile, keyed by the public token id it authenticates with —
// the token hash itself is never duplicated here. Allowlist ids are plain
// arrays (no FK can reference a set); services validate every reference at
// registration and again on acquisition, and an empty allowlist allows
// nothing. `tokenId` uses the default restrict delete: registered
// history must not vanish when a credential row is removed.
export const agents = pgTable(
  'agents',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    tokenId: integer('token_id')
      .notNull()
      .unique()
      .references(() => apiTokens.id),
    displayName: text('display_name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    kind: agentKindEnum('kind').notNull(),
    capacity: integer('capacity').notNull().default(1),
    allowedProjectIds: integer('allowed_project_ids').array().notNull().default(sql`'{}'::integer[]`),
    allowedRepositoryIds: integer('allowed_repository_ids')
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    capabilityLabels: text('capability_labels').array().notNull().default(sql`'{}'::text[]`),
    // Registered exact model profile (7A): profile id, provider, exact
    // model/version, reasoning setting, allowed task kinds and pricing
    // support for one local command mapping. Null for pre-7A
    // registrations. Owner updates bump `modelProfileRevision` so a
    // live order can keep the snapshot it was approved with.
    modelProfile: jsonb('model_profile').$type<AgentModelProfile>(),
    factoryRole: factoryRoleEnum('factory_role'),
    modelProfileRevision: integer('model_profile_revision').notNull().default(1),
    runnerLabel: text('runner_label'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    // What the runner last reported about not claiming. Ignored once
    // `pausedUntil` has passed; cleared by its next acquisition.
    pauseReason: runnerPauseReasonEnum('pause_reason'),
    pausedUntil: timestamp('paused_until', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [check('agents_capacity_range', sql`${table.capacity} BETWEEN 1 AND 16`)],
);

// One human-approved scope revision per issue. The snapshot is immutable
// once written (services never update it; a scope change supersedes the
// order and approves a fresh one). At most one live order per issue: the
// partial index excludes the ended states (accepted/superseded/cancelled),
// using the same idiom as the open-question index below. The
// `(id, issue_id)` unique is the target of the run composite FK that
// keeps run issue/order pairs consistent.
export const workOrders = pgTable(
  'work_orders',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    issueId: integer('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    state: workOrderStateEnum('state').notNull().default('queued'),
    kind: workOrderKindEnum('kind').notNull(),
    scopeVersion: integer('scope_version').notNull(),
    snapshot: jsonb('snapshot').$type<WorkOrderSnapshot>().notNull(),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    retryAt: timestamp('retry_at', { withTimezone: true }),
    holdReason: text('hold_reason'),
    approvedAt: timestamp('approved_at', { withTimezone: true }).defaultNow().notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique('work_orders_id_issue_unique').on(table.id, table.issueId),
    uniqueIndex('work_orders_live_issue_unique')
      .on(table.issueId)
      .where(sql`${table.state} NOT IN ('accepted', 'superseded', 'cancelled')`),
    index('work_orders_state_retry_issue_idx').on(table.state, table.retryAt, table.issueId),
    check('work_orders_scope_version_positive', sql`${table.scopeVersion} >= 1`),
    check(
      'work_orders_consecutive_failures_nonnegative',
      sql`${table.consecutiveFailures} >= 0`,
    ),
  ],
);

// One attempt at an order. Only `running` is live: the partial unique on
// `issue_id` fences a second live attempt even across connections, while
// terminal history stays unlimited. Agent FKs restrict deletion so run
// history survives credential/agent removal; display names are snapshotted
// at start so history never depends on later registrations, and no
// runtime machine paths are stored here.
export const agentRuns = pgTable(
  'agent_runs',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    orderId: integer('order_id').notNull(),
    issueId: integer('issue_id').notNull(),
    agentId: integer('agent_id')
      .notNull()
      .references(() => agents.id),
    ownerTokenId: integer('owner_token_id')
      .notNull()
      .references(() => apiTokens.id),
    attempt: integer('attempt').notNull(),
    state: agentRunStateEnum('state').notNull().default('running'),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    failureCode: text('failure_code'),
    handoffMd: text('handoff_md'),
    progressMd: text('progress_md'),
    agentDisplayName: text('agent_display_name').notNull(),
    runnerLabel: text('runner_label'),
    // Requested vs observed strict model-profile identities (7A),
    // stored separately: requested is the snapshot policy's resolved
    // profile (the matched list entry for `allowed`), observed is the
    // acquiring agent's registered profile. Both null when the order
    // carries no model policy.
    requestedModelProfileId: text('requested_model_profile_id'),
    observedModelProfileId: text('observed_model_profile_id'),
    // Optional observed usage (6B): SELF-REPORTED by the reporting
    // agent/runner and UNVERIFIED — the server validates shape and
    // ranges only and cannot verify values against any provider or
    // transport; `measurement_source` is likewise declarer-claimed.
    // Every field is null when unreported — unknown usage is never
    // estimated from timestamps or model names, and terminal usage
    // never influences acceptance. Cost is integer micros plus an
    // explicit currency; currencies are never mixed.
    // `contextBytes` is different in kind: it is measured server-side
    // at acquisition from the built prompt, independently of any
    // self-reported token estimate.
    usageProvider: text('usage_provider'),
    usageModel: text('usage_model'),
    usageInputTokens: integer('usage_input_tokens'),
    usageOutputTokens: integer('usage_output_tokens'),
    usagePromptBytes: integer('usage_prompt_bytes'),
    usageDurationMs: integer('usage_duration_ms'),
    usageCostMicros: integer('usage_cost_micros'),
    usageCurrency: text('usage_currency'),
    usageMeasurementSource: text('usage_measurement_source'),
    contextBytes: integer('context_bytes'),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.orderId, table.issueId],
      foreignColumns: [workOrders.id, workOrders.issueId],
      name: 'agent_runs_order_issue_fk',
    }).onDelete('cascade'),
    unique('agent_runs_order_attempt_unique').on(table.orderId, table.attempt),
    uniqueIndex('agent_runs_running_issue_unique')
      .on(table.issueId)
      .where(sql`${table.state} = 'running'`),
    index('agent_runs_state_expires_idx').on(table.state, table.expiresAt),
    check('agent_runs_attempt_positive', sql`${table.attempt} >= 1`),
    check(
      'agent_runs_usage_nonnegative',
      sql`(${table.usageInputTokens} is null or ${table.usageInputTokens} >= 0)
        and (${table.usageOutputTokens} is null or ${table.usageOutputTokens} >= 0)
        and (${table.usagePromptBytes} is null or ${table.usagePromptBytes} >= 0)
        and (${table.usageDurationMs} is null or ${table.usageDurationMs} >= 0)
        and (${table.usageCostMicros} is null or ${table.usageCostMicros} >= 0)
        and (${table.contextBytes} is null or ${table.contextBytes} >= 0)`,
    ),
    check(
      'agent_runs_usage_currency_format',
      sql`${table.usageCurrency} is null or ${table.usageCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      'agent_runs_usage_source',
      sql`${table.usageMeasurementSource} is null or ${table.usageMeasurementSource} in ('provider_reported', 'runner_observed')`,
    ),
  ],
);

// One immutable fact per actual managed lifecycle transition (6B).
// Written by the same transaction that performs the transition (see
// `services/workEvents.ts`); analytics read these rows grouped, never
// per issue. `orderId` is null only for issue-level facts with no
// order context (a reopen with no accepted order on record).
export const workEvents = pgTable(
  'work_events',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    issueId: integer('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    orderId: integer('order_id').references(() => workOrders.id, {
      onDelete: 'cascade',
    }),
    runId: integer('run_id').references(() => agentRuns.id, {
      onDelete: 'set null',
    }),
    questionId: integer('question_id').references(() => issueQuestions.id, {
      onDelete: 'set null',
    }),
    supersedesOrderId: integer('supersedes_order_id').references(() => workOrders.id, {
      onDelete: 'set null',
    }),
    kind: workEventKindEnum('kind').notNull(),
    at: timestamp('at', { withTimezone: true }).defaultNow().notNull(),
    actorKind: authorKindEnum('actor_kind').notNull(),
    reason: text('reason'),
    fromState: text('from_state'),
    toState: text('to_state'),
  },
  (table) => [
    index('work_events_issue_at_idx').on(table.issueId, table.at, table.id),
    index('work_events_order_at_idx').on(table.orderId, table.at),
    index('work_events_kind_at_idx').on(table.kind, table.at),
  ],
);

// Replay ledger for managed mutations (2B writes through `withReceipt`):
// one row per (owner, operation, request UUID); `digest` pins the
// normalized input and `resultRef` is the bounded stored reference to the
// recorded result — never a prompt or credential payload. Rows are
// immutable, hence no updated_at.
export const workReceipts = pgTable(
  'work_receipts',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    ownerKey: text('owner_key').notNull(),
    operation: text('operation').notNull(),
    requestId: uuid('request_id').notNull(),
    digest: text('digest').notNull(),
    resultRef: text('result_ref').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('work_receipts_owner_operation_request_unique').on(
      table.ownerKey,
      table.operation,
      table.requestId,
    ),
    check(
      'work_receipts_owner_key_format',
      sql`${table.ownerKey} ~ '^(user|token):[1-9][0-9]*$'`,
    ),
  ],
);

// One immutable delivery per successful run (4A). `run_id` is unique: a
// run can submit exactly once, however the transport retries; distinct
// request UUIDs racing one run serialize on the run fence and the loser
// is refused stale before it can insert. `checks` is the agent-reported
// per-criterion evidence as submitted (pass/fail/unknown are all valid
// evidence for review; none of it is edited afterwards — services expose
// no delivery mutation). No updated_at: deliveries never change.
export const deliveries = pgTable(
  'deliveries',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    runId: integer('run_id')
      .notNull()
      .unique()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    orderId: integer('order_id')
      .notNull()
      .references(() => workOrders.id, { onDelete: 'cascade' }),
    scopeVersion: integer('scope_version').notNull(),
    summary: text('summary').notNull(),
    checks: jsonb('checks').$type<DeliveryCheck[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('deliveries_order_id_idx').on(table.orderId),
    check('deliveries_scope_version_positive', sql`${table.scopeVersion} >= 1`),
  ],
);

// One typed artifact per required role on a delivery (unique per
// delivery + role). A `pr` artifact is bound by repository + pull-request
// number to the stored pull_requests row (pull_request_id), never by
// title, and records the immutable head SHA it claims (`head_sha` on the
// wire) so later reconciliation can match the verified merge observation
// against exactly that head. Report values are bounded text stored
// directly; commit/test values are evidence references, never commands.
// Repository/PR references SET NULL on delete so the evidence text itself
// survives reference-row removal.
export const deliveryArtifacts = pgTable(
  'delivery_artifacts',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    deliveryId: integer('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    kind: deliveryArtifactKindEnum('kind').notNull(),
    value: text('value').notNull(),
    repositoryId: integer('repository_id').references(() => repositories.id, {
      onDelete: 'set null',
    }),
    pullRequestId: integer('pull_request_id').references(() => pullRequests.id, {
      onDelete: 'set null',
    }),
    headSha: text('head_sha'),
  },
  (table) => [
    unique('delivery_artifacts_delivery_role_unique').on(table.deliveryId, table.role),
    index('delivery_artifacts_pull_request_idx').on(table.pullRequestId),
  ],
);

// Refinement proposals (7B): the single bounded output of a `refine`
// order, stored keyed by the delivery that submitted it (unique FK —
// one proposal per delivery, submitted exactly once by the run fence).
// The proposal is a suggestion, not scope: it lives here in
// `pending` until the owner previews/edits it and applies or rejects
// it. Applying creates child drafts transactionally and stamps
// `applied_child_ids`; neither applying nor rejecting is implementation
// acceptance, so no accepted fact is ever written for the refine order
// from here. `revision` increments on owner edits; edits never touch
// the submitted delivery/artifact evidence.
export const workProposalStateEnum = pgEnum('work_proposal_state', [
  'pending',
  'applied',
  'rejected',
]);

export const workProposals = pgTable(
  'work_proposals',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    deliveryId: integer('delivery_id')
      .notNull()
      .unique()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    orderId: integer('order_id')
      .notNull()
      .references(() => workOrders.id, { onDelete: 'cascade' }),
    issueId: integer('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    state: workProposalStateEnum('state').notNull().default('pending'),
    revision: integer('revision').notNull().default(1),
    sourceScopeVersion: integer('source_scope_version').notNull(),
    content: jsonb('content').$type<WorkProposalContent>().notNull(),
    appliedChildIds: integer('applied_child_ids').array().notNull().default(sql`'{}'::integer[]`),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index('work_proposals_issue_id_idx').on(table.issueId),
    index('work_proposals_state_idx').on(table.state),
    check('work_proposals_revision_positive', sql`${table.revision} >= 1`),
    check(
      'work_proposals_source_scope_version_positive',
      sql`${table.sourceScopeVersion} >= 1`,
    ),
    check(
      'work_proposals_applied_shape',
      sql`${table.state}::text <> 'applied' OR ${table.appliedAt} IS NOT NULL`,
    ),
  ],
);

// Independent review requests (7C): one row binds an immutable
// delivered revision — `deliveryId` + `revisionDigest` (unique pair:
// the digest covers delivery identity, scope version, the implementer
// run/agent/token, checks and artifacts including claimed head SHAs,
// so a changed head or a replacement delivery can never reuse it) —
// to a distinct review issue (`reviewIssueId`, top-level, linked
// `related_to` the source, never a sub-issue whose rollup could
// complete the source) carrying the `review` work order that records
// the verdict. The implementer identity is snapshotted from the
// delivery run; the reviewer identity is written only when a verdict
// from a different agent/token on a fresh run is recorded. A pass is
// a fact meeting only the independent-review gate — never source
// acceptance. Re-requesting after an owner cancellation or a derived
// invalidation reopens the same row with a fresh review issue (prior
// verdict deliveries remain as evidence); the binding columns
// (delivery, digest, implementer) never change.
export const reviewRequestStateEnum = pgEnum('review_request_state', [
  'pending',
  'decided',
  'invalidated',
  'cancelled',
]);

export const reviewVerdictEnum = pgEnum('review_verdict', [
  'pass',
  'changes_requested',
  'inconclusive',
]);

export const reviewAuthorizationEnum = pgEnum('review_authorization', [
  'preapproved',
  'owner_at_review',
]);

export const reviewRequests = pgTable(
  'review_requests',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    deliveryId: integer('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    revisionDigest: text('revision_digest').notNull(),
    sourceIssueId: integer('source_issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    sourceOrderId: integer('source_order_id')
      .notNull()
      .references(() => workOrders.id, { onDelete: 'cascade' }),
    reviewIssueId: integer('review_issue_id')
      .notNull()
      .unique()
      .references(() => issues.id, { onDelete: 'cascade' }),
    reviewOrderId: integer('review_order_id').references(() => workOrders.id, {
      onDelete: 'set null',
    }),
    implementerAgentId: integer('implementer_agent_id')
      .notNull()
      .references(() => agents.id),
    implementerTokenId: integer('implementer_token_id')
      .notNull()
      .references(() => apiTokens.id),
    reviewerAgentId: integer('reviewer_agent_id').references(() => agents.id, {
      onDelete: 'set null',
    }),
    reviewerTokenId: integer('reviewer_token_id').references(() => apiTokens.id, {
      onDelete: 'set null',
    }),
    reviewerRunId: integer('reviewer_run_id').references(() => agentRuns.id, {
      onDelete: 'set null',
    }),
    state: reviewRequestStateEnum('state').notNull().default('pending'),
    verdict: reviewVerdictEnum('verdict'),
    summary: text('summary'),
    findings: jsonb('findings').$type<ReviewFinding[]>().notNull().default(sql`'[]'::jsonb`),
    authorization: reviewAuthorizationEnum('authorization').notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    // The GitHub pull request review that published this verdict; set once
    // (guarded by IS NULL) so a retry never posts it twice.
    githubReviewId: bigint('github_review_id', { mode: 'number' }),
    githubReviewUrl: text('github_review_url'),
    ...timestamps,
  },
  (table) => [
    unique('review_requests_delivery_digest_unique').on(
      table.deliveryId,
      table.revisionDigest,
    ),
    index('review_requests_source_issue_idx').on(table.sourceIssueId),
    index('review_requests_state_idx').on(table.state),
    index('review_requests_review_order_idx').on(table.reviewOrderId),
    check(
      'review_requests_digest_format',
      sql`${table.revisionDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'review_requests_decided_shape',
      sql`${table.state}::text <> 'decided' OR (${table.verdict} IS NOT NULL AND ${table.decidedAt} IS NOT NULL AND ${table.reviewerAgentId} IS NOT NULL)`,
    ),
  ],
);

// Verified merge observation (4B): one immutable row per pull request
// (unique FK — the PR row itself is unique by repository + number),
// written only from a valid registered GitHub webhook whose payload
// states the PR merged. `headSha` is the webhook's
// `pull_request.head.sha` (lowercased, never the merge commit SHA): the
// immutable source identity a delivery artifact's claimed head is later
// matched against. Display state on the PR row (manual links, GitHub
// enrichment) never writes this table. First observation wins —
// redeliveries do not overwrite it. No updated_at: observations never
// change once written.
export const pullRequestMergeObservations = pgTable(
  'pull_request_merge_observations',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    pullRequestId: integer('pull_request_id')
      .notNull()
      .unique()
      .references(() => pullRequests.id, { onDelete: 'cascade' }),
    headSha: text('head_sha').notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check(
      'pull_request_merge_observations_head_sha_format',
      sql`${table.headSha} ~ '^[0-9a-f]{40}$'`,
    ),
  ],
);

// Dependency graph between issues (5A), kept separate from the
// parent/sub-issue hierarchy. Canonical rows only: `blocks(A, C)` means
// A must be `done` before C can be acquired (the reverse `blocked_by`
// presentation is derived, never stored); `related_to` is stored with
// sorted endpoint ids; `duplicate_of(D, C)` marks D a duplicate of the
// canonical C and disables D's automatic selection until the link is
// resolved. The unique triple is the duplicate guard, the reverse
// (target) index serves dependent-side readiness scans, and check
// constraints keep self-edges and unsorted `related_to` rows out even
// if a writer bypasses the service.
export const issueLinkKindEnum = pgEnum('issue_link_kind', [
  'blocks',
  'related_to',
  'duplicate_of',
]);

export const issueLinks = pgTable(
  'issue_links',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    sourceId: integer('source_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    targetId: integer('target_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    kind: issueLinkKindEnum('kind').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('issue_links_source_target_kind_unique').on(table.sourceId, table.targetId, table.kind),
    index('issue_links_target_kind_idx').on(table.targetId, table.kind),
    check('issue_links_no_self', sql`${table.sourceId} <> ${table.targetId}`),
    check(
      'issue_links_related_sorted',
      sql`${table.kind}::text <> 'related_to' OR ${table.sourceId} < ${table.targetId}`,
    ),
  ],
);

// Owner-approved project guidance (5B): immutable per revision — the
// newest revision is pinned into each new order snapshot at approval
// and never swapped during a run. Append-only through the work routes
// (owner-only); corrections are new revisions, never updates or
// deletes, so approved snapshots stay reproducible forever.
export const projectGuidance = pgTable(
  'project_guidance',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    bodyMd: text('body_md').notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('project_guidance_project_revision_unique').on(table.projectId, table.revision),
    check('project_guidance_revision_positive', sql`${table.revision} >= 1`),
  ],
);

// Origin of a reviewed issue decision (5B): distilled from an answered
// question, or recorded directly by the owner.
export const issueDecisionSourceEnum = pgEnum('issue_decision_source', ['question', 'owner']);

// Reviewed issue decisions (5B): concise facts keyed to the work
// order/scope they belong to — never transcript copies. A question
// origin carries its question id (at most one decision per question);
// an owner correction supersedes an earlier decision by id instead of
// editing it, and superseded rows render as labelled history. Rows are
// immutable once written (no updated_at) for the same reason guidance
// revisions are.
export const issueDecisions = pgTable(
  'issue_decisions',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    issueId: integer('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    workOrderId: integer('work_order_id').references(() => workOrders.id, {
      onDelete: 'cascade',
    }),
    scopeVersion: integer('scope_version').notNull(),
    questionId: integer('question_id').references(() => issueQuestions.id, {
      onDelete: 'cascade',
    }),
    sourceKind: issueDecisionSourceEnum('source_kind').notNull(),
    bodyMd: text('body_md').notNull(),
    supersedesId: integer('supersedes_id').references((): AnyPgColumn => issueDecisions.id, {
      onDelete: 'cascade',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('issue_decisions_question_unique')
      .on(table.questionId)
      .where(sql`${table.questionId} IS NOT NULL`),
    index('issue_decisions_issue_created_idx').on(table.issueId, table.createdAt),
    check('issue_decisions_scope_version_positive', sql`${table.scopeVersion} >= 1`),
    check(
      'issue_decisions_source_question_shape',
      sql`(${table.sourceKind}::text = 'question' AND ${table.questionId} IS NOT NULL) OR (${table.sourceKind}::text = 'owner' AND ${table.questionId} IS NULL)`,
    ),
  ],
);

export const issueQuestions = pgTable(
  'issue_questions',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    issueId: integer('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    authorKind: authorKindEnum('author_kind').notNull(),
    questionMd: text('question_md').notNull(),
    options: text('options').array().notNull().default(sql`'{}'::text[]`),
    recommendedDefaultMd: text('recommended_default_md'),
    answerMd: text('answer_md'),
    answeredByKind: authorKindEnum('answered_by_kind'),
    // Set when the question is answered; null while open. Distinct from
    // `updatedAt` so resume eligibility can name the answer instant.
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    status: questionStatusEnum('status').notNull().default('open'),
    // Originating managed attempt (2D); null on the legacy question path.
    runId: integer('run_id').references(() => agentRuns.id, { onDelete: 'cascade' }),
    ...timestamps,
  },
  (table) => [
    // At most one open question per issue; answered history is unlimited.
    uniqueIndex('issue_questions_open_unique')
      .on(table.issueId)
      .where(sql`${table.status} = 'open'`),
  ],
);

export const activities = pgTable('activities', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  issueId: integer('issue_id')
    .notNull()
    .references(() => issues.id, { onDelete: 'cascade' }),
  kind: activityKindEnum('kind').notNull(),
  // Who caused the activity (user/agent/github), so the personal inbox can
  // derive "owner did not cause this" without polluting the payload shapes
  // the timeline already exposes. Null only on rows written before this
  // column existed.
  actorKind: authorKindEnum('actor_kind'),
  payload: jsonb('payload').notNull().default(sql`'{}'::jsonb`),
  ...timestamps,
});

// Trigger/conditions/actions are jsonb shapes validated by the Zod
// contracts (`automationTriggerSchema` etc.); the engine loads enabled
// rows in creation (id) order and filters in memory, so no per-field
// columns are needed for the small v1 catalog.
export const automations = pgTable('automations', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  trigger: jsonb('trigger').$type<AutomationTrigger>().notNull(),
  conditions: jsonb('conditions')
    .$type<AutomationConditions>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  actions: jsonb('actions').$type<AutomationAction[]>().notNull(),
  ...timestamps,
});
// Personal inbox read/snooze state, keyed by the source event it describes
// (a comment or an activity row). Event content itself is never copied
// here — inbox items are derived from comments/activities at read time.
// There is deliberately no foreign key: one rowid namespace cannot
// reference two tables, and orphaned state (source deleted via issue
// cascade) is invisible because derivation starts from the source rows.
export const inboxStates = pgTable(
  'inbox_states',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    sourceKind: inboxSourceKindEnum('source_kind').notNull(),
    sourceId: integer('source_id').notNull(),
    readAt: timestamp('read_at', { withTimezone: true }),
    snoozedUntil: timestamp('snoozed_until', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [unique('inbox_states_source_unique').on(table.sourceKind, table.sourceId)],
);

// Unique receipt for one managed `pr_merged` automation rule application
// to one (issue, pull request) pair (4B). The receipt row, the rule's
// effects, and the `automation_applied` marker activity are written in
// one transaction, so a redelivered merge can never refire the rule —
// the unique triple is the guard, the activity is the timeline record.
export const prMergeRuleReceipts = pgTable(
  'pr_merge_rule_receipts',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    issueId: integer('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    pullRequestId: integer('pull_request_id')
      .notNull()
      .references(() => pullRequests.id, { onDelete: 'cascade' }),
    automationId: integer('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('pr_merge_rule_receipts_issue_pr_rule_unique').on(
      table.issueId,
      table.pullRequestId,
      table.automationId,
    ),
  ],
);

export const skillPacks = pgTable('skill_packs', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  name: text('name').notNull(),
  gitUrl: text('git_url').notNull(),
  pinSha: text('pin_sha').notNull(),
  ...timestamps,
});

// Automatic QA is created at most once per accepted implement order
// (partial unique index). The owner may add a later `full` request for
// the same delivery. `level` is null on rows written before TB-96; those
// orders behave as `full`.
export const qaRequests = pgTable(
  'qa_requests',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    sourceOrderId: integer('source_order_id')
      .notNull()
      .references(() => workOrders.id, { onDelete: 'cascade' }),
    sourceIssueId: integer('source_issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    qaIssueId: integer('qa_issue_id')
      .notNull()
      .unique()
      .references(() => issues.id, { onDelete: 'cascade' }),
    qaOrderId: integer('qa_order_id').references(() => workOrders.id, { onDelete: 'set null' }),
    origin: qaOriginEnum('origin').notNull().default('automatic'),
    level: qaLevelEnum('level'),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('qa_requests_automatic_source_order_unique')
      .on(table.sourceOrderId)
      .where(sql`${table.origin} = 'automatic'`),
    index('qa_requests_source_order_id_idx').on(table.sourceOrderId),
  ],
);

export const projectFactoryProfiles = pgTable('project_factory_profiles', {
  projectId: integer('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  skillPackId: integer('skill_pack_id').references(() => skillPacks.id),
  skillPinSha: text('skill_pin_sha'),
  alwaysOnRulePath: text('always_on_rule_path'),
  roleSkillIds: jsonb('role_skill_ids')
    .$type<{
      implementer: string[];
      reviewer: string[];
      qa: string[];
      refine?: string[];
      fix?: string[];
    }>()
    .notNull(),
  defaultStartMode: startModeEnum('default_start_mode').notNull().default('autonomous'),
  defaultModelPolicy: jsonb('default_model_policy').$type<ModelPolicy>(),
  refineModelPolicy: jsonb('refine_model_policy').$type<ModelPolicy>(),
  reviewModelPolicy: jsonb('review_model_policy').$type<ModelPolicy>(),
  cycleCap: integer('cycle_cap').notNull().default(5),
  wallTimeCapMs: integer('wall_time_cap_ms'),
  requiresIndependentReview: boolean('requires_independent_review').notNull().default(true),
  autoMerge: boolean('auto_merge').notNull().default(true),
  qaProfile: jsonb('qa_profile'),
  ...timestamps,
});

export const factoryCycles = pgTable(
  'factory_cycles',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    sourceIssueId: integer('source_issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    scopeVersion: integer('scope_version').notNull(),
    cycleNumber: integer('cycle_number').notNull(),
    deliveryId: integer('delivery_id').references(() => deliveries.id, { onDelete: 'set null' }),
    reviewRequestId: integer('review_request_id').references(() => reviewRequests.id, {
      onDelete: 'set null',
    }),
    state: text('state').notNull(),
    /** What triggered the repair: a review verdict, failing CI, or a merge conflict. */
    kind: text('kind').notNull().default('review'),
    /** Claimed head SHA the CI/conflict repair was raised for. */
    headSha: text('head_sha'),
    /** Prompt text of a CI/conflict repair; review repairs read the review request. */
    repairFindings: jsonb('repair_findings').$type<string[]>().notNull().default([]),
    ...timestamps,
  },
  (table) => [
    unique('factory_cycles_issue_scope_cycle_unique').on(
      table.sourceIssueId,
      table.scopeVersion,
      table.cycleNumber,
    ),
    uniqueIndex('factory_cycles_delivery_head_unique')
      .on(table.deliveryId, table.headSha)
      .where(sql`${table.headSha} IS NOT NULL`),
  ],
);

// One row per merge attempt for a pull request head. The unique key is the
// idempotency guard: a head is claimed once before the GitHub call, so
// concurrent triggers and redelivered webhooks never merge twice.
export const pullRequestMergeRequests = pgTable(
  'pull_request_merge_requests',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    pullRequestId: integer('pull_request_id')
      .notNull()
      .references(() => pullRequests.id, { onDelete: 'cascade' }),
    headSha: text('head_sha').notNull(),
    outcome: text('outcome').notNull(),
    errorClass: text('error_class'),
    ...timestamps,
  },
  (table) => [
    unique('pull_request_merge_requests_pr_head_unique').on(table.pullRequestId, table.headSha),
  ],
);

// Web push. The single VAPID key pair is generated by the server on first
// use; the fixed id makes concurrent creation from two containers collapse
// into one row.
export const pushVapidKeys = pgTable(
  'push_vapid_keys',
  {
    id: integer('id').primaryKey(),
    publicKey: text('public_key').notNull(),
    privateKey: text('private_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [check('push_vapid_keys_singleton', sql`${table.id} = 1`)],
);

export const pushSubscriptions = pgTable('push_subscriptions', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  // A capability URL: never returned by the API and never logged.
  endpoint: text('endpoint').notNull().unique(),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  label: text('label').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
});

// One row per open notification episode. The row goes away when the problem
// does, so the same problem returning is a new episode. `notified_at` is the
// send claim.
export const pushEvents = pgTable('push_events', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  eventKey: text('event_key').notNull().unique(),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
  notifiedAt: timestamp('notified_at', { withTimezone: true }),
});
