import { sql } from 'drizzle-orm';
import {
  boolean,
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
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type {
  AutomationAction,
  AutomationConditions,
  AutomationTrigger,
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

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdateFn(() => new Date()),
};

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
    ...timestamps,
  },
  (table) => [
    unique('issues_project_id_key_unique').on(table.projectId, table.key),
    index('issues_parent_id_idx').on(table.parentId),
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
