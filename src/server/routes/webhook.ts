import { eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import type { AuthEnv } from '../auth/middleware.js';
import { issues, repositories } from '../db/schema.js';
import { verifyGithubSignature, type GitHubAppClient } from '../github/client.js';
import { trackPendingWork } from '../lib/pendingWork.js';
import { classifyPrIssueKeys } from '../lib/prLink.js';
import { clearObsoleteNoChecksWaits } from '../services/mergeWait.js';
import { createFactoryMergeService } from '../services/factoryMerge.js';
import { createProjectsService } from '../services/projects.js';
import { createPullRequestsService } from '../services/pullRequests.js';
import { createReconcileDeliveryService } from '../services/reconcileDelivery.js';
import type { PrState } from '../../shared/contracts.js';

const HANDLED_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'closed']);

// Bounds webhook memory while allowing large legit PR payloads: GitHub
// `pull_request` payloads are normally well under 1 MiB, so 5 MiB is ample
// headroom without letting an unauthenticated sender force unbounded
// buffering before the HMAC check runs.
export const WEBHOOK_MAX_BODY_BYTES = 5 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * GitHub `pull_request`, `check_suite` and `status` webhook. Mounted outside `/api/v1` (no session or
 * CSRF): authenticity comes solely from the HMAC signature over the raw
 * body, which is read before any JSON parsing. An unconfigured secret fails
 * closed (401) rather than accepting unsigned deliveries.
 */
export function createWebhookRoutes(
  githubWebhookSecret: string | undefined,
  githubClient: GitHubAppClient | null = null,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  // A finished check suite or commit status re-evaluates the submitted
  // deliveries that claim its head SHA: merge when the gate holds, repair when
  // CI failed. Failures are logged; the reconcile sweep converges anything
  // missed.
  async function handleHeadChecks(
    c: Context<AuthEnv>,
    payload: Record<string, unknown>,
    headSha: string | null,
  ) {
    const repository = payload.repository;
    const githubRepoId = isRecord(repository) ? repository.id : undefined;
    if (
      headSha === null ||
      typeof githubRepoId !== 'number' ||
      !Number.isInteger(githubRepoId) ||
      githubRepoId <= 0
    ) {
      return c.body(null, 204);
    }
    const db = c.get('db');
    if (!db) return c.json({ error: 'Internal server error' }, 500);
    await createFactoryMergeService(db, { githubClient }).handleHeadChecksReported({
      githubRepoId,
      headSha,
    });
    return c.json({ ok: true });
  }

  routes.post('/', async (c) => {
    // Stream-count the body (never clone a whole unbounded body into memory
    // before the signature check); over the cap -> 413 before any
    // signature/parse work. At/under the cap the accumulated bytes are the
    // exact raw body the HMAC is computed over.
    let rawBody: Buffer;
    const bodyStream = c.req.raw.body;
    if (!bodyStream) {
      rawBody = Buffer.alloc(0);
    } else {
      const reader = bodyStream.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > WEBHOOK_MAX_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          return c.json({ error: 'Payload too large' }, 413);
        }
        chunks.push(Buffer.from(value));
      }
      rawBody = Buffer.concat(chunks);
    }

    if (!githubWebhookSecret || githubWebhookSecret.trim() === '') {
      return c.json({ error: 'Invalid signature' }, 401);
    }
    if (
      !verifyGithubSignature(
        rawBody,
        c.req.header('x-hub-signature-256'),
        githubWebhookSecret,
      )
    ) {
      return c.json({ error: 'Invalid signature' }, 401);
    }

    const event = c.req.header('x-github-event');
    if (event !== 'pull_request' && event !== 'check_suite' && event !== 'status') {
      return c.body(null, 204);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as unknown;
    } catch {
      return c.body(null, 204);
    }
    if (!isRecord(payload)) return c.body(null, 204);

    if (event === 'check_suite') {
      const suite = payload.check_suite;
      if (payload.action !== 'completed' || !isRecord(suite)) return c.body(null, 204);
      return handleHeadChecks(c, payload, stringOrNull(suite.head_sha));
    }
    // Commit-status CI raises no check suite; `pending` cannot change a verdict.
    if (event === 'status') {
      if (payload.state === 'pending') return c.body(null, 204);
      return handleHeadChecks(c, payload, stringOrNull(payload.sha));
    }

    const action = payload.action;
    if (typeof action !== 'string' || !HANDLED_ACTIONS.has(action)) {
      return c.body(null, 204);
    }

    const repositoryPayload = payload.repository;
    const githubRepoId = isRecord(repositoryPayload)
      ? repositoryPayload.id
      : undefined;
    if (
      typeof githubRepoId !== 'number' ||
      !Number.isInteger(githubRepoId) ||
      githubRepoId <= 0
    ) {
      return c.body(null, 204);
    }

    const db = c.get('db');
    if (!db) return c.json({ error: 'Internal server error' }, 500);

    const [repository] = await db
      .select({ id: repositories.id })
      .from(repositories)
      .where(eq(repositories.githubRepoId, githubRepoId))
      .limit(1);
    if (!repository) return c.body(null, 204);

    const prPayload = payload.pull_request;
    if (!isRecord(prPayload)) return c.body(null, 204);

    const number = prPayload.number;
    if (
      typeof number !== 'number' ||
      !Number.isInteger(number) ||
      number <= 0
    ) {
      return c.body(null, 204);
    }
    const url = stringOrNull(prPayload.html_url);
    if (!url) return c.body(null, 204);

    const title = stringOrNull(prPayload.title);
    const body = stringOrNull(prPayload.body);
    const head = isRecord(prPayload.head) ? prPayload.head : {};
    const branch = stringOrNull(head.ref);
    // Immutable source identity for the verified merge observation
    // (4B): the PR's head SHA at merge time — never the merge commit
    // SHA, which is stored separately as the QA deploy target.
    const headSha = stringOrNull(head.sha) ?? '';
    const mergeCommitSha = stringOrNull(prPayload.merge_commit_sha);
    const user = isRecord(prPayload.user) ? prPayload.user : {};
    const authorLogin = stringOrNull(user.login);

    const state: PrState =
      prPayload.state === 'closed'
        ? prPayload.merged === true
          ? 'merged'
          : 'closed'
        : 'open';

    const prefixes = (await createProjectsService(db).listProjects()).map(
      (project) => project.keyPrefix,
    );
    // Linking and merge eligibility are distinct (TB-10): every branch/title/
    // body key links for visibility, but only the branch key and explicit
    // closing references are transition-eligible on merge. Plain mentions
    // get no status change and no `pr_merged` activity (TB-12 keeps that
    // distinction while recording merges for eligible issues under `none`).
    const { linkedKeys: candidates, transitionKeys } = classifyPrIssueKeys(
      { branch, title, body },
      prefixes,
    );

    const prService = createPullRequestsService(db);
    const prInput = {
      repositoryId: repository.id,
      number,
      title,
      url,
      state,
      branch,
      authorLogin,
    };
    const pr = await prService.upsertGithubPullRequest(prInput);

    // Stale-after-merge guard: `merged` is terminal for a GitHub PR, so a
    // non-merged payload whose upsert returned the already-merged stored
    // row unchanged is an older open/synchronize (or closed-unmerged)
    // delivery arriving out of order. Ignore it wholesale — no candidate
    // links from its possibly-outdated branch/title/body, and no merge
    // application — rather than letting it resurrect the PR. Merged
    // redeliveries are unaffected (the upsert updates the stored row).
    const staleAfterMerge = pr.state === 'merged' && state !== 'merged';

    // A closed pull request or a moved head is no longer waiting on checks.
    if (!staleAfterMerge) {
      await clearObsoleteNoChecksWaits(db, pr.id, state === 'open' ? headSha : null);
    }

    // Verified merge observation (4B): persisted on every valid merged
    // delivery for a registered repository, even when no issue is
    // linked yet, so a later submission can converge against it. The
    // recorder keeps the first observation; redeliveries and stale
    // non-merged payloads never overwrite it. Display enrichment and
    // manual links never write observations.
    if (!staleAfterMerge && state === 'merged') {
      await prService.recordVerifiedMergeObservation({
        pullRequestId: pr.id,
        headSha,
        observedAt: new Date(),
      });
      await prService.recordMergeCommitSha(pr.id, mergeCommitSha);
    }

    if (!staleAfterMerge) {
      for (const key of candidates) {
        const [issue] = await db
          .select({ id: issues.id, kind: issues.kind })
          .from(issues)
          .where(eq(issues.key, key))
          .limit(1);
        if (!issue || issue.kind !== 'task') continue;
        await prService.linkPullRequest(key, { ...prInput, actorKind: 'github' });
      }

      // Apply on EVERY merged delivery: `applyPullRequestMerged` is
      // idempotent per (issue, pullRequestId), so a redelivery after a
      // crash between the upsert above and applying the rule still
      // recovers — gating on the previous state would lose the merge
      // rule forever.
      // Automations run inside that call, after `onPrMerged` commits and
      // after the HMAC/parse/link handling above — never before. Their
      // failure mode is log-and-skip (see `applyPullRequestMerged`), so an
      // automation failure still returns this route's normal `{ ok: true }`.
      if (state === 'merged') {
        await prService.applyPullRequestMerged(pr.id, transitionKeys);
      }
    }

    // Managed delivery reconciliation (4B) runs after the apply above
    // has committed — never while holding the pull-request lock, which
    // reconciliation must not wait on while taking project-first
    // lifecycle locks. It runs on every merged delivery, including
    // redeliveries where the PR fact (and observation) already exists,
    // so an interrupted first pass still converges. Failures are
    // logged: the webhook facts are committed and a redelivery or the
    // explicit admin retry re-runs reconciliation idempotently.
    if (!staleAfterMerge && state === 'merged') {
      try {
        await createReconcileDeliveryService(db, { githubClient }).reconcileSubmittedForPullRequest(pr.id);
      } catch (err) {
        console.error('Delivery reconciliation failed for PR', pr.id, err);
      }
      // Not awaited: it waits on GitHub per order and never throws, and the
      // webhook response must not depend on it.
      void trackPendingWork(
        createFactoryMergeService(db, { githubClient }).handleRepositoryMerged(repository.id),
      );
    }

    return c.json({ ok: true });
  });

  return routes;
}
