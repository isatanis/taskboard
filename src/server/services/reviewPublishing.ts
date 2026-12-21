import { and, desc, eq, gte, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  deliveryArtifacts,
  issues,
  pullRequests,
  repositories,
  reviewRequests,
} from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import type {
  GitHubAppClient,
  GitHubReviewComment,
  GitHubReviewEvent,
} from '../github/client.js';
import type { ReviewFinding, ReviewVerdict } from '../../shared/contracts.js';

type Executor = Pick<Db, 'select'>;

/** Reconcile retries only recently decided reviews, never historic ones. */
export const REVIEW_RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const REVIEW_RETRY_BATCH_LIMIT = 25;

const SUMMARY_COMMENT_CHARS = 200;
const REVIEW_BODY_CHARS = 60_000;

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function findingLabel(finding: ReviewFinding): string {
  const location =
    finding.path !== undefined
      ? finding.line !== undefined
        ? `${finding.path}:${String(finding.line)}`
        : finding.path
      : null;
  return [
    finding.criterionId !== undefined ? `[${finding.criterionId}]` : null,
    location,
  ]
    .filter((part): part is string => part !== null)
    .join(' ');
}

/**
 * The single visible Taskboard comment for a decided review. The findings
 * themselves live on GitHub (and in the repair order's context), not here.
 */
export function renderReviewSummaryComment(args: {
  verdict: ReviewVerdict;
  deliveryId: number;
  findingCount: number;
  summary: string;
  pullRequestUrls: string[];
}): string {
  const lines = [
    `Independent review (delivery #${String(args.deliveryId)}): ${args.verdict}, ${String(args.findingCount)} finding(s).`,
    truncate(oneLine(args.summary), SUMMARY_COMMENT_CHARS),
  ];
  if (args.pullRequestUrls.length > 0) {
    lines.push(`Review posted on GitHub: ${args.pullRequestUrls.join(', ')}`);
  }
  return lines.join('\n');
}

export interface ReviewPayload {
  event: GitHubReviewEvent;
  body: string;
  comments: GitHubReviewComment[];
}

export function buildReviewPayload(args: {
  issueKey: string;
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
}): ReviewPayload {
  const event: GitHubReviewEvent =
    args.verdict === 'pass'
      ? 'APPROVE'
      : args.verdict === 'changes_requested'
        ? 'REQUEST_CHANGES'
        : 'COMMENT';
  const comments: GitHubReviewComment[] = [];
  const bodyFindings: string[] = [];
  for (const finding of args.findings) {
    if (finding.path !== undefined && finding.line !== undefined) {
      comments.push({
        path: finding.path,
        line: finding.line,
        body:
          finding.criterionId !== undefined
            ? `[${finding.criterionId}] ${finding.message}`
            : finding.message,
      });
    } else {
      const label = findingLabel(finding);
      bodyFindings.push(label === '' ? `- ${finding.message}` : `- ${label}: ${finding.message}`);
    }
  }
  const lines = [`**Taskboard independent review of ${args.issueKey}: ${args.verdict}**`, '', args.summary];
  if (bodyFindings.length > 0) lines.push('', 'Findings:', ...bodyFindings);
  if (comments.length > 0) {
    lines.push('', `${String(comments.length)} finding(s) are attached inline.`);
  }
  return { event, body: truncate(lines.join('\n'), REVIEW_BODY_CHARS), comments };
}

interface PublishTarget {
  fullName: string;
  number: number;
  headSha: string;
}

async function loadTargets(
  executor: Executor,
  deliveryId: number,
): Promise<PublishTarget[]> {
  const rows = await executor
    .select({
      fullName: repositories.githubFullName,
      number: pullRequests.number,
      state: pullRequests.state,
      headSha: deliveryArtifacts.headSha,
    })
    .from(deliveryArtifacts)
    .innerJoin(pullRequests, eq(pullRequests.id, deliveryArtifacts.pullRequestId))
    .innerJoin(repositories, eq(repositories.id, pullRequests.repositoryId))
    .where(and(eq(deliveryArtifacts.deliveryId, deliveryId), eq(deliveryArtifacts.kind, 'pr')))
    .orderBy(deliveryArtifacts.id);
  const targets: PublishTarget[] = [];
  for (const row of rows) {
    // A merged or closed PR cannot take a useful review.
    if (row.fullName === null || row.number === null || row.headSha === null) continue;
    if (row.state !== 'open') continue;
    targets.push({ fullName: row.fullName, number: row.number, headSha: row.headSha });
  }
  return targets;
}

export type PublishOutcome = 'posted' | 'skipped' | 'failed';

export interface ReviewPublishingServiceDeps {
  githubClient?: Pick<GitHubAppClient, 'createPullRequestReview'> | null;
  now?: () => Date;
}

export interface ReviewPublishingService {
  /**
   * Post one decided review to GitHub, once. Never throws: a missing
   * client, a missing PR target or a GitHub failure leaves the recorded
   * verdict untouched and the review retryable.
   */
  publish(reviewRequestId: number): Promise<PublishOutcome>;
  /** Bounded retry of recently decided, still unposted reviews of a project. */
  publishPendingForProject(
    projectId: number,
    limit?: number,
  ): Promise<{ scanned: number; posted: number }>;
}

export function createReviewPublishingService(
  db: Db,
  deps?: ReviewPublishingServiceDeps,
): ReviewPublishingService {
  const client = deps?.githubClient ?? null;
  const now = deps?.now ?? (() => new Date());
  // One post per review request per process at a time; the IS NULL guard
  // below covers the sequential replay case.
  const inFlight = new Set<number>();

  async function publish(reviewRequestId: number): Promise<PublishOutcome> {
    if (client === null || inFlight.has(reviewRequestId)) return 'skipped';
    inFlight.add(reviewRequestId);
    try {
      const [row] = await db
        .select({
          id: reviewRequests.id,
          state: reviewRequests.state,
          verdict: reviewRequests.verdict,
          summary: reviewRequests.summary,
          findings: reviewRequests.findings,
          deliveryId: reviewRequests.deliveryId,
          githubReviewId: reviewRequests.githubReviewId,
          sourceKey: issues.key,
        })
        .from(reviewRequests)
        .innerJoin(issues, eq(issues.id, reviewRequests.sourceIssueId))
        .where(eq(reviewRequests.id, reviewRequestId))
        .limit(1);
      if (
        !row ||
        row.state !== 'decided' ||
        row.verdict === null ||
        row.githubReviewId !== null
      ) {
        return 'skipped';
      }
      const targets = await loadTargets(db, row.deliveryId);
      if (targets.length === 0) return 'skipped';

      const payload = buildReviewPayload({
        issueKey: row.sourceKey,
        verdict: row.verdict,
        summary: row.summary ?? '',
        findings: row.findings,
      });
      let first: { id: number; htmlUrl: string } | null = null;
      for (const target of targets) {
        try {
          const posted = await client.createPullRequestReview(
            target.fullName,
            target.number,
            { commitId: target.headSha, ...payload },
          );
          first ??= posted;
        } catch (err) {
          // An unconfigured App is a normal deployment, not an error.
          if (err instanceof ApiError && err.status === 503) return 'skipped';
          const detail = err instanceof Error ? err.message : String(err);
          console.error(
            `GitHub review post failed for review request ${String(row.id)} (${target.fullName}#${String(target.number)}): ${detail.slice(0, 300)}`,
          );
        }
      }
      if (first === null) return 'failed';
      await db
        .update(reviewRequests)
        .set({ githubReviewId: first.id, githubReviewUrl: first.htmlUrl, updatedAt: now() })
        .where(
          and(eq(reviewRequests.id, row.id), isNull(reviewRequests.githubReviewId)),
        );
      return 'posted';
    } catch (err) {
      console.error(
        `Review publishing failed for review request ${String(reviewRequestId)}`,
        err instanceof Error ? err.message.slice(0, 300) : err,
      );
      return 'failed';
    } finally {
      inFlight.delete(reviewRequestId);
    }
  }

  async function publishPendingForProject(
    projectId: number,
    limit = REVIEW_RETRY_BATCH_LIMIT,
  ): Promise<{ scanned: number; posted: number }> {
    if (client === null) return { scanned: 0, posted: 0 };
    const effectiveLimit = Math.max(1, Math.min(limit, REVIEW_RETRY_BATCH_LIMIT));
    const since = new Date(now().getTime() - REVIEW_RETRY_WINDOW_MS);
    const rows = await db
      .select({ id: reviewRequests.id })
      .from(reviewRequests)
      .innerJoin(issues, eq(issues.id, reviewRequests.sourceIssueId))
      .where(
        and(
          eq(issues.projectId, projectId),
          eq(reviewRequests.state, 'decided'),
          isNull(reviewRequests.githubReviewId),
          gte(reviewRequests.decidedAt, since),
        ),
      )
      .orderBy(desc(reviewRequests.id))
      .limit(effectiveLimit);
    let posted = 0;
    for (const row of rows) {
      if ((await publish(row.id)) === 'posted') posted += 1;
    }
    return { scanned: rows.length, posted };
  }

  return { publish, publishPendingForProject };
}
