import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import { createApp } from '../../src/server/app.js';
import { apiTokens, issueQuestions } from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createRepositoriesService } from '../../src/server/services/repositories.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createFactoryProfilesService } from '../../src/server/services/factoryProfiles.js';
import { buildManagedPreviewInstructions } from '../../src/server/lib/instructions.js';

const RAW_TOKEN = 'tb_mcp-tools-test-token';
const TOKEN_HASH = hashToken(RAW_TOKEN);

type App = ReturnType<typeof createApp>;
let app: App;

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string;
  result?: Record<string, any>;
  error?: { code: number; message: string; data?: unknown };
}

/** Parses a JSON-RPC HTTP response that may be plain JSON or an SSE stream. */
async function parseJsonRpc(res: Response, id: number): Promise<JsonRpcResponse> {
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    return JSON.parse(text) as JsonRpcResponse;
  }
  const messages: JsonRpcResponse[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (!payload || payload === '[DONE]') continue;
    messages.push(JSON.parse(payload) as JsonRpcResponse);
  }
  const match = messages.find((m) => m.id === id) ?? messages[messages.length - 1];
  if (!match) throw new Error(`No JSON-RPC message in response body: ${text}`);
  return match;
}

let nextId = 1;

async function rpc(
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ res: Response; body: JsonRpcResponse }> {
  const id = nextId++;
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${RAW_TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { res, body: await parseJsonRpc(res, id) };
}

interface ToolCallOutcome {
  res: Response;
  body: JsonRpcResponse;
  isError: boolean;
  structured: Record<string, any>;
  text: string;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<ToolCallOutcome> {
  const { res, body } = await rpc('tools/call', { name, arguments: args });
  const result = body.result ?? {};
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
  return {
    res,
    body,
    isError: result.isError === true,
    structured: (result.structuredContent ?? {}) as Record<string, any>,
    text: content[0]?.text ?? '',
  };
}

async function seedToken(): Promise<void> {
  await testDb.insert(apiTokens).values({ name: 'mcp tools test token', tokenHash: TOKEN_HASH });
}

const EXPECTED_TOOLS = [
  'add_comment',
  'ask_question',
  'claim_issue',
  'claim_next_issue',
  'complete_issue',
  'create_automation',
  'create_followup',
  'create_issue',
  'create_project',
  'delete_automation',
  'get_capabilities',
  'get_issue',
  'get_issue_context',
  'get_work_context',
  'heartbeat_issue',
  'heartbeat_run',
  'link_pull_request',
  'list_automations',
  'list_issues',
  'list_projects',
  'list_repositories',
  'read_attachment',
  'register_repository',
  'release_work',
  'report_progress',
  'report_runner_pause',
  'start_work',
  'submit_work',
  'update_automation',
  'update_issue',
  'update_repository',
  'wait_for_work',
];

describe.skipIf(!process.env.TEST_DATABASE_URL)('MCP tools + work_on_issue prompt', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
    await seedToken();
  });

  it('tools/list returns exactly the 31 tool names', async () => {
    const { res, body } = await rpc('tools/list');
    expect(res.status).toBe(200);
    expect(body.error).toBeUndefined();
    const tools = (body.result?.tools ?? []) as Array<{ name: string }>;
    expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
  });

  it('happy-path chain: create_project -> register_repository -> create_issue -> claim -> comment -> context -> update -> link PR -> complete', async () => {
    // create_project
    const project = await callTool('create_project', {
      name: 'Infra',
      slug: 'infra',
      key_prefix: 'IS',
    });
    expect(project.res.status).toBe(200);
    expect(project.isError).toBe(false);
    expect(project.structured).toMatchObject({
      slug: 'infra',
      keyPrefix: 'IS',
      onPrMerged: 'review',
      issueCounter: 0,
    });

    // A GitHub-linked repository row, seeded through the service layer:
    // `register_repository` intentionally carries no GitHub fields (plan
    // contracts), so full-name PR resolution needs a `github_full_name` row.
    const ghRepo = await createRepositoriesService(testDb).createRepository({
      name: 'App GH',
      slug: 'app-gh',
      githubFullName: 'octo/app',
      folderHint: 'app-gh-folder',
      defaultBranch: 'main',
    });

    // register_repository
    const repo = await callTool('register_repository', {
      name: 'App',
      slug: 'app',
      folder_hint: 'app-folder',
      git_url: 'https://github.com/octo/app',
      default_branch: 'main',
    });
    expect(repo.isError).toBe(false);
    expect(repo.structured).toMatchObject({ slug: 'app', folderHint: 'app-folder' });
    const repoId = repo.structured.id as number;

    // list_repositories + list_projects see what was created
    const repos = await callTool('list_repositories', {});
    expect(repos.isError).toBe(false);
    expect((repos.structured.repositories as Array<{ slug: string }>).map((r) => r.slug)).toEqual(
      expect.arrayContaining(['app', 'app-gh']),
    );
    const projects = await callTool('list_projects', {});
    expect(projects.isError).toBe(false);
    expect(
      (projects.structured.projects as Array<{ keyPrefix: string }>).map((p) => p.keyPrefix),
    ).toEqual(['IS']);

    // update_repository
    const updatedRepo = await callTool('update_repository', {
      id: repoId,
      folder_hint: 'app-workspace',
    });
    expect(updatedRepo.isError).toBe(false);
    expect(updatedRepo.structured).toMatchObject({ id: repoId, folderHint: 'app-workspace' });

    // create_issue with repository_ids
    const issue = await callTool('create_issue', {
      project_key: 'IS',
      title: 'Fix login',
      description_md: 'Users cannot log in',
      repository_ids: [repoId, ghRepo.id],
    });
    expect(issue.isError).toBe(false);
    expect(issue.structured).toMatchObject({ key: 'IS-1', title: 'Fix login', status: 'backlog' });
    const linkedSlugs = (issue.structured.repositories as Array<{ slug: string }>).map(
      (r) => r.slug,
    );
    expect(linkedSlugs).toEqual(expect.arrayContaining(['app', 'app-gh']));

    // list_issues filtered by project_key
    const listed = await callTool('list_issues', { project_key: 'IS' });
    expect(listed.isError).toBe(false);
    expect(
      (listed.structured.issues as Array<{ key: string }>).map((i) => i.key),
    ).toEqual(['IS-1']);

    // get_issue shows the linked repositories
    const fetched = await callTool('get_issue', { issue_key: 'IS-1' });
    expect(fetched.isError).toBe(false);
    expect(
      (fetched.structured.repositories as Array<{ slug: string }>).map((r) => r.slug),
    ).toEqual(expect.arrayContaining(['app', 'app-gh']));

    const claimed = await callTool('claim_issue', { issue_key: 'IS-1' });
    expect(claimed.isError).toBe(true);

    const heartbeat = await callTool('heartbeat_issue', { issue_key: 'IS-1' });
    expect(heartbeat.isError).toBe(true);

    const asked = await callTool('ask_question', {
      issue_key: 'IS-1',
      question_md: 'Ship it?',
      options: ['Yes', 'No'],
      recommended_default_md: 'Yes',
    });
    expect(asked.isError).toBe(true);

    // add_comment (authorKind is always 'agent' over MCP)
    const comment = await callTool('add_comment', {
      issue_key: 'IS-1',
      body_md: 'Starting work',
    });
    expect(comment.isError).toBe(false);
    expect(comment.structured).toMatchObject({ authorKind: 'agent', bodyMd: 'Starting work' });

    // get_issue_context: folderHint + instruction with the actual key
    const context = await callTool('get_issue_context', { issue_key: 'IS-1' });
    expect(context.isError).toBe(false);
    expect(context.structured.issue).toMatchObject({ key: 'IS-1', title: 'Fix login' });
    const contextFolderHints = (
      context.structured.repositories as Array<{ folderHint: string | null }>
    ).map((r) => r.folderHint);
    expect(contextFolderHints).toContain('app-workspace');
    expect(context.structured.instruction as string).toBe(buildManagedPreviewInstructions('IS-1'));
    // The structured output carries the one server-rendered prompt, and
    // repositories now expose id + slug alongside name/hint/branch.
    expect(typeof context.structured.prompt).toBe('string');
    expect(context.structured.prompt as string).toContain('Starting work');
    expect(context.structured.prompt as string).toContain(buildManagedPreviewInstructions('IS-1'));
    expect(context.structured.repositories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: repoId, slug: 'app', name: 'App', folderHint: 'app-workspace' }),
      ]),
    );
    expect(
      (context.structured.recentComments as Array<{ bodyMd: string }>).map((c) => c.bodyMd),
    ).toContain('Starting work');

    // update_issue priority
    const updated = await callTool('update_issue', { issue_key: 'IS-1', priority: 'high' });
    expect(updated.isError).toBe(false);
    expect(updated.structured).toMatchObject({ priority: 'high' });

    const blocked = await callTool('update_issue', { issue_key: 'IS-1', status: 'blocked' });
    expect(blocked.isError).toBe(true);

    // link_pull_request with a GitHub URL resolved by github_full_name
    const pr = await callTool('link_pull_request', {
      issue_key: 'IS-1',
      url: 'https://github.com/octo/app/pull/42',
    });
    expect(pr.isError).toBe(false);
    expect(pr.structured).toMatchObject({
      number: 42,
      state: 'open',
      repositoryId: ghRepo.id,
    });

    const completed = await callTool('complete_issue', {
      issue_key: 'IS-1',
      summary: 'Done, PR opened',
      pull_request_urls: ['https://github.com/octo/app/pull/43'],
    });
    expect(completed.isError).toBe(true);
  });

  it('create_issue auto-queues eligible backlog work as agent-assigned', async () => {
    const project = await callTool('create_project', {
      name: 'Infra',
      slug: 'infra',
      key_prefix: 'IS',
    });
    expect(project.isError).toBe(false);

    // Pre-assigned to the agent with no follow-up update call.
    const agentIssue = await callTool('create_issue', {
      project_key: 'IS',
      title: 'Agent-ready work',
      assignee_kind: 'agent',
    });
    expect(agentIssue.isError).toBe(false);
    expect(agentIssue.structured).toMatchObject({
      key: 'IS-1',
      assigneeKind: 'agent',
      status: 'backlog',
    });

    // Discoverable via the agent filter immediately.
    const agentList = await callTool('list_issues', { assignee_kind: 'agent' });
    expect(agentList.isError).toBe(false);
    expect(
      (agentList.structured.issues as Array<{ key: string }>).map((i) => i.key),
    ).toContain('IS-1');

    const plainIssue = await callTool('create_issue', {
      project_key: 'IS',
      title: 'Unassigned work',
    });
    expect(plainIssue.isError).toBe(false);
    expect(plainIssue.structured).toMatchObject({
      key: 'IS-2',
      assigneeKind: 'agent',
      status: 'backlog',
    });

    const agentListAfter = await callTool('list_issues', { assignee_kind: 'agent' });
    expect(
      (agentListAfter.structured.issues as Array<{ key: string }>).map((i) => i.key),
    ).toContain('IS-2');
  });

  it('create_issue repository precedence: omitted inherits project defaults, [] wins, duplicates dedupe, child inherits parent, unknown isError keeps counter', async () => {
    const apiRepo = await createRepositoriesService(testDb).createRepository({
      name: 'Api',
      slug: 'api',
    });
    const webRepo = await createRepositoriesService(testDb).createRepository({
      name: 'Web',
      slug: 'web',
    });
    await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
      defaultRepositoryIds: [apiRepo.id, webRepo.id],
    });
    const repoIdsOf = (outcome: ToolCallOutcome) =>
      (outcome.structured.repositories as Array<{ id: number }>).map((r) => r.id);

    const omitted = await callTool('create_issue', { project_key: 'IS', title: 'Omitted' });
    expect(omitted.isError).toBe(false);
    expect(omitted.structured).toMatchObject({ key: 'IS-1', status: 'backlog' });
    expect(repoIdsOf(omitted)).toEqual([apiRepo.id, webRepo.id]);

    const none = await callTool('create_issue', {
      project_key: 'IS',
      title: 'Explicit none',
      repository_ids: [],
    });
    expect(none.isError).toBe(false);
    expect(none.structured.key).toBe('IS-2');
    expect(repoIdsOf(none)).toEqual([]);

    const deduped = await callTool('create_issue', {
      project_key: 'IS',
      title: 'Deduped',
      repository_ids: [apiRepo.id, apiRepo.id],
    });
    expect(deduped.isError).toBe(false);
    expect(deduped.structured.key).toBe('IS-3');
    expect(repoIdsOf(deduped)).toEqual([apiRepo.id]);

    const webOnlyParent = await callTool('create_issue', {
      project_key: 'IS',
      title: 'Web only parent',
      repository_ids: [webRepo.id],
    });
    expect(webOnlyParent.isError).toBe(false);
    expect(webOnlyParent.structured.key).toBe('IS-4');
    expect(repoIdsOf(webOnlyParent)).toEqual([webRepo.id]);

    const child = await callTool('create_issue', { parent_key: 'IS-4', title: 'Child' });
    expect(child.isError).toBe(false);
    expect(child.structured).toMatchObject({ key: 'IS-5', status: 'backlog', parentKey: 'IS-4' });
    expect(repoIdsOf(child)).toEqual([webRepo.id]);

    const repoLessParent = await callTool('create_issue', {
      project_key: 'IS',
      title: 'Repo-less parent',
      repository_ids: [],
    });
    expect(repoLessParent.structured.key).toBe('IS-6');
    const repoLessChild = await callTool('create_issue', {
      parent_key: 'IS-6',
      title: 'Repo-less child',
    });
    expect(repoLessChild.isError).toBe(false);
    expect(repoLessChild.structured.key).toBe('IS-7');
    expect(repoIdsOf(repoLessChild)).toEqual([]);

    const bad = await callTool('create_issue', {
      project_key: 'IS',
      title: 'Bad repo',
      repository_ids: [999999],
    });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('Unknown repository id(s): 999999');

    const afterBad = await callTool('create_issue', { project_key: 'IS', title: 'After bad' });
    expect(afterBad.isError).toBe(false);
    expect(afterBad.structured.key).toBe('IS-8');
    expect(repoIdsOf(afterBad)).toEqual([apiRepo.id, webRepo.id]);
  });

  it('create_issue uses the factory profile defaultStartMode', async () => {
    const project = await createProjectsService(testDb).createProject({
      name: 'Factory',
      slug: 'factory',
      keyPrefix: 'FC',
    });
    await createFactoryProfilesService(testDb).upsert(project.id, {
      roleSkillIds: { implementer: [], reviewer: [], qa: [] },
      defaultStartMode: 'human_gated',
    });
    const created = await callTool('create_issue', {
      project_key: 'FC',
      title: 'MCP profile default',
    });
    expect(created.isError).toBe(false);
    expect(created.structured.startMode).toBe('human_gated');
  });

  it('validation failure (missing title) is an isError tool result naming the field', async () => {
    const { res, isError, text } = await callTool('create_issue', {
      project_key: 'IS',
      description_md: 'no title here',
    });
    expect(res.status).toBe(200);
    expect(isError).toBe(true);
    expect(text).toContain('title');
  });

  it('service ApiError surfaces as isError with the message intact (no HTTP 500)', async () => {
    const { res, isError, text } = await callTool('get_issue', { issue_key: 'IS-999' });
    expect(res.status).toBe(200);
    expect(isError).toBe(true);
    expect(text).toContain('IS-999');
    expect(text).toContain('not found');
  });

  it('prompts/list and prompts/get work_on_issue render the issue context + instruction', async () => {
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    const repo = await createRepositoriesService(testDb).createRepository({
      name: 'App',
      slug: 'app',
      folderHint: 'app-folder',
      githubFullName: 'octo/app',
    });
    await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Fix login',
      descriptionMd: 'Users cannot log in',
      repositoryIds: [repo.id],
    });

    const list = await rpc('prompts/list');
    expect(list.res.status).toBe(200);
    expect(list.body.error).toBeUndefined();
    const prompts = (list.body.result?.prompts ?? []) as Array<{
      name: string;
      arguments?: Array<{ name: string; required?: boolean }>;
    }>;
    const prompt = prompts.find((p) => p.name === 'work_on_issue');
    expect(prompt).toBeDefined();
    expect(prompt!.arguments?.map((a) => a.name)).toEqual(['issue_key']);

    const got = await rpc('prompts/get', {
      name: 'work_on_issue',
      arguments: { issue_key: 'IS-1' },
    });
    expect(got.res.status).toBe(200);
    expect(got.body.error).toBeUndefined();
    const messages = (got.body.result?.messages ?? []) as Array<{
      role: string;
      content: { type: string; text?: string };
    }>;
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('user');
    expect(messages[0].content.type).toBe('text');
    const text = messages[0].content.text ?? '';
    expect(text).toContain(buildManagedPreviewInstructions('IS-1'));
    expect(text).toContain('Fix login');
    expect(text).toContain('app-folder');
  });

  it('get_capabilities reports protocolVersion 1, v1 features, and the actual registered tools', async () => {
    const listed = await rpc('tools/list');
    const listedNames = ((listed.body.result?.tools ?? []) as Array<{ name: string }>).map(
      (t) => t.name,
    );

    const caps = await callTool('get_capabilities', {});
    expect(caps.isError).toBe(false);
    expect(caps.structured.protocolVersion).toBe(1);
    expect(caps.structured.features).toEqual([
      'server_prompt',
      'structured_questions',
      'managed_v2',
      'release_usage_limit',
      'report_runner_pause',
      'issue_attachments',
    ]);
    // Same registry as tools/list: identical name sets, no second catalog.
    expect([...(caps.structured.tools as string[])].sort()).toEqual([...listedNames].sort());
    expect([...(caps.structured.tools as string[])].sort()).toEqual(EXPECTED_TOOLS);
  });

  it('update_issue refuses if_claimed_at and changes nothing', async () => {
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    // Without a work order a plain status patch is allowed, so dropping the
    // key instead of refusing would move this issue.
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Release conditionally',
    });

    for (const stamp of ['2026-01-01T00:00:00.000Z', '', null]) {
      const released = await callTool('update_issue', {
        issue_key: issue.key,
        status: 'todo',
        title: 'Renamed',
        if_claimed_at: stamp,
      });
      expect(released.isError).toBe(true);
      expect(released.text).toContain('if_claimed_at');
    }
    const still = await callTool('get_issue', { issue_key: issue.key });
    expect(still.structured).toMatchObject({ status: 'backlog', title: 'Release conditionally' });

    const plain = await callTool('update_issue', { issue_key: issue.key, status: 'todo' });
    expect(plain.isError).toBe(false);
  });

  it('prompt, get_issue_context.prompt and structured fields agree (parent/sibling/answered question)', async () => {
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    const repo = await createRepositoriesService(testDb).createRepository({
      name: 'App',
      slug: 'app',
      folderHint: 'app-folder',
      githubFullName: 'octo/app',
    });
    const issues = createIssuesService(testDb);
    const parent = await issues.createIssue({ projectId: project.id, title: 'Parent epic' });
    const target = await issues.createIssue({
      projectId: project.id,
      parentId: parent.id,
      title: 'CSV export for reports',
      descriptionMd: 'Export the report as CSV',
      repositoryIds: [repo.id],
    });
    const sibling = await issues.createIssue({
      projectId: project.id,
      parentId: parent.id,
      title: 'Sibling task',
    });
    await testDb.insert(issueQuestions).values({
      issueId: target.id,
      authorKind: 'agent',
      questionMd: 'Which output format should the export use?',
      options: ['OUTPUT_CSV_ONLY', 'OUTPUT_JSON'],
      recommendedDefaultMd: 'OUTPUT_CSV_ONLY',
      answerMd: 'OUTPUT_CSV_ONLY',
      answeredByKind: 'user',
      answeredAt: new Date(),
      status: 'answered',
    });
    await issues.addComment(target.id, {
      authorKind: 'user',
      bodyMd: 'Recent marker: keep the CSV columns stable',
    });

    const ctx = await callTool('get_issue_context', { issue_key: target.key });
    expect(ctx.isError).toBe(false);
    expect(ctx.structured.lastAnsweredQuestion).toMatchObject({
      answerMd: 'OUTPUT_CSV_ONLY',
      status: 'answered',
    });
    expect(ctx.structured.repositories).toEqual([
      expect.objectContaining({
        id: repo.id,
        slug: 'app',
        name: 'App',
        githubFullName: 'octo/app',
        folderHint: 'app-folder',
        defaultBranch: 'main',
      }),
    ]);

    const prompt = ctx.structured.prompt as string;
    expect(typeof prompt).toBe('string');
    expect(prompt).toContain('OUTPUT_CSV_ONLY');
    expect(prompt).toContain('Parent issue:');
    expect(prompt).toContain(`Parent issue: ${parent.key}: Parent epic`);
    expect(prompt).toContain('Sibling sub-issues:');
    expect(prompt).toContain(`${sibling.key}: Sibling task`);
    expect(prompt).toContain('Recent marker: keep the CSV columns stable');

    // The MCP prompt is the very same rendering, byte for byte.
    const got = await rpc('prompts/get', {
      name: 'work_on_issue',
      arguments: { issue_key: target.key },
    });
    expect(got.res.status).toBe(200);
    const messages = (got.body.result?.messages ?? []) as Array<{
      role: string;
      content: { type: string; text?: string };
    }>;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.content.text).toBe(prompt);
  });

  it('open question, no repositories, no family, and a 12-comment timeline render through the one prompt', async () => {
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    const issues = createIssuesService(testDb);
    const standalone = await issues.createIssue({
      projectId: project.id,
      title: 'Standalone open question',
      repositoryIds: [],
    });
    for (let i = 1; i <= 12; i += 1) {
      await issues.addComment(standalone.id, {
        authorKind: 'user',
        bodyMd: `comment-marker-${String(i).padStart(2, '0')}`,
      });
    }
    await testDb.insert(issueQuestions).values({
      issueId: standalone.id,
      authorKind: 'agent',
      questionMd: 'Ship behind a flag?',
      options: ['FLAG_ON', 'FLAG_OFF'],
      recommendedDefaultMd: 'FLAG_ON',
      status: 'open',
    });

    const ctx = await callTool('get_issue_context', { issue_key: standalone.key });
    expect(ctx.isError).toBe(false);
    expect(ctx.structured.parent).toBeNull();
    expect(ctx.structured.repositories).toEqual([]);
    expect(ctx.structured.pendingQuestion).toMatchObject({
      questionMd: 'Ship behind a flag?',
      status: 'open',
    });
    // Last 10 comments only, ascending.
    expect(
      (ctx.structured.recentComments as Array<{ bodyMd: string }>).map((c) => c.bodyMd),
    ).toEqual([
      'comment-marker-03',
      'comment-marker-04',
      'comment-marker-05',
      'comment-marker-06',
      'comment-marker-07',
      'comment-marker-08',
      'comment-marker-09',
      'comment-marker-10',
      'comment-marker-11',
      'comment-marker-12',
    ]);

    const prompt = ctx.structured.prompt as string;
    expect(prompt).toContain('Pending question:');
    expect(prompt).toContain('Q: Ship behind a flag?');
    expect(prompt).toContain('- Option: FLAG_ON');
    expect(prompt).toContain('Recommended default: FLAG_ON');
    expect(prompt).toContain('- (none linked)');
    expect(prompt).not.toContain('Parent issue:');
    expect(prompt).not.toContain('comment-marker-01');
    expect(prompt).not.toContain('comment-marker-02');
    expect(prompt).toContain('comment-marker-12');

    const got = await rpc('prompts/get', {
      name: 'work_on_issue',
      arguments: { issue_key: standalone.key },
    });
    const messages = (got.body.result?.messages ?? []) as Array<{
      content: { text?: string };
    }>;
    expect(messages[0]!.content.text).toBe(prompt);
  });
});
