import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import {
  activities,
  issuePullRequests,
  issues,
  projects,
  pullRequestMergeObservations,
  pullRequests,
  repositories,
} from '../db/schema.js';
import type { GitHubAppClient } from '../github/client.js';
import { agentTokenAttribution, type AgentTokenActor } from '../lib/attribution.js';
import { createAutomationsService } from './automations.js';
import { ApiError } from '../lib/errors.js';
import { maybeCompleteParent } from '../lib/subIssues.js';
import { lockIssueRow, lockProjectRow, lockProjectRows, transitionIssue } from './issueTransitions.js';
import { bumpContext } from './workContext.js';
import {
  linkPullRequestByUrlRequestSchema,
  prStateSchema,
  type AuthorKind,
  type IssueStatus,
  type OnPrMerged,
  type PrState,
} from '../../shared/contracts.js';

export interface LinkPullRequestByUrlInput {
  url: string;
  repositoryId?: number;
  // Service-only attribution for the `pr_linked` activity (MCP 'agent',
  // REST 'user'); the GitHub webhook uses `linkPullRequest` with 'github'.
  actorKind?: AuthorKind;
}

export interface LinkPullRequestInput {
  repositoryId: number;
  number?: number | null;
  title?: string | null;
  url: string;
  state: PrState;
  branch?: string | null;
  authorLogin?: string | null;
  actorKind?: AuthorKind;
}

export interface UpsertGithubPullRequestInput {
  repositoryId: number;
  number: number;
  title?: string | null;
  url: string;
  state: PrState;
  branch?: string | null;
  authorLogin?: string | null;
}

export type PullRequest = typeof pullRequests.$inferSelect;

export type PullRequestMergeObservation = typeof pullRequestMergeObservations.$inferSelect;

export interface RecordMergeObservationInput {
  pullRequestId: number;
  /** Webhook `pull_request.head.sha` — never a merge commit SHA. */
  headSha: string;
  observedAt?: Date;
}

export interface PullRequestsServiceDeps {
  githubClient?: Pick<GitHubAppClient, 'getPullRequest'>;
}

export interface PullRequestsService {
  linkPullRequestByUrl(
    issueKey: string,
    input: LinkPullRequestByUrlInput,
    actor?: AgentTokenActor,
  ): Promise<PullRequest>;
  linkPullRequest(issueKey: string, pr: LinkPullRequestInput): Promise<PullRequest>;
  upsertGithubPullRequest(pr: UpsertGithubPullRequestInput): Promise<PullRequest>;
  /**
   * Apply the `onPrMerged` rule for a merged PR. The stored PR row is
   * locked and its state verified inside the transaction: a PR that is not
   * stored as `merged` is a no-op. When `transitionIssueKeys` is given,
   * only linked issues with those keys are eligible (the webhook passes
   * the branch key + closing references; plain mentions stay linked but
   * untouched — a mere manual link never becomes a closing reference).
   * When omitted, every explicitly linked issue is eligible (manual links
   * are intentional associations). Eligible non-terminal issues always
   * record one `pr_merged` activity — under `none` the status is left
   * unchanged but the merge is still recorded (TB-12). Linked issues
   * outside the set, and terminal issues, get no status change and no
   * `pr_merged` activity.
   */
  applyPullRequestMerged(pullRequestId: number, transitionIssueKeys?: string[]): Promise<void>;
  /**
   * Persist the verified merge observation for a pull request (4B).
   * Called only from the GitHub webhook after HMAC verification, with
   * the payload's `pull_request.head.sha`. Manual links and GitHub
   * display enrichment never write observations. First observation
   * wins: redeliveries return the stored row unchanged. Returns null
   * when the head SHA is missing or not a full 40-hex commit SHA (the
   * merge still applies legacy display/transition rules; it just
   * cannot certify a delivery artifact).
   */
  recordVerifiedMergeObservation(
    input: RecordMergeObservationInput,
  ): Promise<PullRequestMergeObservation | null>;
  /**
   * Store the webhook's `pull_request.merge_commit_sha` (the commit a
   * deploy will report). First write wins; a missing or non-40-hex value
   * is ignored. It is a QA deploy target only — never acceptance evidence.
   */
  recordMergeCommitSha(pullRequestId: number, mergeCommitSha: string | null): Promise<void>;
}

type IssueRow = typeof issues.$inferSelect;
type PullRequestRow = typeof pullRequests.$inferSelect;

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

/** Internal control-flow signal: the PR's linked-project set grew while locking. */
class LinkedProjectsChanged extends Error {}

/**
 * Bounded retries for linked-set growth: each growth rolls back
 * and re-peeks, locking the grown set before the PR row.
 * Exhaustion surfaces as ApiError 409 so the caller can retry
 * (a webhook redelivery converges).
 */
const MAX_LINKED_PROJECT_RETRIES = 10;

/**
 * Project ids of every issue currently linked to the PR, ascending.
 * Plain (unlocked) read used to discover lock targets BEFORE taking
 * any row lock; callers re-verify the set under their locks.
 */
async function loadLinkedProjectIds(executor: Executor, pullRequestId: number): Promise<number[]> {
  const rows = await executor
    .select({ projectId: issues.projectId })
    .from(issuePullRequests)
    .innerJoin(issues, eq(issues.id, issuePullRequests.issueId))
    .where(eq(issuePullRequests.pullRequestId, pullRequestId));
  return [...new Set(rows.map((row) => row.projectId))].sort((a, b) => a - b);
}

function sameProjectIds(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

const positiveInt = (label: string) =>
  z.number().int(`${label} must be an integer`).positive(`${label} must be positive`);

const linkPullRequestSchema = z.object({
  repositoryId: positiveInt('Repository id'),
  number: positiveInt('Pull request number').nullable().optional(),
  title: z.string().nullable().optional(),
  url: z.string().trim().min(1, 'URL is required'),
  state: prStateSchema,
  branch: z.string().nullable().optional(),
  authorLogin: z.string().nullable().optional(),
});

const upsertGithubPullRequestSchema = linkPullRequestSchema.extend({
  number: positiveInt('Pull request number'),
});

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

function normalizeKey(key: string): string {
  return key.trim().toUpperCase();
}

/**
 * Extracts the pull-request number from a delivery artifact value.
 * Accepted shapes are a GitHub pull URL (`.../pull/12`), an
 * `owner/repo#12` reference, `#12`, or a bare number — titles are never
 * consulted, so a value cannot bind a PR by matching its title text.
 * Shared by submission (4A, binding) and reconciliation (4B, identity
 * re-check) so both sides parse the number identically.
 */
export function parsePullRequestNumber(value: string): number | null {
  const trimmed = value.trim();
  const urlMatch = /\/pull\/(\d+)(?:[/?#]|$)/.exec(trimmed);
  if (urlMatch) return Number(urlMatch[1]);
  const hashMatch = /#(\d+)\s*$/.exec(trimmed);
  if (hashMatch) return Number(hashMatch[1]);
  const bareMatch = /^(\d+)$/.exec(trimmed);
  if (bareMatch) return Number(bareMatch[1]);
  return null;
}

export function parseGithubPullRequestUrl(
  rawUrl: string,
): { owner: string; repo: string; number: number } | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/.exec(url.pathname);
  if (!match) return null;
  return { owner: match[1], repo: match[2], number: Number(match[3]) };
}

function parseGithubOwnerRepo(rawUrl: string): { owner: string; repo: string } | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;
  const match = /^\/([^/]+)\/([^/]+)(?:\/|$)/.exec(url.pathname);
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
}

/**
 * Pure merge-rule core: the status an issue should move to when a linked PR
 * merges, or null when no status move applies (already terminal, or the
 * project's `on_pr_merged` setting is `none`). Callers must not conflate
 * the two null cases: terminal issues are left entirely untouched, while a
 * non-terminal issue under `none` keeps its status but still records the
 * merge (TB-12).
 */
export function targetStatusOnPrMerged(
  status: IssueStatus,
  setting: OnPrMerged,
): IssueStatus | null {
  if (status === 'done' || status === 'cancelled') return null;
  if (setting === 'none') return null;
  return setting === 'done' ? 'done' : 'review';
}

async function findIssueByKey(executor: Executor, rawKey: string): Promise<IssueRow> {
  const key = normalizeKey(rawKey);
  const [row] = key
    ? await executor.select().from(issues).where(eq(issues.key, key)).limit(1)
    : [];
  if (!row) throw new ApiError(404, `Issue ${normalizeKey(rawKey) || rawKey} not found`);
  return row;
}

async function assertRepositoryExists(executor: Executor, id: number): Promise<void> {
  const [row] = await executor
    .select({ id: repositories.id })
    .from(repositories)
    .where(eq(repositories.id, id))
    .limit(1);
  if (!row) throw new ApiError(422, `Unknown repository id(s): ${id}`);
}

async function resolveRepository(
  executor: Executor,
  url: string,
  explicitRepositoryId: number | undefined,
): Promise<{ id: number; githubFullName: string | null }> {
  if (explicitRepositoryId !== undefined) {
    const [row] = await executor
      .select({ id: repositories.id, githubFullName: repositories.githubFullName })
      .from(repositories)
      .where(eq(repositories.id, explicitRepositoryId))
      .limit(1);
    if (!row) throw new ApiError(422, `Unknown repository id(s): ${explicitRepositoryId}`);
    return row;
  }
  const ownerRepo = parseGithubPullRequestUrl(url) ?? parseGithubOwnerRepo(url);
  if (ownerRepo) {
    const fullName = `${ownerRepo.owner}/${ownerRepo.repo}`;
    const [row] = await executor
      .select({ id: repositories.id, githubFullName: repositories.githubFullName })
      .from(repositories)
      .where(sql`lower(${repositories.githubFullName}) = ${fullName.toLowerCase()}`)
      .limit(1);
    if (row) return row;
    throw new ApiError(
      422,
      `Repository ${fullName} is not registered — register the repository first or pass repositoryId`,
    );
  }
  throw new ApiError(
    422,
    `Cannot resolve a repository for this URL — register the repository first or pass repositoryId`,
  );
}

type PullRequestValues = typeof pullRequests.$inferInsert;

/**
 * Inserts the PR row, or returns the existing row for
 * `(repository_id, number)` without overwriting it — a manual re-link must
 * never clobber fields a webhook sync already filled in. Rows without a
 * number have no natural key, so every call inserts a new row.
 */
async function insertPrForLink(executor: Executor, values: PullRequestValues): Promise<PullRequestRow> {
  if (values.number === null || values.number === undefined) {
    const [inserted] = await executor.insert(pullRequests).values(values).returning();
    return inserted;
  }
  const [inserted] = await executor
    .insert(pullRequests)
    .values(values)
    .onConflictDoNothing({
      target: [pullRequests.repositoryId, pullRequests.number],
      where: sql`${pullRequests.number} IS NOT NULL`,
    })
    .returning();
  if (inserted) return inserted;
  const [existing] = await executor
    .select()
    .from(pullRequests)
    .where(
      and(
        eq(pullRequests.repositoryId, values.repositoryId),
        eq(pullRequests.number, values.number),
      ),
    )
    .limit(1);
  return existing;
}

export interface LinkPullRequestByRepoNumberInput {
  issueId: number;
  repositoryId: number;
  /** Pull-request number in that repository — the only match key. */
  number: number;
  url: string;
  actorKind?: AuthorKind;
  actor?: AgentTokenActor;
}

/**
 * Transaction-taking PR association by repository + number (4A): inserts
 * the PR row or returns the existing `(repository_id, number)` row
 * untouched — observed merged state and webhook-filled fields are never
 * clobbered by a re-link — then links it to the issue. Callers run this
 * inside their own transaction; it performs no network I/O (GitHub
 * enrichment stays outside, on the manual-link path only), and titles
 * play no part in matching.
 */
export async function linkPullRequestByRepoNumberTx(
  executor: Executor,
  input: LinkPullRequestByRepoNumberInput,
): Promise<PullRequestRow> {
  const pr = await insertPrForLink(executor, {
    repositoryId: input.repositoryId,
    number: input.number,
    title: null,
    url: input.url,
    state: 'open',
    branch: null,
    authorLogin: null,
  });
  // No context bump here: the transaction-owning caller bumps once for
  // its whole operation (submission bumps for delivery + links alike).
  await linkIssueToPr(executor, input.issueId, pr, input.actor, input.actorKind ?? 'agent');
  return pr;
}

async function linkIssueToPr(
  executor: Executor,
  issueId: number,
  pr: PullRequestRow,
  actor: AgentTokenActor | undefined,
  actorKind: AuthorKind,
): Promise<boolean> {
  const [link] = await executor
    .insert(issuePullRequests)
    .values({ issueId, pullRequestId: pr.id })
    .onConflictDoNothing()
    .returning();
  if (link) {
    await executor.insert(activities).values({
      issueId,
      kind: 'pr_linked',
      actorKind,
      payload: { pullRequestId: pr.id, url: pr.url, ...agentTokenAttribution(actor) },
    });
    return true;
  }
  return false;
}

export function createPullRequestsService(
  db: Db,
  deps?: PullRequestsServiceDeps,
): PullRequestsService {
  // Enrichment is best-effort: a fetch/upsert failure leaves the manual row
  // untouched and never fails the link. A fetched `merged` state is stored
  // as-is; applying the merge rule is the webhook's job, so manual linking
  // must not call applyPullRequestMerged here. `upsertGithubPullRequest`
  // also makes `merged` sticky, so a fetch that raced the merge (fetched
  // `open`, upserted after the webhook stored `merged`) cannot downgrade
  // the stored row — late enrichment is ignored exactly like a late
  // open/synchronize delivery.
  async function enrichFromGithub(
    pr: PullRequestRow,
    githubFullName: string | null,
    number: number | null,
  ): Promise<PullRequestRow> {
    const githubClient = deps?.githubClient;
    if (!githubClient || !githubFullName || number === null) return pr;
    try {
      const fetched = await githubClient.getPullRequest(githubFullName, number);
      return await upsertGithubPullRequest({
        repositoryId: pr.repositoryId,
        number,
        title: fetched.title,
        url: pr.url,
        state: fetched.state,
        branch: fetched.branch,
        authorLogin: fetched.authorLogin,
      });
    } catch {
      return pr;
    }
  }

  async function linkPullRequestByUrl(
    issueKey: string,
    input: LinkPullRequestByUrlInput,
    actor?: AgentTokenActor,
  ): Promise<PullRequest> {
    const parsed = linkPullRequestByUrlRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const { url, repositoryId } = parsed.data;
    // Raw input, not `parsed.data`: the request schema strips `actorKind`.
    const actorKind: AuthorKind = input.actorKind ?? (actor !== undefined ? 'agent' : 'user');
    try {
      new URL(url);
    } catch {
      throw new ApiError(400, `Invalid URL: ${url}`);
    }
    const github = parseGithubPullRequestUrl(url);

    const { pr, githubFullName } = await db.transaction(async (tx) => {
      const issue = await findIssueByKey(tx, issueKey);
      // Project lock first (5B): the link and its context bump commit
      // atomically against `get_work_context` snapshots.
      await lockProjectRow(tx, issue.projectId);
      const resolved = await resolveRepository(tx, url, repositoryId);
      const pr = await insertPrForLink(tx, {
        repositoryId: resolved.id,
        number: github?.number ?? null,
        title: null,
        url,
        state: 'open',
        branch: null,
        authorLogin: null,
      });
      const linked = await linkIssueToPr(tx, issue.id, pr, actor, actorKind);
      if (linked) await bumpContext(tx, issue.id);
      return { pr, githubFullName: resolved.githubFullName };
    });

    return enrichFromGithub(pr, githubFullName, github?.number ?? null);
  }

  async function linkPullRequest(
    issueKey: string,
    prInput: LinkPullRequestInput,
  ): Promise<PullRequest> {
    const parsed = linkPullRequestSchema.safeParse(prInput);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;
    const actorKind: AuthorKind = prInput.actorKind ?? 'user';

    return db.transaction(async (tx) => {
      const issue = await findIssueByKey(tx, issueKey);
      await lockProjectRow(tx, issue.projectId);
      await assertRepositoryExists(tx, data.repositoryId);
      const pr = await insertPrForLink(tx, {
        repositoryId: data.repositoryId,
        number: data.number ?? null,
        title: data.title ?? null,
        url: data.url,
        state: data.state,
        branch: data.branch ?? null,
        authorLogin: data.authorLogin ?? null,
      });
      const linked = await linkIssueToPr(tx, issue.id, pr, undefined, actorKind);
      if (linked) await bumpContext(tx, issue.id);
      return pr;
    });
  }

  async function upsertGithubPullRequest(
    prInput: UpsertGithubPullRequestInput,
  ): Promise<PullRequest> {
    const parsed = upsertGithubPullRequestSchema.safeParse(prInput);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    const data = parsed.data;

    let attempt = 0;
    while (true) {
      try {
        return await db.transaction(async (tx) => {
          await assertRepositoryExists(tx, data.repositoryId);
          const values: PullRequestValues = {
            repositoryId: data.repositoryId,
            number: data.number,
            title: data.title ?? null,
            url: data.url,
            state: data.state,
            branch: data.branch ?? null,
            authorLogin: data.authorLogin ?? null,
          };
          // Lock order (Fix B I1): linked project rows ascending
          // FIRST, then the PR row. Project-first writers (submission
          // artifact binding, manual links) hold their project lock
          // while their FK inserts take FOR KEY SHARE on the PR row;
          // taking the PR row FOR UPDATE first and the project locks
          // after would invert that order and deadlock. The linked
          // set is discovered with plain reads before locking and
          // re-verified under the PR lock below; a link committed in
          // a not-yet-locked project during the wait rolls back and
          // retries with the grown set. A brand-new PR has no links
          // yet, so the peek finds nothing to lock.
          const [peek] = await tx
            .select({ id: pullRequests.id })
            .from(pullRequests)
            .where(
              and(
                eq(pullRequests.repositoryId, data.repositoryId),
                eq(pullRequests.number, data.number),
              ),
            )
            .limit(1);
          const peekedProjectIds = peek ? await loadLinkedProjectIds(tx, peek.id) : [];
          await lockProjectRows(tx, peekedProjectIds);
          // Insert-do-nothing first so a concurrent first delivery of the same
          // PR resolves through the unique index instead of racing the update
          // below; the conflict branch then re-reads the row under lock.
          const [inserted] = await tx
            .insert(pullRequests)
            .values(values)
            .onConflictDoNothing({
              target: [pullRequests.repositoryId, pullRequests.number],
              where: sql`${pullRequests.number} IS NOT NULL`,
            })
            .returning();
          if (inserted) return inserted;

          const [existing] = await tx
            .select()
            .from(pullRequests)
            .where(
              and(
                eq(pullRequests.repositoryId, data.repositoryId),
                eq(pullRequests.number, data.number),
              ),
            )
            .for('update')
            .limit(1);
          if (!existing) throw new ApiError(404, `Pull request ${data.number} not found`);
          // Re-verify the linked-project set under the locks just
          // taken: a link that committed in a new project while this
          // transaction waited on its peeked projects is not covered
          // by those locks, so roll back and retry locking the grown
          // set (still before the PR row) instead of chasing it while
          // holding the PR lock.
          const currentProjectIds = await loadLinkedProjectIds(tx, existing.id);
          if (!sameProjectIds(currentProjectIds, peekedProjectIds)) {
            throw new LinkedProjectsChanged();
          }
          // `merged` is terminal for a GitHub PR: it can never legitimately
          // return to open/closed. A non-merged payload arriving after the
          // merge was stored is therefore stale by definition — a late
          // open/synchronize delivery, or late enrichment fetched before the
          // merge landed — and is ignored wholesale, leaving the stored row
          // untouched. A merged redelivery still updates the row, which is
          // what keeps sequential replay recovery between upsert and apply
          // working.
          if (existing.state === 'merged' && data.state !== 'merged') return existing;
          const stateChanged = existing.state !== data.state;
          // Prompt-rendered PR fields (gate I-1): the managed prompt line
          // is `PR [<state>] <url> branch: <branch>`, so any change to
          // state, url, or branch is context-visible. Title and author
          // are not rendered and never bump (5B boundary preserved).
          const renderedChanged =
            stateChanged ||
            existing.url !== data.url ||
            existing.branch !== (data.branch ?? null);
          const [updated] = await tx
            .update(pullRequests)
            .set({
              title: data.title ?? null,
              url: data.url,
              state: data.state,
              branch: data.branch ?? null,
              authorLogin: data.authorLogin ?? null,
            })
            .where(eq(pullRequests.id, existing.id))
            .returning();
          // PR rendered fields are context-visible (5B, gate I-1): any
          // rendered change advances every linked managed issue's
          // contextVersion in this transaction. The linked project
          // rows were locked ascending BEFORE the PR row above and
          // re-verified unchanged, so the bumps below run under the
          // already-held locks — the same canonical order
          // `applyPullRequestMerged` takes. A move to `merged` is NOT
          // bumped here: the merge application below owns that single
          // bump for eligible AND mention-only issues alike, so the pair
          // stays exactly +1 per issue per webhook application.
          if (renderedChanged && data.state !== 'merged') {
            const linked = await tx
              .select({ issueId: issuePullRequests.issueId, projectId: issues.projectId })
              .from(issuePullRequests)
              .innerJoin(issues, eq(issues.id, issuePullRequests.issueId))
              .where(eq(issuePullRequests.pullRequestId, existing.id));
            for (const linkedIssueId of [...new Set(linked.map((row) => row.issueId))].sort(
              (a, b) => a - b,
            )) {
              await bumpContext(tx, linkedIssueId);
            }
          }
          return updated;
        });
      } catch (err) {
        if (!(err instanceof LinkedProjectsChanged)) throw err;
        attempt += 1;
        if (attempt >= MAX_LINKED_PROJECT_RETRIES) {
          throw new ApiError(409, 'pull request linked projects changed concurrently; retry');
        }
      }
    }
  }

  async function applyPullRequestMerged(
    pullRequestId: number,
    transitionIssueKeys?: string[],
  ): Promise<void> {
    const transitionKeySet =
      transitionIssueKeys === undefined
        ? null
        : new Set(transitionIssueKeys.map((key) => normalizeKey(key)));
    let linkedIssueIds: number[];
    let attempt = 0;
    while (true) {
      try {
        linkedIssueIds = await db.transaction(async (tx) => {
          // Lock order (Fix B I1): linked project rows ascending
          // FIRST, then the stored PR row, verified under its lock.
          // Project-first writers (submission artifact binding,
          // manual links) hold their project lock while their FK
          // inserts take FOR KEY SHARE on the PR row; locking the PR
          // row first and the projects after would invert that order
          // and deadlock against them. The linked set is discovered
          // with a plain read before locking and re-verified under
          // the PR lock below; a link that committed in a new project
          // during the wait rolls back and retries with the grown
          // set. The PR lock still serializes concurrent identical
          // deliveries for the whole per-(issue, PR) check/insert
          // below: the second delivery waits on the project/PR locks,
          // then sees the first delivery's committed `pr_merged`
          // activity, skips every pair, and returns no applied ids —
          // so it cannot create a second merge activity, refire
          // automations, or produce a second Inbox merge derived
          // from one.
          const peekedProjectIds = await loadLinkedProjectIds(tx, pullRequestId);
          await lockProjectRows(tx, peekedProjectIds);
          const [pr] = await tx
            .select()
            .from(pullRequests)
            .where(eq(pullRequests.id, pullRequestId))
            .for('update')
            .limit(1);
          if (!pr) throw new ApiError(404, `Pull request ${pullRequestId} not found`);
          if (pr.state !== 'merged') return [];

          const linked = await tx
            .select({ issue: issues, onPrMerged: projects.onPrMerged })
            .from(issuePullRequests)
            .innerJoin(issues, eq(issuePullRequests.issueId, issues.id))
            .innerJoin(projects, eq(projects.id, issues.projectId))
            .where(eq(issuePullRequests.pullRequestId, pullRequestId))
            .orderBy(asc(issues.id));

          // Re-verify the linked-project set under the locks just
          // taken (peeked above, before the PR row): a link that
          // committed in a new project while this transaction waited
          // is not covered by those locks, so roll back and retry
          // locking the grown set instead of chasing it while holding
          // the PR lock. Project locks (ascending, already held)
          // precede every issue row: a merge that completes a
          // sub-issue rolls its parent up inside this transaction,
          // and that hierarchy must serialize with competing
          // completions.
          const currentProjectIds = [
            ...new Set(linked.map((row) => row.issue.projectId)),
          ].sort((a, b) => a - b);
          if (!sameProjectIds(currentProjectIds, peekedProjectIds)) {
            throw new LinkedProjectsChanged();
          }

          const appliedIssueIds: number[] = [];
          for (const linkedRow of linked) {
            // Re-read under lock: the joined row above predates the
            // issue lock, and the merge rule must apply to current state.
            const issue = await lockIssueRow(tx, linkedRow.issue.id);
            const [projectRow] = await tx
              .select({
                onPrMerged: projects.onPrMerged,
                executionMode: projects.executionMode,
              })
              .from(projects)
              .where(eq(projects.id, issue.projectId))
              .limit(1);
            const onPrMerged = projectRow?.onPrMerged ?? linkedRow.onPrMerged;
            // Managed merges are observations only until 4B (2B): record the
            // pr_merged fact below, but never move the issue on the legacy
            // onPrMerged rule — submission, not the webhook, moves managed
            // work to review.
            const managed = projectRow !== undefined && projectRow.executionMode !== 'legacy';
            if (transitionKeySet !== null && !transitionKeySet.has(issue.key.toUpperCase())) {
              // Mention-only link (gate I-1): the merged state is a
              // rendered fact in this issue's managed context, so its
              // version advances exactly once for this application —
              // WITHOUT a `pr_merged` activity or any status change
              // (1E activity semantics unchanged; the helper no-ops for
              // legacy issues). Eligible issues bump through their own
              // path below, never both: one linked row per issue here.
              // Mention-only rows carry no `pr_merged` marker by design,
              // so a redelivered application re-advances the version —
              // a version-only effect with no activity/status consequence.
              await bumpContext(tx, issue.id);
              continue;
            }
            // Idempotent per (issue, pullRequestId): a prior application (e.g.
            // a redelivered webhook after a crash between upsert and apply)
            // already recorded `pr_merged` for this PR — skip it.
            const [alreadyApplied] = await tx
              .select({ id: activities.id })
              .from(activities)
              .where(
                and(
                  eq(activities.issueId, issue.id),
                  eq(activities.kind, 'pr_merged'),
                  sql`${activities.payload}->>'pullRequestId' = ${String(pr.id)}`,
                ),
              )
              .limit(1);
            if (alreadyApplied) continue;
            // Terminal issues are never touched — no move, no activity.
            if (issue.status === 'done' || issue.status === 'cancelled') continue;
            // TB-12: `none` means "do not change status on merge", not "pretend
            // the merge never happened". A non-terminal eligible issue under
            // `none` gets no status move (target is null) but still records
            // exactly one `pr_merged` activity below, so inbox/insights
            // consumers can see the merge.
            const target = managed ? null : targetStatusOnPrMerged(issue.status, onPrMerged);
            if (target !== null && issue.status !== target) {
              // Through the shared helper, so the move records the same
              // {from,to} status_changed Insights derives durations from,
              // clears any claim lease, and withdraws an open question when
              // a merged-while-blocked issue leaves blocked. The pr_merged
              // payload below is unchanged.
              await transitionIssue(tx, issue, {
                actor: { kind: null },
                cause: 'pr_merge',
                toStatus: target,
                at: new Date(),
              });
            }
            await tx.insert(activities).values({
              issueId: issue.id,
              kind: 'pr_merged',
              actorKind: 'github',
              payload: { pullRequestId: pr.id, url: pr.url },
            });
            // Merge sync is a context-visible writer (5B): the recorded
            // merge advances the version in this transaction (no-op for
            // legacy issues). Redeliveries skip above as already applied,
            // so the bump fires exactly once per (issue, PR).
            await bumpContext(tx, issue.id);
            appliedIssueIds.push(issue.id);
            // TB-3: a merged PR can move a sub-issue to a terminal state, which
            // may complete its parent exactly like a REST/MCP status change.
            await maybeCompleteParent(tx, issue.parentId);
          }
          return appliedIssueIds;
        });
        break;
      } catch (err) {
        if (!(err instanceof LinkedProjectsChanged)) throw err;
        attempt += 1;
        if (attempt >= MAX_LINKED_PROJECT_RETRIES) {
          throw new ApiError(409, 'pull request linked projects changed concurrently; retry');
        }
      }
    }

    // Precedence (TB-4): the per-project `onPrMerged` rule above commits
    // first; `pr_merged` automations then evaluate on the resulting
    // state, so the final status is deterministic. The engine is
    // idempotent per (issue, rule, PR), so a redelivery does not refire.
    // Failure mode: an automation failure here is logged and swallowed —
    // it must never fail the merge application or the webhook delivery
    // that triggered it (the webhook's normal response is preserved).
    const automations = createAutomationsService(db);
    for (const issueId of linkedIssueIds) {
      try {
        await automations.runForEvent({ type: 'pr_merged', issueId, pullRequestId });
      } catch (err) {
        console.error(
          `Automation evaluation failed for issue ${issueId} on PR merge`,
          err,
        );
      }
    }
  }

  async function recordVerifiedMergeObservation(
    input: RecordMergeObservationInput,
  ): Promise<PullRequestMergeObservation | null> {
    // Normalize to the canonical lowercase form the check constraint
    // requires; matching later is case-insensitive on both sides.
    const headSha = input.headSha?.trim().toLowerCase() ?? '';
    if (!/^[0-9a-f]{40}$/.test(headSha)) return null;
    const [inserted] = await db
      .insert(pullRequestMergeObservations)
      .values({
        pullRequestId: input.pullRequestId,
        headSha,
        observedAt: input.observedAt ?? new Date(),
      })
      .onConflictDoNothing({ target: pullRequestMergeObservations.pullRequestId })
      .returning();
    if (inserted) return inserted;
    // First observation wins: a redelivery returns the stored row with
    // its original observedAt and head, never an overwrite.
    const [existing] = await db
      .select()
      .from(pullRequestMergeObservations)
      .where(eq(pullRequestMergeObservations.pullRequestId, input.pullRequestId))
      .limit(1);
    return existing ?? null;
  }

  async function recordMergeCommitSha(
    pullRequestId: number,
    mergeCommitSha: string | null,
  ): Promise<void> {
    const sha = mergeCommitSha?.trim().toLowerCase() ?? '';
    if (!/^[0-9a-f]{40}$/.test(sha)) return;
    await db
      .update(pullRequests)
      .set({ mergeCommitSha: sha })
      .where(and(eq(pullRequests.id, pullRequestId), sql`${pullRequests.mergeCommitSha} IS NULL`));
  }

  return {
    linkPullRequestByUrl,
    linkPullRequest,
    upsertGithubPullRequest,
    applyPullRequestMerged,
    recordVerifiedMergeObservation,
    recordMergeCommitSha,
  };
}
