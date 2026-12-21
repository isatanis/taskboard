import { generateKeyPairSync } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { createGitHubAppClient } from '../../src/server/github/client.js';
import {
  buildReviewPayload,
  renderReviewSummaryComment,
} from '../../src/server/services/reviewPublishing.js';
import { reviewVerdictDocumentSchema } from '../../src/shared/contracts.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const config = { appId: '123', privateKeyPem };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function makeFetch(reviewResponses: Array<() => Response>) {
  const reviewBodies: Array<Record<string, unknown>> = [];
  const fetchFn = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url.endsWith('/app/installations/42/access_tokens')) {
      return jsonResponse({
        token: 'installation-token-42',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    if (url.endsWith('/repos/octo/hello/installation')) return jsonResponse({ id: 42 });
    if (method === 'POST' && url.endsWith('/repos/octo/hello/pulls/5/reviews')) {
      reviewBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const next = reviewResponses.shift();
      return next ? next() : jsonResponse({ message: 'unexpected' }, 500);
    }
    return jsonResponse({ message: 'Not Found' }, 404);
  });
  return { fetchFn, reviewBodies };
}

const input = {
  commitId: 'a'.repeat(40),
  event: 'REQUEST_CHANGES' as const,
  body: 'Header',
  comments: [{ path: 'src/a.ts', line: 7, body: 'Null deref' }],
};

describe('GitHubAppClient.createPullRequestReview', () => {
  it('posts the review with inline comments and returns id and url', async () => {
    const { fetchFn, reviewBodies } = makeFetch([
      () => jsonResponse({ id: 4_000_000_001, html_url: 'https://github.com/octo/hello/pull/5#r1' }),
    ]);
    const client = createGitHubAppClient(config, fetchFn);

    await expect(client.createPullRequestReview('octo/hello', 5, input)).resolves.toEqual({
      id: 4_000_000_001,
      htmlUrl: 'https://github.com/octo/hello/pull/5#r1',
    });
    expect(reviewBodies).toHaveLength(1);
    expect(reviewBodies[0]).toMatchObject({
      commit_id: input.commitId,
      event: 'REQUEST_CHANGES',
      body: 'Header',
      comments: [{ path: 'src/a.ts', line: 7, side: 'RIGHT', body: 'Null deref' }],
    });
  });

  it('retries once without inline comments on 422 and renders them into the body', async () => {
    const { fetchFn, reviewBodies } = makeFetch([
      () => jsonResponse({ message: 'Unprocessable Entity' }, 422),
      () => jsonResponse({ id: 9, html_url: 'https://github.com/octo/hello/pull/5#r9' }),
    ]);
    const client = createGitHubAppClient(config, fetchFn);

    const result = await client.createPullRequestReview('octo/hello', 5, input);
    expect(result.id).toBe(9);
    expect(reviewBodies).toHaveLength(2);
    expect(reviewBodies[1]).not.toHaveProperty('comments');
    expect(String(reviewBodies[1]?.body)).toContain('`src/a.ts:7` Null deref');
  });

  it('does not retry a 422 that carried no inline comments, nor other failures', async () => {
    const noComments = makeFetch([() => jsonResponse({ message: 'bad' }, 422)]);
    await expect(
      createGitHubAppClient(config, noComments.fetchFn).createPullRequestReview('octo/hello', 5, {
        ...input,
        comments: [],
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(noComments.reviewBodies).toHaveLength(1);

    const serverError = makeFetch([() => jsonResponse({ message: 'boom' }, 500)]);
    await expect(
      createGitHubAppClient(config, serverError.fetchFn).createPullRequestReview(
        'octo/hello',
        5,
        input,
      ),
    ).rejects.toMatchObject({ status: 500 });
    expect(serverError.reviewBodies).toHaveLength(1);
  });

  it('is a typed 503 on an unconfigured client', async () => {
    await expect(
      createGitHubAppClient(null).createPullRequestReview('octo/hello', 5, input),
    ).rejects.toMatchObject({ status: 503 });
  });
});

describe('review payload rendering', () => {
  it('maps verdicts to events and splits findings into inline comments and body lines', () => {
    const changes = buildReviewPayload({
      issueKey: 'IS-7',
      verdict: 'changes_requested',
      summary: 'Two problems.',
      findings: [
        { path: 'src/a.ts', line: 3, criterionId: 'c1', message: 'Inline one' },
        { path: 'src/b.ts', message: 'No line' },
        { criterionId: 'c2', message: 'Criterion only' },
      ],
    });
    expect(changes.event).toBe('REQUEST_CHANGES');
    expect(changes.comments).toEqual([{ path: 'src/a.ts', line: 3, body: '[c1] Inline one' }]);
    expect(changes.body).toContain('IS-7');
    expect(changes.body).toContain('changes_requested');
    expect(changes.body).toContain('- src/b.ts: No line');
    expect(changes.body).toContain('- [c2]: Criterion only');
    expect(changes.body).not.toContain('Inline one');

    expect(buildReviewPayload({ issueKey: 'IS-7', verdict: 'pass', summary: 's', findings: [] }).event).toBe(
      'APPROVE',
    );
    expect(
      buildReviewPayload({ issueKey: 'IS-7', verdict: 'inconclusive', summary: 's', findings: [] }).event,
    ).toBe('COMMENT');
  });

  it('keeps the Taskboard summary comment short and findings-free', () => {
    const comment = renderReviewSummaryComment({
      verdict: 'changes_requested',
      deliveryId: 4,
      findingCount: 2,
      summary: `${'x'.repeat(500)}`,
      pullRequestUrls: ['https://github.com/octo/hello/pull/5'],
    });
    expect(comment.length).toBeLessThan(400);
    expect(comment).toContain('2 finding(s)');
    expect(comment).toContain('https://github.com/octo/hello/pull/5');
  });
});

describe('verdict finding line', () => {
  it('accepts an optional positive integer line and rejects others', () => {
    const doc = (line: unknown) =>
      reviewVerdictDocumentSchema.safeParse({
        verdict: 'changes_requested',
        summary: 's',
        findings: [{ path: 'a.ts', line, message: 'm' }],
      });
    expect(doc(12).success).toBe(true);
    expect(doc(undefined).success).toBe(true);
    expect(doc(0).success).toBe(false);
    expect(doc(1.5).success).toBe(false);
  });
});
