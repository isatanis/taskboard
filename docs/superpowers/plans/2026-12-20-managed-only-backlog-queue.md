# Managed-only Backlog Queue Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every project managed, auto-queue eligible backlog issues, let runners acquire that backlog work, and auto-accept deliveries whose evidence is complete.

**Architecture:** Keep work orders, leases, receipts, deliveries, questions, and evidence gates. Remove `legacy` as a live mode. After a leaf issue is created, a shared helper derives the snapshot and writes a queued order while the issue stays `backlog`. Acquisition admits `backlog` or `todo` + `agent`. Auto-accept no longer waits for a human-review click or `onPrMerged: done` when the snapshot does not require human review.

**Tech Stack:** TypeScript, Hono, Drizzle/Postgres, Zod contracts, React 19, Vitest.

## Global Constraints

- Node ≥ 22, strict TypeScript, ESM. Server imports use `.js` extensions.
- Schemas live only in `src/shared/contracts.ts`.
- After schema changes run `npm run db:generate` and commit the generated migration in the same change. Never hand-edit generated snapshots. Custom SQL for data backfill may be appended to the generated migration only when Drizzle cannot express the data move; prefer a boot backfill in TypeScript for issue/order conversion.
- Integration tests require `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test`.
- Do not commit unless the user asks.
- Living docs listed in the spec ship in the same change.
- Existing explicit-snapshot approve/revise routes stay valid for tests that insert issues without going through `createIssue`.

## File map

| File | Responsibility |
|---|---|
| `src/server/db/schema.ts` | Default `executionMode` becomes `managed`. |
| `migrations/0020_*.sql` | Flip existing `legacy` rows to `managed` and change the column default. |
| `src/server/services/autoQueue.ts` | Eligibility + derive + queue helper used by create/follow-up/proposal/resume/backfill. |
| `src/server/lib/defaultWorkSnapshot.ts` | Auto-queued snapshots set `requiresHumanReview: false`. |
| `src/server/services/issues.ts` | `createIssue` calls auto-queue; queued issues may be edited and requeued. |
| `src/server/services/runs.ts` | Follow-up create calls auto-queue. |
| `src/server/services/proposals.ts` | Applied children call auto-queue. |
| `src/server/services/reviews.ts` | Review issues stay out of auto-queue. |
| `src/server/services/workQueue.ts` | Acquire `backlog` or `todo` + `agent`. |
| `src/server/services/workOverview.ts` | Queued backlog work is ready. |
| `src/server/services/reconcileDelivery.ts` | Research can auto-accept; `policy_not_done` does not block when human review is not required. |
| `src/server/services/projects.ts` | New projects are managed; mode switch refuses `legacy`; resume auto-queues. |
| `src/server/services/legacyBackfill.ts` | Convert leftover legacy claims and queue eligible backlog leaves. |
| `src/server/index.ts` | Run the backfill after migrations. |
| `runner/src/config.ts`, `runner/src/index.ts` | Default `RUNNER_MODE=managed`; `legacy` refuses to start. |
| `src/web/components/WorkControls.tsx`, `src/web/pages/ProjectsPage.tsx`, `src/web/pages/IssueDetailPage.tsx` | Drop Start work and legacy chrome. |
| `README.md`, `docs/architecture.md`, `docs/mcp.md`, `docs/runner.md`, `docs/getting-started.md` | Owner/runner/MCP docs. |

---

### Task 1: Default projects to managed

**Files:**
- Modify: `src/server/db/schema.ts`
- Modify: `src/server/services/projects.ts`
- Modify: `src/shared/contracts.ts` (`executionModeSchema` stays; request schemas still omit `executionMode`)
- Test: `tests/integration/workControls.test.ts`

**Interfaces:**
- Produces: `createProject` returns `executionMode: 'managed'`
- Mode switch target `legacy` is refused with 409

- [ ] **Step 1: Write the failing tests**

In `tests/integration/workControls.test.ts`, change `list responses carry explicit executionMode and defaults stay legacy` to expect `managed`. Add:

```ts
it('refuses a switch back to legacy', async () => {
  const project = await seedProject('managed');
  const res = await req('POST', `/api/v1/work/projects/${project.id}/mode`, {
    mode: 'legacy',
    confirm: true,
    requestId: randomUUID(),
  });
  expect(res.status).toBe(409);
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/workControls.test.ts`

Expected: FAIL, created project is still `legacy`.

- [ ] **Step 3: Change the default and refuse legacy**

In `schema.ts`:

```ts
executionMode: executionModeEnum('execution_mode').notNull().default('managed'),
```

In `projects.ts` `setExecutionMode`, refuse `target === 'legacy'` before any legacy-queue scan. Keep `managed` ↔ `paused`.

- [ ] **Step 4: Generate the migration**

Run: `npm run db:generate`

Then append to the generated SQL, without editing `migrations/meta/`:

```sql
UPDATE "projects" SET "execution_mode" = 'managed' WHERE "execution_mode" = 'legacy';
```

- [ ] **Step 5: Re-run the tests**

Expected: PASS for the two mode tests. Other tests that `seedProject('legacy')` still pass until later tasks convert those fixtures.

---

### Task 2: Auto-queue eligible issues on create

**Files:**
- Create: `src/server/services/autoQueue.ts`
- Modify: `src/server/lib/defaultWorkSnapshot.ts`
- Modify: `src/server/services/issues.ts`
- Modify: `src/server/services/runs.ts`
- Modify: `src/server/services/proposals.ts`
- Test: `tests/integration/autoQueue.test.ts`
- Test: `tests/unit/defaultWorkSnapshot.test.ts`

**Interfaces:**
- Produces:

```ts
export async function autoQueueIssueTx(
  tx: Executor,
  issueId: number,
): Promise<{ queued: boolean; orderId: number | null }>;
```

- Consumes: `buildDefaultWorkSnapshot`, `deriveSnapshotForIssue` logic, factory snapshot fields, budget guard
- Eligible issue: managed project, leaf, `backlog`, no live order, no open question, predecessors done, not duplicate, not a review issue
- On success: insert queued order, set assignee `agent`, leave status `backlog`
- Idempotent if a live order already exists

- [ ] **Step 1: Write the failing tests**

`tests/unit/defaultWorkSnapshot.test.ts`: expect `requiresHumanReview` to be `false`.

`tests/integration/autoQueue.test.ts`:

```ts
it('queues a created leaf and leaves it in backlog', async () => {
  const project = await seedManagedProjectWithRepo();
  const issue = await createIssuesService(testDb).createIssue({
    projectId: project.id,
    title: 'Add markdown editor',
    assigneeKind: 'user',
  });
  expect(issue.status).toBe('backlog');
  expect(issue.assigneeKind).toBe('agent');
  const [order] = await testDb.select().from(workOrders).where(eq(workOrders.issueId, issue.id));
  expect(order?.state).toBe('queued');
  expect(order?.snapshot.requiresHumanReview).toBe(false);
});

it('does not queue a parent issue', async () => {
  // create parent, attach child, parent has no order
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/unit/defaultWorkSnapshot.test.ts tests/integration/autoQueue.test.ts`

Expected: FAIL, `requiresHumanReview` is true and create does not insert an order.

- [ ] **Step 3: Implement the helper and call it from create paths**

Set `requiresHumanReview: false` in `buildDefaultWorkSnapshot`.

Implement `autoQueueIssueTx` by reusing the approve snapshot assembly (derive repos, factory fields, guidance pin, budget). On budget overflow, insert the order as `held` with `context_budget_exceeded`. Catch unexpected derivation errors, write a timeline activity, and leave the issue without an order.

Call `autoQueueIssueTx` at the end of the `createIssue` transaction, after `insertIssueTx`. Do the same after follow-up `insertIssueTx` and after proposal-applied child inserts. Do **not** call it from `reviews.ts`.

- [ ] **Step 4: Re-run the new tests**

Expected: PASS.

---

### Task 3: Acquire backlog work and show it as ready

**Files:**
- Modify: `src/server/services/workQueue.ts`
- Modify: `src/server/services/workOverview.ts`
- Test: `tests/integration/workQueue.test.ts`
- Test: `tests/integration/workOverview.test.ts`
- Test: `tests/unit/workOverview.test.ts`

**Interfaces:**
- Acquisition admits `(status === 'backlog' || status === 'todo') && assigneeKind === 'agent'`
- Acquire still moves the issue to `in_progress`

- [ ] **Step 1: Write the failing tests**

In `workQueue.test.ts`, create an issue through the service and claim it without calling approve:

```ts
it('acquires auto-queued backlog work', async () => {
  const issue = await issuesSvc.createIssue({ projectId: project.id, title: 'Ready from backlog' });
  const claimed = await queue.claimNext({ tokenId, requestId: randomUUID() });
  expect(claimed.work?.issueKey).toBe(issue.key);
  expect((await issueRow(issue.id)).status).toBe('in_progress');
});
```

In overview tests, expect a queued backlog issue to classify as `ready`.

- [ ] **Step 2: Run and confirm fail**

Expected: FAIL, acquisition still requires `todo`.

- [ ] **Step 3: Relax the status predicate**

Replace every acquisition/overview check of `issue.status !== 'todo'` for queued work with a check that status is `backlog` or `todo`. Keep the `todo` + `agent` path for leftover approved rows.

- [ ] **Step 4: Re-run the tests**

Expected: PASS.

---

### Task 4: Allow scope edits while queued, freeze once running

**Files:**
- Modify: `src/server/services/issues.ts`
- Modify: `src/server/services/autoQueue.ts`
- Test: `tests/integration/autoQueue.test.ts`

**Interfaces:**
- Produces: `requeueIssueTx(tx, issueId)` supersedes a queued/retry_wait order with no running run and writes a fresh queued order at the new `scopeVersion`

- [ ] **Step 1: Write the failing tests**

```ts
it('rebuilds the queued snapshot after a title edit', async () => {
  const issue = await createIssuesService(testDb).createIssue({ projectId, title: 'Old' });
  const updated = await createIssuesService(testDb).updateIssue(issue.id, { title: 'New' });
  expect(updated.scopeVersion).toBe(issue.scopeVersion + 1);
  const live = await liveOrders(issue.id);
  expect(live).toHaveLength(1);
  expect(live[0]?.snapshot.objective).toBe('New');
});
```

Add a test that starts a run, then `updateIssue({ title: 'Nope' })` returns 409.

- [ ] **Step 2: Run and confirm fail**

Expected: FAIL, live order currently freezes title edits.

- [ ] **Step 3: Relax the freeze for queued work**

If the live order is `queued` or `retry_wait` and no run is `running`, allow title/description/acceptance/repository edits. After the scope bump, call `requeueIssueTx`. Keep the freeze for `running`, `submitted`, `held`, and `waiting_answer`. Assignee edits on queued work stay allowed and do not take the issue off the queue.

- [ ] **Step 4: Re-run the tests**

Expected: PASS.

---

### Task 5: Auto-accept complete evidence

**Files:**
- Modify: `src/server/services/reconcileDelivery.ts`
- Test: `tests/integration/deliveryMerge.test.ts`
- Test: `tests/integration/autoQueue.test.ts`

**Interfaces:**
- Auto-accept admits `implement` and `research`
- If `snapshot.requiresHumanReview` is false, do not add `policy_not_done`
- Evidence failures still block both auto and manual acceptance

- [ ] **Step 1: Write the failing test**

```ts
it('auto-accepts a complete auto-queued delivery on an onPrMerged review project', async () => {
  // create managed project with onPrMerged review, create issue, acquire, submit
  // passing checks + required PR artifact, plant verified merge observation
  // expect order accepted and issue done
});
```

Keep a test that a failing check leaves the order `submitted`.

- [ ] **Step 2: Run and confirm fail**

Expected: FAIL, current gate adds `human_review_required` and/or `policy_not_done`.

- [ ] **Step 3: Relax the two auto-only gates**

In the verdict builder:

```ts
if (order.kind !== 'implement' && order.kind !== 'research') {
  blockedReasons.push('not_implement');
}
if (snapshot.requiresHumanReview) blockedReasons.push('human_review_required');
if (
  snapshot.requiresHumanReview &&
  effectivePolicy(snapshot, project.onPrMerged) !== 'done'
) {
  blockedReasons.push('policy_not_done');
}
```

For `research`, skip the required-PR gate when the snapshot has no `pr` artifact role. Keep `no_required_pr` for `implement` orders that somehow lack a PR role.

- [ ] **Step 4: Re-run delivery and auto-queue tests**

Expected: PASS. Existing explicit snapshots with `requiresHumanReview: true` still wait for the owner.

---

### Task 6: Pause, resume, and leftover-claim backfill

**Files:**
- Create: `src/server/services/legacyBackfill.ts`
- Modify: `src/server/services/projects.ts`
- Modify: `src/server/index.ts`
- Test: `tests/integration/autoQueue.test.ts`

**Interfaces:**
- Produces: `runLegacyBackfill(db): Promise<void>`
- Resume from `paused` to `managed` calls auto-queue for eligible backlog leaves

- [ ] **Step 1: Write the failing tests**

```ts
it('does not queue while paused and queues on resume', async () => {
  // pause project, create issue, expect no order
  // resume, expect queued order
});
```

- [ ] **Step 2: Run and confirm fail**

- [ ] **Step 3: Implement pause skip, resume queue, and boot backfill**

`autoQueueIssueTx` returns immediately when the project is not `managed`.

On successful resume, scan backlog leaves in that project and call `autoQueueIssueTx`.

`runLegacyBackfill`:
- clear `claimedAt`/`heartbeatAt` on issues whose project is now managed
- if an issue is `in_progress` or `blocked`, has claim stamps or no live managed order, move it to `backlog` and unassign agent claim state
- auto-queue every eligible backlog leaf

Call `runLegacyBackfill` from `src/server/index.ts` after `runMigrations`.

- [ ] **Step 4: Re-run the tests**

Expected: PASS.

---

### Task 7: Retire the legacy runner and MCP claim path

**Files:**
- Modify: `runner/src/config.ts`
- Modify: `runner/src/index.ts`
- Modify: `src/server/services/issues.ts` (claims already refuse non-legacy; after migration every project is managed-family)
- Test: `tests/unit/runnerEnvFile.test.ts` or `tests/unit/runner.test.ts`
- Test: `tests/integration/workControls.test.ts`

- [ ] **Step 1: Write the failing tests**

Expect `parseRunnerConfig({})` / omitted `RUNNER_MODE` to be `managed` and to require `RUNNER_AGENT_ID`. Expect `RUNNER_MODE=legacy` to throw a message that names managed mode.

Expect `claimIssue` on a newly created project to 409.

- [ ] **Step 2: Run and confirm fail**

- [ ] **Step 3: Change defaults and refusals**

Default `RUNNER_MODE` to `managed`. If the parsed mode is `legacy`, throw:

```
RUNNER_MODE=legacy is no longer supported; set RUNNER_MODE=managed and RUNNER_AGENT_ID
```

- [ ] **Step 4: Re-run the tests**

Expected: PASS.

---

### Task 8: Owner UI

**Files:**
- Modify: `src/web/components/WorkControls.tsx`
- Modify: `src/web/pages/ProjectsPage.tsx`
- Modify: `src/web/pages/IssueDetailPage.tsx`

- [ ] **Step 1: Remove Start work and legacy chrome**

When a queued order exists, show that an agent will take the issue. Do not render the Start work button.

On Projects, remove **Switch to managed** and legacy copy. Keep Pause / Resume.

On issue detail, drop legacy-only helper text. Keep repository chips read-only.

- [ ] **Step 2: Typecheck**

Run: `npm run typecheck`

Expected: PASS.

---

### Task 9: Repair existing tests and living docs

**Files:**
- Modify: integration tests that `createIssue` then `approve`
- Modify: tests that `seedProject('legacy')` or expect default `legacy`
- Modify: `README.md`, `docs/architecture.md`, `docs/mcp.md`, `docs/runner.md`, `docs/getting-started.md`, `AGENTS.md` if it still says projects default to legacy

- [ ] **Step 1: Update fixtures**

Tests that need a custom snapshot insert the issue row directly, then call approve. Tests that only need queued work use `createIssue` and read the live order.

- [ ] **Step 2: Update docs**

README: managed is the default; agents take backlog work; Start work is gone; `RUNNER_MODE` defaults to `managed`.

Architecture: acquisition admits backlog; auto-queue; auto-accept evidence rule.

MCP: legacy claim/complete/heartbeat refuse.

Runner: managed supervisor is the default.

- [ ] **Step 3: Verify**

```bash
npm run typecheck
TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npm test
```

Expected: typecheck passes; tests pass.

## Self-review

- Spec eligibility, backlog acquire, auto-accept, scope-edit rebuild, pause/resume, migration, runner default, MCP refuse, UI, and docs each have a task.
- Create-then-approve tests are called out so auto-queue does not silently 409 the suite.
- Review issues are excluded by not calling the helper from `reviews.ts`.
