# Simplify Managed Start Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an owner start managed work from the issue text and project repositories, without filling a per-issue factory form.

**Architecture:** Approval and revision keep the existing immutable snapshot, leases, and delivery gates. When the client omits `snapshot`, the server derives one from the issue title, description, acceptance criteria, and repositories that belong to the project. The issue page shows one **Start work** action. Factory, refine, independent-review, model-policy, and cycle-limit machinery stays in the backend and is hidden from the default owner path.

**Tech Stack:** TypeScript, Hono, Zod (`src/shared/contracts.ts`), React 19, Vitest, Postgres integration tests.

## Global Constraints

- Node ≥ 22, strict TypeScript, ESM. Server imports use `.js` extensions.
- Schemas live only in `src/shared/contracts.ts`. No Node/DOM APIs there.
- Routes stay thin adapters over services. Failures use `ApiError`.
- Explicit `snapshot` on approve/revise remains valid so existing tests and API clients keep working.
- Do not delete factory, refine, review, lease, CSRF, or webhook code in this slice.
- Do not auto-approve on issue create. One human **Start work** click remains the gate.
- Durable artifacts in English. Chat may be Turkish.
- Do not commit unless the user asks.
- Integration tests require `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test`.
- Living docs that describe owner approval, start mode, or factory chrome must change in this same branch.

## Locked defaults

| Decision | Value |
|---|---|
| Human gate | One **Start work** click. Approval already moves the issue to `todo` + `agent`. |
| Snapshot source | Issue title → `objective`. Issue description → `description`. Acceptance-criteria lines → `criteria`. Empty criteria → `c1: <title> is complete`. |
| Repositories | Issue-linked repos that are also on the project. If that set is empty, the project's default repos. Never list or allow repos outside the project on the derived path. |
| Kind | `implement` when the derived repo list is non-empty, otherwise `research`. Never default the owner UI to `refine`. |
| Artifacts | One `pr` role per derived repo (`pr` for a single repo, `pr-<id>` for several). No repos → one `report` role named `report`. Cap at 16 roles. |
| Review flags | `requiresHumanReview: true`. `requiresIndependentReview: false`. |
| Model / cost | Omit `modelPolicy` and `cycleLimits`. Settings keep agent profiles. |
| Start mode UI | Hide on Quick Create and issue detail. Create still omits `startMode`, so the stored default is unchanged. |
| Factory chrome | Collapse Projects-page skill packs, execution profiles, and factory workspace behind **Advanced factory settings**. |
| Missing factory profile | Stop putting unapproved autonomous issues on `/work` as `missing_factory_profile`. Owner Start is the gate. |
| Refine panel | Render only when a proposal exists or the current order is `refine`. |
| Issue repos | On managed/paused issues, show linked repos read-only. Remaining pickers list only project repos. |
| Revise | Feedback only. Server rebuilds the replacement snapshot from the current issue. |

## Out of scope

- Deleting legacy MCP tools, Insights, Work/Inbox overlap, or factory tables.
- Simplifying Settings → Managed agents registration.
- Auto-start when an issue is created.
- Changing runner workspace layout.

## File map

| File | Responsibility |
|---|---|
| `src/server/lib/defaultWorkSnapshot.ts` | Pure derivation of kind + snapshot from issue text and repo ids. |
| `tests/unit/defaultWorkSnapshot.test.ts` | Unit coverage for criteria, kind, artifacts, repo cap. |
| `src/shared/contracts.ts` | Make approve/revise `snapshot` optional. |
| `src/server/services/workOrders.ts` | Load project/issue repos and derive when snapshot is omitted. |
| `src/server/routes/work.ts` | Pass omitted snapshot through. |
| `tests/integration/workControls.test.ts` | HTTP approve/revise without snapshot. |
| `src/server/services/workOverview.ts` | Drop `missing_factory_profile` attention for unapproved autonomous issues. |
| `tests/unit/workOverview.test.ts` | Unapproved autonomous issue is not attention. |
| `src/web/components/WorkControls.tsx` | Start button; feedback-only revise; drop factory form. |
| `src/web/components/QuickCreate.tsx` | Remove start-mode select. |
| `src/web/pages/IssueDetailPage.tsx` | Hide start mode; managed repo editor; filter pickers to project repos. |
| `src/web/components/ProposalReview.tsx` | Hide empty refine panel. |
| `src/web/pages/ProjectsPage.tsx` | Collapse factory chrome. |
| `README.md`, `docs/architecture.md` | Owner start path and hidden factory chrome. |

---

### Task 1: Default snapshot helper

**Files:**
- Create: `src/server/lib/defaultWorkSnapshot.ts`
- Test: `tests/unit/defaultWorkSnapshot.test.ts`

**Interfaces:**
- Produces: `buildDefaultWorkSnapshot(input: DefaultWorkSnapshotInput): { kind: 'implement' \| 'research'; snapshot: WorkOrderSnapshot }`
- `DefaultWorkSnapshotInput`: `{ title: string; descriptionMd: string; acceptanceCriteriaMd: string | null; repositoryIds: number[] }`

- [ ] **Step 1: Write the failing unit tests**

```ts
import { describe, expect, it } from 'vitest';
import { buildDefaultWorkSnapshot } from '../../src/server/lib/defaultWorkSnapshot.js';

describe('buildDefaultWorkSnapshot', () => {
  it('uses the issue title and a completion criterion when acceptance is empty', () => {
    const result = buildDefaultWorkSnapshot({
      title: 'Add markdown editor',
      descriptionMd: 'Need a real editor.',
      acceptanceCriteriaMd: null,
      repositoryIds: [],
    });
    expect(result.kind).toBe('research');
    expect(result.snapshot.objective).toBe('Add markdown editor');
    expect(result.snapshot.description).toBe('Need a real editor.');
    expect(result.snapshot.criteria).toEqual([
      { id: 'c1', text: 'Add markdown editor is complete' },
    ]);
    expect(result.snapshot.requiredArtifactRoles).toEqual([{ role: 'report', kind: 'report' }]);
    expect(result.snapshot.requiresHumanReview).toBe(true);
    expect(result.snapshot.requiresIndependentReview).toBe(false);
    expect(result.snapshot.modelPolicy).toBeUndefined();
    expect(result.snapshot.cycleLimits).toBeUndefined();
  });

  it('parses acceptance lines and builds implement artifacts from repositories', () => {
    const result = buildDefaultWorkSnapshot({
      title: 'Ship editor',
      descriptionMd: '',
      acceptanceCriteriaMd: 'Editor saves markdown\nc2: Preview matches source',
      repositoryIds: [1, 4],
    });
    expect(result.kind).toBe('implement');
    expect(result.snapshot.allowedRepositoryIds).toEqual([1, 4]);
    expect(result.snapshot.criteria).toEqual([
      { id: 'c1', text: 'Editor saves markdown' },
      { id: 'c2', text: 'Preview matches source' },
    ]);
    expect(result.snapshot.requiredArtifactRoles).toEqual([
      { role: 'pr-1', kind: 'pr', repositoryId: 1 },
      { role: 'pr-4', kind: 'pr', repositoryId: 4 },
    ]);
  });
});
```

- [ ] **Step 2: Run the unit test and confirm it fails**

Run: `npx vitest run tests/unit/defaultWorkSnapshot.test.ts`

Expected: FAIL, cannot find module `defaultWorkSnapshot`.

- [ ] **Step 3: Implement the helper**

```ts
import {
  MAX_WORK_ORDER_ARTIFACT_ROLES,
  MAX_WORK_ORDER_CRITERIA,
  type WorkOrderSnapshot,
} from '../../shared/contracts.js';

export interface DefaultWorkSnapshotInput {
  title: string;
  descriptionMd: string;
  acceptanceCriteriaMd: string | null;
  repositoryIds: number[];
}

function uniqueIds(ids: number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of ids) {
    if (!Number.isInteger(id) || id < 1 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function criteriaFromIssue(title: string, acceptanceCriteriaMd: string | null) {
  const lines = (acceptanceCriteriaMd ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines.length === 0) {
    return [{ id: 'c1', text: `${title} is complete` }];
  }
  const used = new Set<string>();
  return lines.slice(0, MAX_WORK_ORDER_CRITERIA).map((line, index) => {
    const match = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line);
    let id = match?.[1] ?? `c${index + 1}`;
    const text = match?.[2] ?? line;
    if (used.has(id)) id = `c${index + 1}`;
    used.add(id);
    return { id, text };
  });
}

export function buildDefaultWorkSnapshot(input: DefaultWorkSnapshotInput): {
  kind: 'implement' | 'research';
  snapshot: WorkOrderSnapshot;
} {
  const repositoryIds = uniqueIds(input.repositoryIds).slice(0, MAX_WORK_ORDER_ARTIFACT_ROLES);
  const kind = repositoryIds.length > 0 ? 'implement' : 'research';
  const requiredArtifactRoles =
    kind === 'implement'
      ? repositoryIds.map((repositoryId) => ({
          role: repositoryIds.length === 1 ? 'pr' : `pr-${repositoryId}`,
          kind: 'pr' as const,
          repositoryId,
        }))
      : [{ role: 'report', kind: 'report' as const }];
  return {
    kind,
    snapshot: {
      objective: input.title.trim(),
      description: input.descriptionMd,
      criteria: criteriaFromIssue(input.title.trim(), input.acceptanceCriteriaMd),
      allowedRepositoryIds: repositoryIds,
      requiredCapabilities: [],
      requiredArtifactRoles,
      requiresHumanReview: true,
      requiresIndependentReview: false,
      maxAttempts: 3,
      initialBaseCommits: [],
    },
  };
}
```

- [ ] **Step 4: Re-run the unit test and confirm it passes**

Run: `npx vitest run tests/unit/defaultWorkSnapshot.test.ts`

Expected: PASS

---

### Task 2: Approve and revise without a client snapshot

**Files:**
- Modify: `src/shared/contracts.ts` (`approveWorkOrderRequestSchema`, `reviseDeliveryRequestSchema`)
- Modify: `src/server/services/workOrders.ts` (`approve`, `revise`, `ReviseWorkOrderInput`)
- Modify: `src/server/routes/work.ts` (approve and revise handlers)
- Test: `tests/integration/workControls.test.ts`

**Interfaces:**
- Consumes: `buildDefaultWorkSnapshot`
- Produces: `approve(..., snapshot: WorkOrderSnapshot | undefined, ...)` and revise input with optional `snapshot`
- Repo resolution: issue repos ∩ project repos; if empty, project default repos

- [ ] **Step 1: Write the failing HTTP tests**

Add to `tests/integration/workControls.test.ts`:

```ts
it('approves from the issue when snapshot is omitted', async () => {
  const project = await seedProject('managed', 'review');
  const repo = await seedRepo();
  await testDb.insert(schema.projectRepositories).values({
    projectId: project.id,
    repositoryId: repo.id,
  });
  const issue = await createIssuesService(testDb).createIssue({
    projectId: project.id,
    title: 'Add markdown editor',
    descriptionMd: 'Need a real editor.',
    acceptanceCriteriaMd: 'Editor saves markdown',
  });
  const ok = await req('POST', `/api/v1/work/issues/${issue.id}/approve`, {
    requestId: randomUUID(),
    expectedScopeVersion: issue.scopeVersion,
  });
  expect(ok.status).toBe(201);
  expect(ok.body.kind).toBe('implement');
  expect(ok.body.snapshot.objective).toBe('Add markdown editor');
  expect(ok.body.snapshot.allowedRepositoryIds).toEqual([repo.id]);
  expect(ok.body.snapshot.requiredArtifactRoles).toEqual([
    { role: 'pr', kind: 'pr', repositoryId: repo.id },
  ]);
  expect(ok.body.snapshot.criteria).toEqual([{ id: 'c1', text: 'Editor saves markdown' }]);
});
```

Import `projectRepositories` from the schema if the test file does not already.

- [ ] **Step 2: Run the HTTP test and confirm it fails**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/workControls.test.ts`

Expected: FAIL with 400 because `snapshot` is required.

- [ ] **Step 3: Make snapshot optional and derive it in the service**

In `approveWorkOrderRequestSchema` and `reviseDeliveryRequestSchema`, change `snapshot: workOrderSnapshotSchema` to `snapshot: workOrderSnapshotSchema.optional()`.

In `approve`, if `snapshot` is `undefined`, after locking the issue load:

```ts
const issueRepoRows = await tx
  .select({ repositoryId: issueRepositories.repositoryId })
  .from(issueRepositories)
  .where(eq(issueRepositories.issueId, issueId));
const projectRepoRows = await tx
  .select({ repositoryId: projectRepositories.repositoryId })
  .from(projectRepositories)
  .where(eq(projectRepositories.projectId, project.id));
const projectRepoIds = new Set(projectRepoRows.map((row) => row.repositoryId));
const linked = issueRepoRows
  .map((row) => row.repositoryId)
  .filter((id) => projectRepoIds.has(id));
const repositoryIds = linked.length > 0 ? linked : [...projectRepoIds];
const derived = buildDefaultWorkSnapshot({
  title: issue.title,
  descriptionMd: issue.descriptionMd,
  acceptanceCriteriaMd: issue.acceptanceCriteriaMd,
  repositoryIds,
});
```

Use `derived.snapshot` and `kind ?? derived.kind`. Keep the explicit-snapshot path unchanged.

Do the same in `revise` when `input.snapshot` is omitted. Rebuild from the current issue after the owner may have edited title/description.

Keep `approve(..., snapshot: WorkOrderSnapshot, ...)` callers working by making the parameter `WorkOrderSnapshot | undefined`.

- [ ] **Step 4: Re-run workControls and workOrders tests**

Run: `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/workControls.test.ts tests/integration/workOrders.test.ts`

Expected: PASS. Existing explicit-snapshot tests still pass.

---

### Task 3: Stop treating a missing factory profile as owner attention

**Files:**
- Modify: `src/server/services/workOverview.ts`
- Modify: `tests/unit/workOverview.test.ts`

- [ ] **Step 1: Change the unit test first**

Replace `surfaces autonomous unapproved issues that lack a factory profile` with:

```ts
it('does not treat an unapproved autonomous issue as missing a factory profile', () => {
  expect(
    classifyWorkOverviewItem(
      facts({
        order: null,
        issue: { ...facts().issue, status: 'backlog', startMode: 'autonomous' },
        hasFactoryProfile: false,
      }),
    ),
  ).toBeNull();
});
```

- [ ] **Step 2: Run the unit test and confirm it fails**

Run: `npx vitest run tests/unit/workOverview.test.ts`

Expected: FAIL, result is `needsAttention` / `missing_factory_profile`.

- [ ] **Step 3: Remove the missing-factory-profile branch**

Delete the `missing_factory_profile` classification block in `classifyWorkOverviewItem`. Leave the attention-kind union in place if other files still mention the string; stop emitting it.

- [ ] **Step 4: Re-run overview tests**

Run: `npx vitest run tests/unit/workOverview.test.ts`

Expected: PASS. Also run `TEST_DATABASE_URL=... npx vitest run tests/integration/workOverview.test.ts` if that file asserts the old attention kind.

---

### Task 4: Owner UI — Start work, simple revise, quieter issue page

**Files:**
- Modify: `src/web/components/WorkControls.tsx`
- Modify: `src/web/components/QuickCreate.tsx`
- Modify: `src/web/pages/IssueDetailPage.tsx`
- Modify: `src/web/components/ProposalReview.tsx`
- Modify: `src/web/pages/ProjectsPage.tsx`

- [ ] **Step 1: Replace the approve form with Start work**

In `WorkControls`, stop fetching `/api/v1/repositories` for approval. When `approve` is available, render:

```tsx
<div className="work-actions">
  <button type="button" className="primary-button" disabled={busy} onClick={startWork}>
    {busy ? 'Starting…' : 'Start work'}
  </button>
  <p className="field-hint">
    Starts an agent on this issue. Scope comes from the title, description, and
    acceptance criteria. Repositories come from the project.
  </p>
</div>
```

`startWork` posts `{ requestId, expectedScopeVersion }` with no `snapshot` and no `kind`.

- [ ] **Step 2: Make revise feedback-only**

`openRevise` only opens the feedback box. Submit posts `{ requestId, expectedScopeVersion, expectedDeliveryId, feedbackMd }` with no snapshot.

- [ ] **Step 3: Hide start mode and empty refine chrome**

Remove the Quick Create start-mode field and the related fetch/wait. Remove the issue-detail Start mode property. In `IssueDetailPage`, render `ProposalReview` only after checking... simpler: make `ProposalReview` return `null` when `proposals.length === 0` and there is no load error.

- [ ] **Step 4: Project-scope repository pickers**

Load `GET /api/v1/projects`, find the issue's project, keep only repositories whose ids are in `defaultRepositoryIds` (plus repos already linked on the issue, so leftover links stay visible). On managed/paused issues, hide **Edit repositories**. Keep the editor on legacy issues, still filtered to project repos.

- [ ] **Step 5: Collapse factory chrome on Projects**

Wrap `RegisteredProfilesPanel`, `SkillPacksPanel`, and `FactoryWorkspacePanel` in:

```tsx
<details className="detail-section">
  <summary>Advanced factory settings</summary>
  ...
</details>
```

Project create/edit, default repositories, mode switch, and guidance stay visible.

---

### Task 5: Docs and verification

**Files:**
- Modify: `README.md` (Opt-in managed execution, Factory workspace)
- Modify: `docs/architecture.md` (Start mode, owner approval)

- [ ] **Step 1: Update living docs**

README managed execution: owner starts work from the issue page; the server fills criteria, repositories, and deliverables from the issue and project. Factory settings stay available under Advanced factory settings. Quick Create no longer asks for start mode.

Architecture Start mode: the field is still stored and snapshotted; the owner UI does not ask for it. Approval may omit `snapshot`.

- [ ] **Step 2: Typecheck and full tests**

Run:

```bash
npm run typecheck
TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npm test
```

Expected: both succeed.

- [ ] **Step 3: Exercise the changed path locally**

Start API + Vite from this worktree if a local database is available. Otherwise drive the HTTP approve-without-snapshot path against the test app and record status + derived snapshot. UI verification against production is out of scope until this branch is deployed.

## Self-review

- User items covered: no per-issue factory form, no unrelated repos, no per-issue repo picking for start, no order kind, no per-issue model/cost fields, server fills scope.
- Extra review items in this slice: start-mode lie, empty refine panel, factory chrome, missing-factory-profile attention, issue repo editor on managed projects.
- Deferred: Settings registration, Insights, dual protocols, Work/Inbox merge.
- Explicit snapshot remains for tests and advanced clients.
