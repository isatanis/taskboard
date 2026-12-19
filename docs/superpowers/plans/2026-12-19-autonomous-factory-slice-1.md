# Autonomous Factory Slice 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the first factory slice: project workspaces, pinned skill packs, owner settings for agents and workspace skills, issue start mode, automatic review/fix revision, and a cycle cap of 5.

**Architecture:** Taskboard stays the control plane. New owner-only services store skill packs, project factory profiles, agent setting revisions, start mode, and factory cycles. `changes_requested` revises the source order inside the delivery transaction. The managed runner materializes the snapshotted skills into a per-project workspace and appends a skill index to the child prompt. QA orders, auto-merge, and the autonomous approval starter stay out of this slice.

**Tech Stack:** Node ≥ 22, strict TypeScript ESM, Hono, Drizzle + PostgreSQL, Zod in `src/shared/contracts.ts`, React 19 SPA, standalone `runner/`.

**Spec:** `docs/superpowers/specs/2026-12-19-autonomous-development-factory-design.md`

## Global Constraints

- Node ≥ 22, strict TypeScript, ESM. Server imports use `.js` extensions.
- Zod schemas live only in `src/shared/contracts.ts`. No Node/DOM APIs there.
- `runner/` imports nothing from `src/server/`.
- Schema changes require `npm run db:generate` and a committed migration in the same change. Never hand-edit `migrations/` SQL or `migrations/meta/` snapshots.
- Owner settings are session + CSRF routes under `/api/v1/work`. Tokens cannot patch them.
- Live orders keep snapshotted model tuple, skill pin, skill ids, start mode, and cycle cap.
- Default `issues.start_mode` is `autonomous`. Default factory cycle cap is `5`.
- First slice does not create `qa` orders, merge pull requests, or auto-approve autonomous issues.
- Integration tests require `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test`.
- Run `npm run typecheck` and `TEST_DATABASE_URL=... npm test` before claiming the slice done.
- Durable artifacts are English.
- Living docs that change with this slice: `docs/architecture.md`, `docs/runner.md`, `docs/mcp.md` if MCP payloads change, README Features, `docs/development.md` only if the test/migration workflow changes.

## File map

| Path | Responsibility |
|---|---|
| `src/server/db/schema.ts` | `start_mode`, `factory_role`, `model_profile_revision`, `skill_packs`, `project_factory_profiles`, `factory_cycles` |
| `src/shared/contracts.ts` | Request/response schemas for the new fields and owner routes |
| `src/server/services/agents.ts` | Owner update of agent settings and model-profile revision |
| `src/server/services/skillPacks.ts` | Register/list skill packs |
| `src/server/services/factoryProfiles.ts` | Read/write project factory profiles |
| `src/server/services/factoryCycles.ts` | Count cycles, auto-revise or hold at cap |
| `src/server/services/workOrders.ts` | Snapshot skill pin, start mode, cycle cap at approval |
| `src/server/services/deliveries.ts` | After `recordReviewVerdictTx`, call factory cycle handler |
| `src/server/services/issues.ts` | Persist `startMode` on create |
| `src/server/services/workOverview.ts` | Surface `factory_cycle_cap` and missing factory profile |
| `src/server/routes/work.ts` | Owner routes for agent patch, skill packs, factory profile |
| `src/web/pages/SettingsPage.tsx` | Edit agent model, effort, role, capacity |
| `src/web/pages/ProjectsPage.tsx` | Factory workspace settings and skill picker |
| `src/web/components/QuickCreate.tsx` | Start-mode select, default autonomous |
| `runner/src/workspace.ts` | Provision under `projects/<slug>/runs/...` |
| `runner/src/skills.ts` | Materialize pinned pack skills into the run |
| `runner/src/managedRunner.ts` | Fetch snapshot skills, materialize, append prompt index |
| `runner/src/taskboardClient.ts` | Parse new work payload fields |
| `docs/architecture.md`, `docs/runner.md`, `README.md` | Living docs for the shipped slice |

---

### Task 1: Schema, contracts, and migration

**Files:**
- Modify: `src/server/db/schema.ts`
- Modify: `src/shared/contracts.ts`
- Modify: `tests/integration/schema.test.ts`
- Create: generated files under `migrations/` via `npm run db:generate`

**Interfaces:**
- Produces: `startModeSchema = z.enum(['human_gated', 'autonomous'])`
- Produces: `factoryRoleSchema = z.enum(['implementer', 'reviewer', 'qa'])`
- Produces: `skillPackSchema`, `projectFactoryProfileSchema`, `updateAgentRequestSchema`
- Produces: `workOrderSnapshotSchema` fields `skillPin`, `startMode`, `factoryCycleCap`, `roleSkillIds`
- Produces: `workSchema` fields `projectSlug`, `factoryRole`, `skillIndex`

- [ ] **Step 1: Write the failing schema/contract tests**

Add to `tests/integration/schema.test.ts` a case that inserts a project factory profile and a skill pack after migrating. Add a unit-less contract assertion in `tests/integration/workSchema.test.ts` (or a new `tests/unit/factoryContracts.test.ts`) that parses:

```ts
import { describe, expect, it } from 'vitest';
import {
  startModeSchema,
  factoryRoleSchema,
  updateAgentRequestSchema,
  workOrderSnapshotSchema,
} from '../../src/shared/contracts.js';

describe('factory contracts', () => {
  it('defaults are encoded by callers; schemas accept the factory enums', () => {
    expect(startModeSchema.parse('autonomous')).toBe('autonomous');
    expect(factoryRoleSchema.parse('reviewer')).toBe('reviewer');
    expect(
      updateAgentRequestSchema.parse({
        modelProfile: {
          profileId: 'impl-1',
          provider: 'anthropic',
          model: 'claude-opus-4-6',
          reasoningEffort: 'high',
          allowedKinds: ['implement'],
        },
        factoryRole: 'implementer',
        capacity: 2,
      }).capacity,
    ).toBe(2);
  });

  it('snapshot accepts skill pin and cycle cap', () => {
    const parsed = workOrderSnapshotSchema.parse({
      objective: 'Ship factory slice',
      criteria: [{ id: 'c1', text: 'Review loop runs' }],
      allowedRepositoryIds: [1],
      requiredArtifactRoles: [{ role: 'patch', kind: 'pr', repositoryId: 1 }],
      requiresHumanReview: false,
      maxAttempts: 3,
      skillPin: { packId: 1, sha: 'a'.repeat(40) },
      startMode: 'human_gated',
      factoryCycleCap: 5,
      roleSkillIds: { implementer: ['pre-pr-gate'], reviewer: ['team-pr-review'], qa: [] },
    });
    expect(parsed.factoryCycleCap).toBe(5);
  });
});
```

Use the existing snapshot fixture fields from `tests/integration/reviews.test.ts` if the minimal object above fails current required keys; copy a real snapshot from that file and add the new keys.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/unit/factoryContracts.test.ts`

Expected: FAIL because `startModeSchema` is not exported.

- [ ] **Step 3: Add schema columns and tables**

In `src/server/db/schema.ts`:

```ts
export const startModeEnum = pgEnum('start_mode', ['human_gated', 'autonomous']);
export const factoryRoleEnum = pgEnum('factory_role', ['implementer', 'reviewer', 'qa']);
```

On `issues`, add:

```ts
startMode: startModeEnum('start_mode').notNull().default('autonomous'),
```

On `agents`, add:

```ts
factoryRole: factoryRoleEnum('factory_role'),
modelProfileRevision: integer('model_profile_revision').notNull().default(1),
```

Add tables:

```ts
export const skillPacks = pgTable('skill_packs', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  name: text('name').notNull(),
  gitUrl: text('git_url').notNull(),
  pinSha: text('pin_sha').notNull(),
  ...timestamps,
});

export const projectFactoryProfiles = pgTable('project_factory_profiles', {
  projectId: integer('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  skillPackId: integer('skill_pack_id').references(() => skillPacks.id),
  skillPinSha: text('skill_pin_sha'),
  alwaysOnRulePath: text('always_on_rule_path'),
  roleSkillIds: jsonb('role_skill_ids').$type<{
    implementer: string[];
    reviewer: string[];
    qa: string[];
  }>().notNull(),
  defaultStartMode: startModeEnum('default_start_mode').notNull().default('autonomous'),
  defaultModelPolicy: jsonb('default_model_policy'),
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
    ...timestamps,
  },
  (table) => [
    unique('factory_cycles_issue_scope_cycle_unique').on(
      table.sourceIssueId,
      table.scopeVersion,
      table.cycleNumber,
    ),
  ],
);
```

Keep `qaProfile` and `autoMerge` stored now so later slices do not need another profile migration. First-slice UI may hide auto-merge controls.

- [ ] **Step 4: Extend contracts**

In `src/shared/contracts.ts` add the enums and:

```ts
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
```

Add optional snapshot fields with defaults so old snapshots still parse:

```ts
skillPin: z.object({ packId: positiveIntSchema('Skill pack id'), sha: z.string().regex(/^[0-9a-f]{40}$/) }).nullable().optional(),
startMode: startModeSchema.optional(),
factoryCycleCap: z.number().int().min(1).max(20).optional(),
roleSkillIds: z.object({
  implementer: z.array(z.string().trim().min(1)),
  reviewer: z.array(z.string().trim().min(1)),
  qa: z.array(z.string().trim().min(1)),
}).optional(),
```

Add to `createIssueRequestSchema`:

```ts
startMode: startModeSchema.optional(),
```

Add to `workSchema`:

```ts
projectSlug: z.string().trim().min(1).optional(),
factoryRole: factoryRoleSchema.nullable().optional(),
skillIndex: z.object({
  role: factoryRoleSchema,
  alwaysOnRulePath: z.string().nullable(),
  skillIds: z.array(z.string()),
  pinSha: z.string().nullable(),
}).nullable().optional(),
```

Export the new inferred types. Update `agentResponseSchema` with `factoryRole` and `modelProfileRevision`.

- [ ] **Step 5: Generate the migration**

Run: `npm run db:generate`

Expected: a new `migrations/00xx_*.sql` plus meta snapshot. Do not hand-edit them.

- [ ] **Step 6: Re-run contract tests**

Run: `npx vitest run tests/unit/factoryContracts.test.ts`

Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add src/server/db/schema.ts src/shared/contracts.ts tests/unit/factoryContracts.test.ts migrations
git commit -m "feat: add factory schema and contracts for slice 1"
```

---

### Task 2: Owner agent settings update

**Files:**
- Modify: `src/server/services/agents.ts`
- Modify: `src/server/routes/work.ts`
- Modify: `tests/integration/workControls.test.ts` or create `tests/integration/factorySettings.test.ts`

**Interfaces:**
- Consumes: `updateAgentRequestSchema`
- Produces: `agentsService.updateAgent(agentId, input): Promise<Agent>`
- Produces: `PATCH /api/v1/work/agents/:id`

- [ ] **Step 1: Write the failing integration test**

```ts
it('lets the owner change model and effort, and refuses a token', async () => {
  const agent = await agents.registerAgent({
    tokenId: token.id,
    displayName: 'implementer',
    kind: 'runner',
    allowedProjectIds: [project.id],
    allowedRepositoryIds: [repo.id],
    modelProfile: {
      profileId: 'impl-1',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      allowedKinds: ['implement'],
    },
  });

  const updated = await agents.updateAgent(agent.id, {
    factoryRole: 'implementer',
    modelProfile: {
      profileId: 'impl-1',
      provider: 'anthropic',
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
      allowedKinds: ['implement'],
    },
  });
  expect(updated.modelProfile?.model).toBe('claude-opus-4-6');
  expect(updated.modelProfileRevision).toBe(2);

  const tokenRes = await app.request(`/api/v1/work/agents/${agent.id}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token.plaintext}`, 'content-type': 'application/json' },
    body: JSON.stringify({ capacity: 3 }),
  });
  expect(tokenRes.status).toBe(401);
});
```

Wire the test with the existing session helper used in `tests/integration/workControls.test.ts`.

- [ ] **Step 2: Run the test to verify it fails**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/factorySettings.test.ts`

Expected: FAIL with `updateAgent is not a function` or 404.

- [ ] **Step 3: Implement `updateAgent`**

In `createAgentsService`:

```ts
async function updateAgent(agentId: number, raw: UpdateAgentRequest): Promise<Agent> {
  const parsed = updateAgentRequestSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
  const data = parsed.data;
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(agents).where(eq(agents.id, agentId)).limit(1);
    if (!row) throw new ApiError(404, `Unknown agent ${agentId}`);
    const nextProfile = data.modelProfile === undefined ? row.modelProfile : data.modelProfile;
    const profileChanged =
      data.modelProfile !== undefined &&
      JSON.stringify(data.modelProfile) !== JSON.stringify(row.modelProfile);
    const [updated] = await tx
      .update(agents)
      .set({
        displayName: data.displayName ?? row.displayName,
        enabled: data.enabled ?? row.enabled,
        factoryRole: data.factoryRole === undefined ? row.factoryRole : data.factoryRole,
        capacity: data.capacity ?? row.capacity,
        allowedProjectIds: data.allowedProjectIds ?? row.allowedProjectIds,
        allowedRepositoryIds: data.allowedRepositoryIds ?? row.allowedRepositoryIds,
        capabilityLabels: data.capabilityLabels ?? row.capabilityLabels,
        modelProfile: nextProfile,
        modelProfileRevision: profileChanged ? row.modelProfileRevision + 1 : row.modelProfileRevision,
        runnerLabel: data.runnerLabel === undefined ? row.runnerLabel : data.runnerLabel,
      })
      .where(eq(agents.id, agentId))
      .returning();
    return updated;
  });
}
```

Validate allowlist ids with the existing `assertRefsExist` helper. Recompute `model-profile:<id>` capability label when the profile changes.

- [ ] **Step 4: Mount the owner route**

In `src/server/routes/work.ts`:

```ts
routes.patch('/agents/:id', requireSession, async (c) => {
  const id = parseId(c, c.req.param('id'));
  if (id === null) return error(c, 400, 'Agent id must be a positive integer');
  const parsed = updateAgentRequestSchema.safeParse(await parseJsonBody(c));
  if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
  try {
    const agent = await createAgentsService(c.get('db')).updateAgent(id, parsed.data);
    return c.json(agent);
  } catch (err) {
    const mapped = apiErrorResponse(c, err);
    if (mapped) return mapped;
    throw err;
  }
});
```

Keep this behind session auth. Do not add an MCP tool.

- [ ] **Step 5: Run the test to verify it passes**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/factorySettings.test.ts`

Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/server/services/agents.ts src/server/routes/work.ts tests/integration/factorySettings.test.ts
git commit -m "feat: allow owners to update agent model and factory role"
```

---

### Task 3: Skill packs and project factory profiles

**Files:**
- Create: `src/server/services/skillPacks.ts`
- Create: `src/server/services/factoryProfiles.ts`
- Modify: `src/server/routes/work.ts`
- Modify: `tests/integration/factorySettings.test.ts`

**Interfaces:**
- Produces: `createSkillPacksService(db).register({ name, gitUrl, pinSha })`
- Produces: `createFactoryProfilesService(db).upsert(projectId, input)`
- Produces: `GET/POST /api/v1/work/skill-packs`
- Produces: `GET/PUT /api/v1/work/projects/:id/factory-profile`

- [ ] **Step 1: Write the failing test**

```ts
it('stores a workspace skill selection and rejects a token write', async () => {
  const pack = await skillPacks.register({
    name: 'agent-skills',
    gitUrl: 'https://github.com/isatanis/agent-skills.git',
    pinSha: 'b'.repeat(40),
  });
  const profile = await factoryProfiles.upsert(project.id, {
    skillPackId: pack.id,
    skillPinSha: pack.pinSha,
    alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
    roleSkillIds: {
      implementer: ['pre-pr-gate', 'own-pr-shepherd'],
      reviewer: ['team-pr-review'],
      qa: ['post-deploy-qa'],
    },
    cycleCap: 5,
  });
  expect(profile.roleSkillIds.reviewer).toEqual(['team-pr-review']);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/factorySettings.test.ts`

Expected: FAIL because the services do not exist.

- [ ] **Step 3: Implement the services**

`register` validates `pinSha` as 40 lowercase hex chars and `gitUrl` as an `https://` or `git@` URL. `upsert` refuses a pin SHA that does not match the pack's current `pinSha` unless the request also updates the pack pin. `cycleCap` defaults to 5. Unknown `projectId` is 404.

- [ ] **Step 4: Mount owner routes**

`POST /skill-packs`, `GET /skill-packs`, `PUT /projects/:id/factory-profile`, `GET /projects/:id/factory-profile`. All `requireSession`. Token requests return 401.

- [ ] **Step 5: Run the test to verify it passes**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/factorySettings.test.ts`

Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/server/services/skillPacks.ts src/server/services/factoryProfiles.ts src/server/routes/work.ts tests/integration/factorySettings.test.ts src/shared/contracts.ts
git commit -m "feat: add skill packs and project factory profiles"
```

---

### Task 4: Issue start mode and approval snapshot

**Files:**
- Modify: `src/server/services/issues.ts`
- Modify: `src/server/services/workOrders.ts`
- Modify: `src/web/components/QuickCreate.tsx`
- Modify: `tests/integration/factorySettings.test.ts`

**Interfaces:**
- Consumes: `createIssueRequestSchema.startMode`
- Produces: issue responses include `startMode`
- Produces: approved snapshots include `skillPin`, `startMode`, `factoryCycleCap`, `roleSkillIds`

- [ ] **Step 1: Write the failing test**

```ts
it('defaults new issues to autonomous and snapshots factory settings at approval', async () => {
  const issue = await issues.create({
    projectId: project.id,
    title: 'Factory start',
    assigneeKind: 'agent',
    repositoryIds: [repo.id],
  });
  expect(issue.startMode).toBe('autonomous');

  const gated = await issues.create({
    projectId: project.id,
    title: 'Human gated',
    startMode: 'human_gated',
    assigneeKind: 'agent',
    repositoryIds: [repo.id],
  });
  const order = await workOrders.approve(gated.id, ownerKey, randomUUID(), {
    expectedScopeVersion: gated.scopeVersion,
    snapshot: baseSnapshot,
  });
  expect(order.snapshot.startMode).toBe('human_gated');
  expect(order.snapshot.factoryCycleCap).toBe(5);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/factorySettings.test.ts`

Expected: FAIL because `startMode` is missing on the issue response.

- [ ] **Step 3: Persist start mode and snapshot factory fields**

On issue insert, write `startMode: data.startMode ?? 'autonomous'`. Include `startMode` on issue responses.

In `approve` / `revise`, after building the snapshot, load the project factory profile if present and set:

```ts
snapshot.skillPin = profile?.skillPackId && profile.skillPinSha
  ? { packId: profile.skillPackId, sha: profile.skillPinSha }
  : null;
snapshot.startMode = issue.startMode;
snapshot.factoryCycleCap = profile?.cycleCap ?? 5;
snapshot.roleSkillIds = profile?.roleSkillIds ?? { implementer: [], reviewer: [], qa: [] };
```

A later profile edit must not rewrite `order.snapshot`.

Autonomous issues still need today's owner approval in this slice. If `startMode === 'autonomous'` and no factory profile exists, leave the issue unapproved; Task 6 surfaces the hold.

- [ ] **Step 4: Add the QuickCreate control**

In `src/web/components/QuickCreate.tsx`, add a start-mode `<select>` defaulting to `autonomous`, send `startMode` on `POST /api/v1/issues`. Use `api()`.

- [ ] **Step 5: Run the test to verify it passes**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/factorySettings.test.ts`

Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/server/services/issues.ts src/server/services/workOrders.ts src/web/components/QuickCreate.tsx src/shared/contracts.ts tests/integration/factorySettings.test.ts
git commit -m "feat: persist issue start mode and snapshot factory settings"
```

---

### Task 5: Automatic revision on changes_requested and cycle cap

**Files:**
- Create: `src/server/services/factoryCycles.ts`
- Modify: `src/server/services/deliveries.ts`
- Modify: `src/server/services/workOrders.ts`
- Modify: `src/server/services/workOverview.ts`
- Modify: `tests/integration/reviews.test.ts`

**Interfaces:**
- Consumes: `recordReviewVerdictTx` result (`verdict`, `findings`, `sourceOrderId`, `deliveryId`)
- Produces: `applyFactoryReviewOutcomeTx(tx, { sourceOrderId, reviewRequestId, verdict, findings })`
- Produces: hold reason `factory_cycle_cap`

Current `revise()` calls `assertHumanOwner`. Add `reviseFromFactoryTx` that reuses the same snapshot/supersede path with `ownerKey` `user:<owner>` is wrong. Use a dedicated internal function that does not go through the session receipt owner, and record `actorKind: 'system'`.

- [ ] **Step 1: Change the existing review test**

In `tests/integration/reviews.test.ts`, the case `changes_requested blocks acceptance, creates no automatic revision, and the owner revision path works` currently expects `sourceOrders).toHaveLength(1)`. Replace that expectation:

```ts
expect(decided.verdict).toBe('changes_requested');
const sourceOrders = await testDb
  .select()
  .from(workOrdersTable)
  .where(eq(workOrdersTable.issueId, s.issue.id));
expect(sourceOrders).toHaveLength(2);
expect(sourceOrders.find((row) => row.id === s.order.id)?.state).toBe('superseded');
expect(sourceOrders.find((row) => row.state === 'queued')?.snapshot.objective).toBe(
  s.snapshot.objective,
);
```

Add a second test that records five `changes_requested` cycles and expects the fifth source order `held` with `holdReason === 'factory_cycle_cap'`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/reviews.test.ts`

Expected: FAIL because only one source order exists.

- [ ] **Step 3: Implement `applyFactoryReviewOutcomeTx`**

```ts
export async function applyFactoryReviewOutcomeTx(
  tx: Executor,
  args: {
    sourceOrderId: number;
    reviewRequestId: number;
    deliveryId: number;
    verdict: 'pass' | 'changes_requested' | 'inconclusive';
    findings: ReviewFinding[];
  },
): Promise<void> {
  if (args.verdict === 'pass') return;
  if (args.verdict === 'inconclusive') {
    await holdSourceOrder(tx, args.sourceOrderId, 'factory_review_inconclusive');
    return;
  }
  const cycleNumber = await nextCycleNumber(tx, args.sourceOrderId);
  const cap = sourceOrder.snapshot.factoryCycleCap ?? 5;
  await tx.insert(factoryCycles).values({
    sourceIssueId: sourceOrder.issueId,
    scopeVersion: sourceOrder.scopeVersion,
    cycleNumber,
    deliveryId: args.deliveryId,
    reviewRequestId: args.reviewRequestId,
    state: cycleNumber >= cap ? 'held' : 'repairing',
  });
  if (cycleNumber >= cap) {
    await holdSourceOrder(tx, args.sourceOrderId, 'factory_cycle_cap');
    return;
  }
  const feedbackMd = formatFindings(args.findings);
  await reviseFromFactoryTx(tx, args.sourceOrderId, feedbackMd);
}
```

Call this from `deliveries.ts` immediately after `recordReviewVerdictTx`, in the same transaction.

`reviseFromFactoryTx` copies the current snapshot, supersedes the submitted order, bumps `scopeVersion` the same way owner revise does, inserts a queued replacement, and writes the findings as a system comment. It must not accept the delivery.

- [ ] **Step 4: Surface the hold in the overview**

In `workOverview.ts`, treat `factory_cycle_cap` and `factory_review_inconclusive` as `needsAttention` with those blocker strings.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/reviews.test.ts tests/integration/workOverview.test.ts`

Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/server/services/factoryCycles.ts src/server/services/deliveries.ts src/server/services/workOrders.ts src/server/services/workOverview.ts tests/integration/reviews.test.ts
git commit -m "feat: auto-revise changes_requested until the factory cycle cap"
```

---

### Task 6: Work payload fields for the runner

**Files:**
- Modify: `src/server/services/workQueue.ts`
- Modify: `src/server/services/workContext.ts`
- Modify: `runner/src/taskboardClient.ts`
- Modify: `tests/integration/workQueue.test.ts`
- Modify: `tests/unit/managedRunner.test.ts` if the fake client builds work payloads

**Interfaces:**
- Produces: acquired `work.projectSlug`, `work.factoryRole`, `work.skillIndex`

- [ ] **Step 1: Write the failing acquisition test**

After approving an order on a project with a factory profile and a reviewer/implementer role agent, claim work and assert:

```ts
expect(acquired.work?.projectSlug).toBe(project.slug);
expect(acquired.work?.skillIndex?.skillIds).toContain('pre-pr-gate');
expect(acquired.work?.factoryRole).toBe('implementer');
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/workQueue.test.ts`

Expected: FAIL because `projectSlug` is undefined.

- [ ] **Step 3: Fill the payload from the order snapshot and agent role**

When building `Work`, set `projectSlug` from the project row, `factoryRole` from `agents.factory_role`, and `skillIndex` from `snapshot.roleSkillIds[role]` plus `snapshot.skillPin`.

Update `runner/src/taskboardClient.ts` validators so unknown extra fields are accepted and the new fields are type-checked when present.

- [ ] **Step 4: Run the test to verify it passes**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/workQueue.test.ts`

Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/services/workQueue.ts src/server/services/workContext.ts runner/src/taskboardClient.ts tests/integration/workQueue.test.ts
git commit -m "feat: carry project slug and skill index on managed work"
```

---

### Task 7: Project workspace layout and skill materialization

**Files:**
- Modify: `runner/src/workspace.ts`
- Create: `runner/src/skills.ts`
- Modify: `runner/src/managedRunner.ts`
- Modify: `runner/src/prompt.ts`
- Modify: `runner/src/config.ts`
- Modify: `runner.env.example`
- Modify: `tests/unit/runnerWorkspace.test.ts`
- Create: `tests/unit/runnerSkills.test.ts`

**Interfaces:**
- Consumes: `work.projectSlug`, `work.skillIndex`
- Produces: `prepareWorkspace(..., { projectSlug })` creating `<root>/projects/<slug>/runs/<issueKey>-r<runId>/`
- Produces: `materializeSkills({ packGitUrl, pinSha, skillIds, destDir }): Promise<{ skillPaths: Record<string, string> }>`
- Produces: `withSkillAppendix(prompt, skillIndex, skillPaths): string`

- [ ] **Step 1: Write the failing runner tests**

```ts
it('creates the run under the project workspace', async () => {
  const prepared = await prepareWorkspace(work, mappings, {
    root,
    projectSlug: 'taskboard',
  });
  expect(prepared.cwd.startsWith(join(root, 'projects', 'taskboard', 'runs'))).toBe(true);
});

it('materializes only the selected skills from a pinned local pack', async () => {
  const result = await materializeSkills({
    sourceDir: fixturePack,
    pinSha: fixtureSha,
    skillIds: ['pre-pr-gate'],
    destDir: join(root, 'skills'),
  });
  expect(result.skillPaths['pre-pr-gate']).toContain('pre-pr-gate');
  expect(result.skillPaths['team-pr-review']).toBeUndefined();
});
```

For the unit test, `materializeSkills` may copy from a local fixture directory that already matches `pinSha`. Production fetch/clone of `gitUrl` belongs in the same module behind a `sourceDir` or `gitUrl` option. If clone is implemented, pin verification is `git rev-parse HEAD === pinSha`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/unit/runnerWorkspace.test.ts tests/unit/runnerSkills.test.ts`

Expected: FAIL because `projectSlug` is ignored and `skills.ts` does not exist.

- [ ] **Step 3: Implement layout and materialization**

Keep current worktree safety: expected remote, base SHA, no force-delete. Change only the run directory prefix when `projectSlug` is present. Durable `projects/<slug>/repos/` clones may be created as fetch sources; the operator primary checkout in `RUNNER_REPOSITORIES` stays the identity source.

Add optional `RUNNER_SKILL_PACK_GIT_URL` in `runner/src/config.ts` and `runner.env.example`. When `work.skillIndex` is present and the URL is unset, refuse to spawn and raise the same typed setup block used for a missing repository mapping.

`managedRunner.ts` after `prepareWorkspace`:

```ts
const skills = work.skillIndex
  ? await materializeSkills({
      gitUrl: config.skillPackGitUrl,
      pinSha: work.skillIndex.pinSha,
      skillIds: work.skillIndex.skillIds,
      destDir: join(projectRoot, 'skills', work.skillIndex.pinSha ?? 'none'),
    })
  : null;
const prompt = `${withWorkspaceAppendix(...)}\n${withSkillAppendix(...)}\n${buildOutcomeInstructions(...)}\n`;
```

If the pin is missing or materialization fails, do not spawn. Ask a setup question or release `workspace_uncertain`, matching current workspace setup failures.

Do not copy skills into `~/.cursor/skills` or `~/.claude/skills`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run tests/unit/runnerWorkspace.test.ts tests/unit/runnerSkills.test.ts tests/unit/managedRunner.test.ts`

Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add runner/src/workspace.ts runner/src/skills.ts runner/src/managedRunner.ts runner/src/prompt.ts tests/unit/runnerWorkspace.test.ts tests/unit/runnerSkills.test.ts tests/unit/managedRunner.test.ts
git commit -m "feat: provision project workspaces and materialize pinned skills"
```

---

### Task 8: Owner settings UI

**Files:**
- Modify: `src/web/pages/SettingsPage.tsx`
- Modify: `src/web/pages/ProjectsPage.tsx`
- Modify: `src/web/api/client.ts` only if a helper is required; keep using `api()`

**Interfaces:**
- Consumes: `PATCH /api/v1/work/agents/:id`, `GET/POST /api/v1/work/skill-packs`, `GET/PUT /api/v1/work/projects/:id/factory-profile`

- [ ] **Step 1: Add agent edit controls**

On each managed-agent card, add fields for factory role, model, provider, exact model, reasoning effort, and capacity. Save with `api('/api/v1/work/agents/' + id, { method: 'PATCH', body: JSON.stringify(...) })`. Keep the existing print-inspired styles in `styles.css`. No CSS framework.

- [ ] **Step 2: Add project factory workspace form**

On `ProjectsPage`, for a managed project, add a Factory workspace section: skill pack select, pin SHA, per-role skill id checkboxes or comma lists, cycle cap, default start mode. Save with PUT factory-profile.

- [ ] **Step 3: Verify in the browser**

Start the API and Vite app. Create a token, register an agent, change model/effort, save a project skill selection, create an issue and confirm the start-mode default is autonomous. Record what you clicked and what the UI showed.

- [ ] **Step 4: Commit**

```bash
git add src/web/pages/SettingsPage.tsx src/web/pages/ProjectsPage.tsx src/web/components/QuickCreate.tsx src/web/styles.css
git commit -m "feat: add factory agent and workspace settings UI"
```

---

### Task 9: Living docs and full verification

**Files:**
- Modify: `docs/architecture.md`
- Modify: `docs/runner.md`
- Modify: `README.md`
- Modify: `docs/mcp.md` if `workSchema` payload fields are documented there
- Modify: `AGENTS.md` only if a command or architecture rule changed

- [ ] **Step 1: Update living docs**

Document: start mode, editable agent model profiles, factory profiles, auto-revision, cycle cap 5, project workspace paths, skill materialization, and that QA/auto-merge are not in this slice. Verify every route and env name against the code.

- [ ] **Step 2: Run typecheck and tests**

```bash
docker compose -f docker-compose.test.yml up -d
npm run typecheck
TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npm test
```

Expected: typecheck exit 0; tests pass with the test database set.

- [ ] **Step 3: Commit**

```bash
git add docs/architecture.md docs/runner.md docs/mcp.md README.md
git commit -m "docs: describe factory slice 1 workspace, skills, and review loop"
```

## Out of scope for this plan

- Autonomous approval starter
- `qa` order kind, pre-merge smoke, post-merge QA
- GitHub App write permissions and auto-merge
- Mixing factory roles in one runner process

## Self-review

- Schema/contracts: Task 1
- Editable agent model/effort/role: Task 2 and Task 8
- Skill packs and workspace skill picker: Task 3 and Task 8
- Start mode field: Task 4
- Snapshot isolation: Task 4
- Auto revision and cap 5: Task 5
- Project workspace and skill materialization: Task 6 and Task 7
- Docs and verification: Task 9
- QA/merge left to later plans, matching the spec's first-slice boundary
