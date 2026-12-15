import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq, asc, sql } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  apiTokens,
  comments,
  issues,
  prMergeRuleReceipts,
  projects as projectsTable,
} from '../../src/server/db/schema.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createPullRequestsService } from '../../src/server/services/pullRequests.js';
import { createAutomationsService } from '../../src/server/services/automations.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createRepositoriesService } from '../../src/server/services/repositories.js';
import { hashToken } from '../../src/server/auth/tokens.js';

const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const RAW_TOKEN = 'tb_automations-test-token';
const WEBHOOK_SECRET = 'test-webhook-secret';
const GITHUB_REPO_ID = 424242;

type App = ReturnType<typeof createApp>;
let app: App;

function setCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const combined = res.headers.get('set-cookie');
  return combined ? [combined] : [];
}

function cookieMap(res: Response): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of setCookies(res)) {
    const [pair] = line.split(';');
    const eqIdx = pair.indexOf('=');
    if (eqIdx > 0) map.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim());
  }
  return map;
}

function cookieHeader(map: Map<string, string>): string {
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

interface Session {
  cookie: string;
  csrfToken: string;
}

async function setupSession(): Promise<Session> {
  const res = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  expect(res.status).toBe(201);
  const cookies = cookieMap(res);
  return { cookie: cookieHeader(cookies), csrfToken: cookies.get('tb_csrf')! };
}

function authHeaders(session: Session): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie: session.cookie,
    'x-csrf-token': session.csrfToken,
  };
}

async function createProjectOk(session: Session, body: Record<string, unknown> = {}) {
  const res = await app.request('/api/v1/projects', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify({ name: 'Infra', slug: 'infra', keyPrefix: 'IS', ...body }),
  });
  expect(res.status).toBe(201);
  return res.json();
}

async function createAutomationOk(session: Session, body: Record<string, unknown>) {
  const res = await app.request('/api/v1/automations', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return res.json();
}

async function postIssue(session: Session, body: unknown): Promise<Response> {
  return app.request('/api/v1/issues', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

async function createIssueOk(session: Session, body: Record<string, unknown>) {
  const res = await postIssue(session, body);
  expect(res.status).toBe(201);
  return res.json();
}

async function patchIssue(session: Session, id: number, body: unknown): Promise<Response> {
  return app.request(`/api/v1/issues/${id}`, {
    method: 'PATCH',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

async function getIssue(session: Session, key: string) {
  const res = await app.request(`/api/v1/issues/key/${key}`, {
    headers: { cookie: session.cookie },
  });
  expect(res.status).toBe(200);
  return res.json();
}

async function activityRows(issueId: number) {
  return testDb
    .select()
    .from(activities)
    .where(eq(activities.issueId, issueId))
    .orderBy(asc(activities.id));
}

async function appliedRows(issueId: number) {
  return (await activityRows(issueId)).filter((a) => a.kind === 'automation_applied');
}

async function commentRows(issueId: number) {
  return testDb
    .select()
    .from(comments)
    .where(eq(comments.issueId, issueId))
    .orderBy(asc(comments.id));
}

// --- Minimal MCP JSON-RPC helpers (mirrors tests/integration/mcp.test.ts) ---

interface JsonRpcResponse {
  result?: Record<string, any>;
  error?: { message: string };
}

let nextId = 1;

async function mcpCall(
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; structured: Record<string, any>; text: string }> {
  const id = nextId++;
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${RAW_TOKEN}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  let body: JsonRpcResponse;
  if ((res.headers.get('content-type') ?? '').includes('application/json')) {
    body = JSON.parse(text) as JsonRpcResponse;
  } else {
    const messages = text
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .filter((line) => line && line !== '[DONE]')
      .map((line) => JSON.parse(line) as { id?: number; result?: Record<string, any> });
    const match = messages.find((m) => m.id === id) ?? messages[messages.length - 1];
    body = { result: match?.result };
  }
  const result = body.result ?? {};
  const content = (result.content ?? []) as Array<{ text?: string }>;
  return {
    isError: result.isError === true,
    structured: (result.structuredContent ?? {}) as Record<string, any>,
    text: content[0]?.text ?? '',
  };
}

function sign(raw: string, secret: string = WEBHOOK_SECRET): string {
  return (
    'sha256=' + createHmac('sha256', secret).update(Buffer.from(raw, 'utf8')).digest('hex')
  );
}

const PR_MERGED_RAW = readFileSync(
  new URL('../fixtures/github/pr-merged.json', import.meta.url),
  'utf8',
);

describe.skipIf(!process.env.TEST_DATABASE_URL)('automations (TB-4)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('REST rule: status changed to review adds a label (union) and a system comment, recorded as automation_applied', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const rule = await createAutomationOk(session, {
      name: 'Flag review work',
      trigger: { type: 'status_changed', status: 'review' },
      actions: [
        { type: 'add_label', label: 'needs-review' },
        { type: 'post_comment', bodyMd: 'Automation: this issue is in review.' },
      ],
    });
    expect(rule.enabled).toBe(true);

    const listed = await app.request('/api/v1/automations', {
      headers: { cookie: session.cookie },
    });
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as Array<{ id: number }>).map((r) => r.id)).toEqual([rule.id]);

    const issue = await createIssueOk(session, {
      projectId: project.id,
      title: 'Review me',
      labels: ['keep-me'],
    });
    const patched = await patchIssue(session, issue.id, { status: 'review' });
    expect(patched.status).toBe(200);

    const detail = await getIssue(session, 'IS-1');
    expect(detail.labels).toEqual(['keep-me', 'needs-review']);

    const applied = await appliedRows(issue.id);
    expect(applied).toHaveLength(1);
    expect(applied[0].payload).toMatchObject({ automationId: rule.id, ruleId: rule.id, trigger: 'status_changed' });
    expect(detail.timeline.some(
      (t: { kind: string; activity?: { kind: string } }) =>
        t.kind === 'activity' && t.activity?.kind === 'automation_applied',
    )).toBe(true);

    const rows = await commentRows(issue.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].authorKind).toBe('system');
    expect(rows[0].bodyMd).toBe('Automation: this issue is in review.');
  });

  it('conditions are honored: disabled rule, wrong project, and missing priority/label do not fire', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const other = await createProjectOk(session, {
      name: 'Product',
      slug: 'product',
      keyPrefix: 'PR',
    });
    const automations = createAutomationsService(testDb);
    await automations.createAutomation({
      name: 'Disabled rule',
      enabled: false,
      trigger: { type: 'status_changed', status: 'review' },
      actions: [{ type: 'add_label', label: 'from-disabled' }],
    });
    await automations.createAutomation({
      name: 'Other project rule',
      trigger: { type: 'status_changed', status: 'review' },
      conditions: { projectId: other.id },
      actions: [{ type: 'add_label', label: 'from-other-project' }],
    });
    await automations.createAutomation({
      name: 'Urgent only rule',
      trigger: { type: 'status_changed', status: 'review' },
      conditions: { priority: 'urgent', labelIncludes: 'backend' },
      actions: [{ type: 'add_label', label: 'from-urgent-backend' }],
    });

    const issuesService = createIssuesService(testDb);
    const issue = await issuesService.createIssue({ projectId: project.id, title: 'Guarded' });
    await issuesService.updateIssue(issue.id, { status: 'review' });

    let detail = await issuesService.getIssueByKey('IS-1');
    expect(detail.labels).toEqual([]);
    expect(await appliedRows(issue.id)).toHaveLength(0);

    // Once both conditions hold, the urgent/backend rule fires (the
    // disabled and wrong-project rules still do not).
    await issuesService.updateIssue(issue.id, { status: 'todo', priority: 'urgent', labels: ['backend'] });
    await issuesService.updateIssue(issue.id, { status: 'review' });
    detail = await issuesService.getIssueByKey('IS-1');
    expect(detail.labels).toEqual(['backend', 'from-urgent-backend']);
    const applied = await appliedRows(issue.id);
    expect(applied).toHaveLength(1);
  });

  it('issue_created trigger with priority condition adds needs-attention only to urgent issues', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    await createAutomationOk(session, {
      name: 'Flag urgent issues',
      trigger: { type: 'issue_created' },
      conditions: { priority: 'urgent' },
      actions: [{ type: 'add_label', label: 'needs-attention' }],
    });

    const urgent = await createIssueOk(session, {
      projectId: project.id,
      title: 'Urgent one',
      priority: 'urgent',
    });
    expect(urgent.labels).toEqual(['needs-attention']);

    const calm = await createIssueOk(session, { projectId: project.id, title: 'Calm one' });
    expect(calm.labels).toEqual([]);
    expect(await appliedRows(urgent.id)).toHaveLength(1);
    expect(await appliedRows(calm.id)).toHaveLength(0);
  });

  it('multiple matching rules run in creation order with deterministic last-wins', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const first = await createAutomationOk(session, {
      name: 'First priority',
      trigger: { type: 'status_changed', status: 'todo' },
      actions: [{ type: 'set_priority', priority: 'high' }],
    });
    const second = await createAutomationOk(session, {
      name: 'Second priority',
      trigger: { type: 'status_changed', status: 'todo' },
      actions: [{ type: 'set_priority', priority: 'low' }],
    });

    const issue = await createIssueOk(session, { projectId: project.id, title: 'Order me' });
    await patchIssue(session, issue.id, { status: 'todo' });

    const detail = await getIssue(session, 'IS-1');
    expect(detail.priority).toBe('low');
    const applied = await appliedRows(issue.id);
    expect(applied.map((a) => (a.payload as { automationId: number }).automationId)).toEqual([
      first.id,
      second.id,
    ]);
  });

  it('loop guard: ping-pong status rules terminate without re-applying a rule', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    await createAutomationOk(session, {
      name: 'Review → done',
      trigger: { type: 'status_changed', status: 'review' },
      actions: [{ type: 'set_status', status: 'done' }],
    });
    await createAutomationOk(session, {
      name: 'Done → review',
      trigger: { type: 'status_changed', status: 'done' },
      actions: [{ type: 'set_status', status: 'review' }],
    });

    const issue = await createIssueOk(session, { projectId: project.id, title: 'Loop me' });
    const patched = await patchIssue(session, issue.id, { status: 'review' });
    expect(patched.status).toBe(200);

    const detail = await getIssue(session, 'IS-1');
    // Review→done fires, done→review fires, then the first rule is
    // originating-guarded and must not fire again.
    expect(detail.status).toBe('review');
    const applied = await appliedRows(issue.id);
    expect(applied).toHaveLength(2);
  });

  it('per-event action cap bounds a wide rule set', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const automations = createAutomationsService(testDb);
    for (let i = 0; i < 25; i += 1) {
      await automations.createAutomation({
        name: `Comment ${String(i)}`,
        trigger: { type: 'agent_comment' },
        actions: [{ type: 'post_comment', bodyMd: `auto-${String(i)}` }],
      });
    }
    const issuesService = createIssuesService(testDb);
    const issue = await issuesService.createIssue({ projectId: project.id, title: 'Cap me' });
    await issuesService.addComment(issue.id, { authorKind: 'agent', bodyMd: 'go' });

    const rows = (await commentRows(issue.id)).filter((c) => c.authorKind === 'system');
    expect(rows).toHaveLength(20);
  });

  it('agent_claimed and agent_comment triggers fire from service actions; user comments do not', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const automations = createAutomationsService(testDb);
    await automations.createAutomation({
      name: 'Flag claimed',
      trigger: { type: 'agent_claimed' },
      actions: [{ type: 'add_label', label: 'claimed-by-agent' }],
    });
    await automations.createAutomation({
      name: 'Agent done → review',
      trigger: { type: 'agent_comment' },
      actions: [
        { type: 'set_status', status: 'review' },
        { type: 'set_assignee_kind', assigneeKind: 'user' },
      ],
    });

    const issuesService = createIssuesService(testDb);
    await issuesService.createIssue({ projectId: project.id, title: 'Agent flow' });

    // A user comment must not fire the agent_comment rule.
    const [issueRow] = await testDb.select().from(issues).where(eq(issues.key, 'IS-1'));
    await issuesService.addComment(issueRow.id, { authorKind: 'user', bodyMd: 'human note' });
    let detail = await issuesService.getIssueByKey('IS-1');
    expect(detail.status).toBe('backlog');

    const claimed = await issuesService.claimIssue('IS-1');
    expect(claimed.labels).toContain('claimed-by-agent');

    await issuesService.addComment(issueRow.id, { authorKind: 'agent', bodyMd: 'work complete' });
    detail = await issuesService.getIssueByKey('IS-1');
    expect(detail.status).toBe('review');
    expect(detail.assigneeKind).toBe('user');
    expect((await appliedRows(issueRow.id)).length).toBeGreaterThanOrEqual(2);
  });

  it('REST CRUD validation: empty actions 400, unknown project condition 422, unknown id 404, delete removes', async () => {
    const session = await setupSession();
    await createProjectOk(session);

    const emptyActions = await app.request('/api/v1/automations', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({
        name: 'No actions',
        trigger: { type: 'issue_created' },
        actions: [],
      }),
    });
    expect(emptyActions.status).toBe(400);

    const badProject = await app.request('/api/v1/automations', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({
        name: 'Bad project',
        trigger: { type: 'issue_created' },
        conditions: { projectId: 999999 },
        actions: [{ type: 'add_label', label: 'x' }],
      }),
    });
    expect(badProject.status).toBe(422);

    const rule = await createAutomationOk(session, {
      name: 'Temp rule',
      trigger: { type: 'issue_created' },
      actions: [{ type: 'add_label', label: 'temp' }],
    });

    const patchUnknown = await app.request(`/api/v1/automations/${'999999'}`, {
      method: 'PATCH',
      headers: authHeaders(session),
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchUnknown.status).toBe(404);

    const toggled = await app.request(`/api/v1/automations/${String(rule.id)}`, {
      method: 'PATCH',
      headers: authHeaders(session),
      body: JSON.stringify({ enabled: false }),
    });
    expect(toggled.status).toBe(200);
    expect(((await toggled.json()) as { enabled: boolean }).enabled).toBe(false);

    const deleted = await app.request(`/api/v1/automations/${String(rule.id)}`, {
      method: 'DELETE',
      headers: authHeaders(session),
    });
    expect(deleted.status).toBe(204);

    const deleteAgain = await app.request(`/api/v1/automations/${String(rule.id)}`, {
      method: 'DELETE',
      headers: authHeaders(session),
    });
    expect(deleteAgain.status).toBe(404);

    const listed = await app.request('/api/v1/automations', {
      headers: { cookie: session.cookie },
    });
    expect(await listed.json()).toEqual([]);
  });

  it('MCP: create/list/update/delete automations take effect; claim/complete trigger rules', async () => {
    await testDb.insert(apiTokens).values({
      name: 'automations mcp test token',
      tokenHash: hashToken(RAW_TOKEN),
    });
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    const issuesService = createIssuesService(testDb);
    const issue = await issuesService.createIssue({ projectId: project.id, title: 'MCP flow' });
    expect(issue.key).toBe('IS-1');

    const created = await mcpCall('create_automation', {
      name: 'Claimed flag',
      trigger: { type: 'agent_claimed' },
      conditions: { project_id: project.id },
      actions: [{ type: 'add_label', label: 'mcp-claimed' }],
    });
    expect(created.isError).toBe(false);
    expect(created.structured).toMatchObject({ name: 'Claimed flag', enabled: true });
    const claimedRuleId = created.structured.id as number;

    const doneRule = await mcpCall('create_automation', {
      name: 'Complete → review',
      trigger: { type: 'agent_comment' },
      actions: [{ type: 'set_status', status: 'review' }],
    });
    expect(doneRule.isError).toBe(false);

    const listed = await mcpCall('list_automations', {});
    expect(listed.isError).toBe(false);
    expect((listed.structured.automations as Array<{ id: number }>).map((a) => a.id)).toEqual([
      claimedRuleId,
      doneRule.structured.id,
    ]);

    // MCP claim fires the agent_claimed rule end-to-end.
    const claimed = await mcpCall('claim_issue', { issue_key: 'IS-1' });
    expect(claimed.isError).toBe(false);
    expect(claimed.structured.labels as string[]).toContain('mcp-claimed');

    // MCP complete posts an agent comment, which fires agent_comment.
    const completed = await mcpCall('complete_issue', {
      issue_key: 'IS-1',
      summary: 'All done via MCP',
    });
    expect(completed.isError).toBe(false);
    expect(completed.structured.status).toBe('review');
    expect(await appliedRows(issue.id)).toHaveLength(2);

    // Disabling via MCP update stops the rule; deleting removes it.
    const disabled = await mcpCall('update_automation', {
      id: doneRule.structured.id as number,
      enabled: false,
    });
    expect(disabled.isError).toBe(false);
    expect(disabled.structured.enabled).toBe(false);

    const flippedBack = await issuesService.updateIssue(issue.id, { status: 'in_progress' });
    expect(flippedBack.status).toBe('in_progress');
    await issuesService.addComment(issue.id, { authorKind: 'agent', bodyMd: 'again' });
    expect((await issuesService.getIssueByKey('IS-1')).status).toBe('in_progress');

    const removed = await mcpCall('delete_automation', { id: claimedRuleId });
    expect(removed.isError).toBe(false);
    expect(removed.structured).toMatchObject({ id: claimedRuleId, deleted: true });

    const afterDelete = await mcpCall('list_automations', {});
    expect(
      (afterDelete.structured.automations as Array<{ id: number }>).map((a) => a.id),
    ).toEqual([doneRule.structured.id]);

    const unknown = await mcpCall('update_automation', { id: 999999, enabled: false });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('not found');
  });

  it('PR merge precedence: onPrMerged applies first, then pr_merged automation wins; redelivery does not refire', async () => {
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    await createRepositoriesService(testDb).createRepository({
      name: 'api',
      slug: 'api',
      githubRepoId: GITHUB_REPO_ID,
      githubFullName: 'acme/api',
    });
    const issuesService = createIssuesService(testDb);
    const issue = await issuesService.createIssue({ projectId: project.id, title: 'Merge me' });
    expect(issue.key).toBe('IS-1');
    await issuesService.updateIssue(issue.id, { status: 'in_progress' });

    const automations = createAutomationsService(testDb);
    const rule = await automations.createAutomation({
      name: 'Merged → done',
      trigger: { type: 'pr_merged' },
      actions: [
        { type: 'set_status', status: 'done' },
        { type: 'post_comment', bodyMd: 'Automation: PR merged, closing out.' },
      ],
    });

    const webhookApp = createApp({ db: testDb, githubWebhookSecret: WEBHOOK_SECRET });
    const raw = PR_MERGED_RAW.replaceAll('IS-15', 'IS-1');
    const deliver = () =>
      webhookApp.request('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-hub-signature-256': sign(raw),
        },
        body: raw,
      });

    const first = await deliver();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });

    let detail = await issuesService.getIssueByKey('IS-1');
    // onPrMerged (default `review`) applied first; the automation then
    // moved the issue to `done` — final status is deterministic.
    expect(detail.status).toBe('done');
    const applied = await appliedRows(issue.id);
    expect(applied).toHaveLength(1);
    expect(applied[0].payload).toMatchObject({
      automationId: rule.id,
      trigger: 'pr_merged',
    });
    expect(typeof (applied[0].payload as { pullRequestId?: unknown }).pullRequestId).toBe('number');
    const systemComments = (await commentRows(issue.id)).filter((c) => c.authorKind === 'system');
    expect(systemComments).toHaveLength(1);
    expect(
      detail.timeline.some(
        (t) => t.kind === 'activity' && t.activity.kind === 'pr_merged',
      ),
    ).toBe(true);

    // Redelivery: onPrMerged is idempotent and the automation must not refire.
    expect((await deliver()).status).toBe(200);
    detail = await issuesService.getIssueByKey('IS-1');
    expect(detail.status).toBe('done');
    expect(await appliedRows(issue.id)).toHaveLength(1);
    expect((await commentRows(issue.id)).filter((c) => c.authorKind === 'system')).toHaveLength(1);
  });

  it('concurrent identical merged deliveries fire one pr_merged rule application (1E)', async () => {
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    await createRepositoriesService(testDb).createRepository({
      name: 'api',
      slug: 'api',
      githubRepoId: GITHUB_REPO_ID,
      githubFullName: 'acme/api',
    });
    const issuesService = createIssuesService(testDb);
    const issue = await issuesService.createIssue({ projectId: project.id, title: 'Merge me once' });
    expect(issue.key).toBe('IS-1');
    await issuesService.updateIssue(issue.id, { status: 'in_progress' });

    const automations = createAutomationsService(testDb);
    await automations.createAutomation({
      name: 'Merged → done (concurrent)',
      trigger: { type: 'pr_merged' },
      actions: [
        { type: 'set_status', status: 'done' },
        { type: 'post_comment', bodyMd: 'Automation: PR merged, closing out.' },
      ],
    });

    const webhookApp = createApp({ db: testDb, githubWebhookSecret: WEBHOOK_SECRET });
    const raw = PR_MERGED_RAW.replaceAll('IS-15', 'IS-1');
    const deliver = () =>
      webhookApp.request('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-hub-signature-256': sign(raw),
        },
        body: raw,
      });

    const results = await Promise.all([deliver(), deliver(), deliver()]);
    for (const res of results) expect(res.status).toBe(200);

    const detail = await issuesService.getIssueByKey('IS-1');
    expect(detail.status).toBe('done');
    expect(await appliedRows(issue.id)).toHaveLength(1);
    expect(
      (await commentRows(issue.id)).filter((c) => c.authorKind === 'system'),
    ).toHaveLength(1);
    expect(
      (await activityRows(issue.id)).filter((a) => a.kind === 'pr_merged'),
    ).toHaveLength(1);
  });

  it('managed pr_merged rule: receipted once with effects+marker together, set_status skipped (4B)', async () => {
    const project = await createProjectsService(testDb).createProject({
      name: 'Managed',
      slug: 'managed',
      keyPrefix: 'MG',
      onPrMerged: 'done',
    });
    await testDb
      .update(projectsTable)
      .set({ executionMode: 'managed' })
      .where(eq(projectsTable.id, project.id));
    const repo = await createRepositoriesService(testDb).createRepository({
      name: 'api',
      slug: 'api',
      githubRepoId: 777_001,
      githubFullName: 'acme/api',
    });
    const issuesService = createIssuesService(testDb);
    const issue = await issuesService.createIssue({
      projectId: project.id,
      title: 'Managed merge',
      repositoryIds: [repo.id],
    });

    await createAutomationsService(testDb).createAutomation({
      name: 'Managed merged note',
      trigger: { type: 'pr_merged' },
      actions: [
        { type: 'set_status', status: 'done' },
        { type: 'add_label', label: 'merged-pr' },
        { type: 'post_comment', bodyMd: 'Managed PR merged.' },
      ],
    });

    const prs = createPullRequestsService(testDb);
    const pr = await prs.linkPullRequest(issue.key, {
      repositoryId: repo.id,
      number: 9,
      url: 'https://github.com/acme/api/pull/9',
      state: 'merged',
    });
    await prs.applyPullRequestMerged(pr.id, [issue.key]);
    await prs.applyPullRequestMerged(pr.id, [issue.key]); // redelivery: no refire

    // Managed merges never move status (set_status skipped, no forced
    // transition); label + system note applied exactly once.
    const detail = await issuesService.getIssueByKey(issue.key);
    expect(detail.status).toBe('backlog');
    expect(detail.labels).toContain('merged-pr');
    expect(
      (await commentRows(issue.id)).filter((c) => c.authorKind === 'system'),
    ).toHaveLength(1);
    const applied = await appliedRows(issue.id);
    expect(applied).toHaveLength(1);
    expect(applied[0].payload).toMatchObject({ trigger: 'pr_merged', pullRequestId: pr.id });
    expect(
      (applied[0].payload as { skippedActionTypes?: string[] }).skippedActionTypes,
    ).toContain('set_status');
    expect(await testDb.select().from(prMergeRuleReceipts)).toHaveLength(1);
  });

  it('lifecycle: claim → rule reassigns away from agent clears the lease stamps', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const automations = createAutomationsService(testDb);
    await automations.createAutomation({
      name: 'Unassign on claim',
      trigger: { type: 'agent_claimed' },
      actions: [{ type: 'set_assignee_kind', assigneeKind: 'user' }],
    });
    const issuesService = createIssuesService(testDb);
    await issuesService.createIssue({ projectId: project.id, title: 'Claim then reassign' });

    const detail = await issuesService.claimIssue('IS-1');
    expect(detail).toMatchObject({
      status: 'in_progress',
      assigneeKind: 'user',
      claimedAt: null,
      heartbeatAt: null,
    });
  });

  it('lifecycle: claim → rule moves to review clears the lease stamps', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const automations = createAutomationsService(testDb);
    await automations.createAutomation({
      name: 'Review on claim',
      trigger: { type: 'agent_claimed' },
      actions: [{ type: 'set_status', status: 'review' }],
    });
    const issuesService = createIssuesService(testDb);
    await issuesService.createIssue({ projectId: project.id, title: 'Claim then review' });

    const detail = await issuesService.claimIssue('IS-1');
    expect(detail).toMatchObject({
      status: 'review',
      claimedAt: null,
      heartbeatAt: null,
    });
  });

  it('lifecycle: an automation never moves an issue past an open question', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const automations = createAutomationsService(testDb);
    await automations.createAutomation({
      name: 'Resume on agent comment',
      trigger: { type: 'agent_comment' },
      actions: [{ type: 'set_status', status: 'todo' }],
    });
    const issuesService = createIssuesService(testDb);
    const created = await issuesService.createIssue({
      projectId: project.id,
      title: 'Blocked with a question',
    });
    const question = await issuesService.askQuestion('IS-1', { questionMd: 'Which one?' });
    expect((await issuesService.getIssueByKey('IS-1')).status).toBe('blocked');

    await issuesService.addComment(created.id, { authorKind: 'agent', bodyMd: 'still working' });

    const detail = await issuesService.getIssueByKey('IS-1');
    expect(detail.status).toBe('blocked');
    const questions = await issuesService.listQuestions(created.id);
    expect(questions.find((q) => q.id === question.id)?.status).toBe('open');
  });

  it('lifecycle: automation set_status into in_progress stamps no lease', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const automations = createAutomationsService(testDb);
    await automations.createAutomation({
      name: 'Start on create',
      trigger: { type: 'issue_created' },
      actions: [{ type: 'set_status', status: 'in_progress' }],
    });
    const issuesService = createIssuesService(testDb);

    const created = await issuesService.createIssue({
      projectId: project.id,
      title: 'Auto-started',
      assigneeKind: 'agent',
    });
    expect(created).toMatchObject({
      status: 'in_progress',
      claimedAt: null,
      heartbeatAt: null,
    });
  });

  it('managed project: set_status/set_assignee_kind are skipped honestly; priority, label and note still apply (2B)', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    // No request schema accepts executionMode; flip the row directly the
    // way a test fixture would until 4C activation exists.
    await testDb.execute(
      sql`update projects set execution_mode = 'managed' where id = ${project.id}`,
    );
    const automations = createAutomationsService(testDb);
    const rule = await automations.createAutomation({
      name: 'Managed guard',
      trigger: { type: 'issue_created' },
      actions: [
        { type: 'set_status', status: 'done' },
        { type: 'set_priority', priority: 'high' },
        { type: 'add_label', label: 'managed-note' },
        { type: 'set_assignee_kind', assigneeKind: 'agent' },
        { type: 'post_comment', bodyMd: 'Automation note' },
      ],
    });
    const issuesService = createIssuesService(testDb);
    const created = await issuesService.createIssue({ projectId: project.id, title: 'Managed auto' });

    const [row] = await testDb.select().from(issues).where(eq(issues.id, created.id));
    expect(row.status).toBe('backlog');
    expect(row.priority).toBe('high');
    expect(row.labels).toContain('managed-note');
    expect(row.assigneeKind).toBe('unassigned');

    const notes = (await commentRows(created.id)).filter((c) => c.authorKind === 'system');
    expect(notes.map((c) => c.bodyMd)).toEqual(['Automation note']);

    const applied = await appliedRows(created.id);
    expect(applied).toHaveLength(1);
    const payload = applied[0].payload as { automationId?: number; skippedActionTypes?: string[] };
    expect(payload.automationId).toBe(rule.id);
    expect(payload.skippedActionTypes).toEqual(['set_status', 'set_assignee_kind']);
  });
});
