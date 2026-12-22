import { generateKeyPairSync } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { createGitHubAppClient } from '../../src/server/github/client.js';
import type {
  GitHubCheckRun,
  GitHubCombinedStatus,
} from '../../src/server/github/client.js';
import {
  CI_FAILURE_DETAIL_CHARS,
  MAX_CI_FAILURES,
  summarizeChecks,
} from '../../src/server/services/factoryMerge.js';

function run(over: Partial<GitHubCheckRun> = {}): GitHubCheckRun {
  return {
    name: 'build',
    status: 'completed',
    conclusion: 'success',
    outputTitle: null,
    outputSummary: null,
    ...over,
  };
}

function runs(list: GitHubCheckRun[], totalCount = list.length) {
  return { totalCount, runs: list };
}

const NO_STATUS: GitHubCombinedStatus = { state: 'pending', totalCount: 0, statuses: [] };

describe('summarizeChecks', () => {
  it('is not green for a commit without any check or status', () => {
    expect(summarizeChecks(runs([]), NO_STATUS)).toEqual({ state: 'none', failures: [] });
  });

  it('is not green when every run was skipped or neutral', () => {
    expect(
      summarizeChecks(
        runs([run({ conclusion: 'neutral' }), run({ conclusion: 'skipped' })]),
        NO_STATUS,
      ).state,
    ).toBe('none');
  });

  it('is green on a successful commit status alone', () => {
    expect(
      summarizeChecks(runs([]), { state: 'success', totalCount: 1, statuses: [] }).state,
    ).toBe('green');
  });

  it('is green when every run passed, was neutral or skipped and statuses succeeded', () => {
    const combined: GitHubCombinedStatus = {
      state: 'success',
      totalCount: 1,
      statuses: [{ context: 'ci/legacy', state: 'success', description: null }],
    };
    expect(
      summarizeChecks(
        runs([run(), run({ conclusion: 'neutral' }), run({ conclusion: 'skipped' })]),
        combined,
      ).state,
    ).toBe('green');
  });

  it('is pending while a run is queued or in progress, or when runs are truncated', () => {
    expect(
      summarizeChecks(runs([run(), run({ status: 'in_progress', conclusion: null })]), NO_STATUS)
        .state,
    ).toBe('pending');
    expect(summarizeChecks(runs([run({ status: 'queued', conclusion: null })]), NO_STATUS).state).toBe(
      'pending',
    );
    expect(summarizeChecks(runs([run()], 150), NO_STATUS).state).toBe('pending');
    expect(
      summarizeChecks(runs([run()]), { state: 'pending', totalCount: 1, statuses: [] }).state,
    ).toBe('pending');
  });

  it('is red with bounded failure details for failure and timed_out runs', () => {
    const long = 'x'.repeat(CI_FAILURE_DETAIL_CHARS * 2);
    const summary = summarizeChecks(
      runs([
        run({ name: 'unit', conclusion: 'failure', outputTitle: '3 tests failed', outputSummary: long }),
        run({ name: 'e2e', conclusion: 'timed_out' }),
      ]),
      NO_STATUS,
    );
    expect(summary.state).toBe('red');
    expect(summary.failures.map((f) => f.name)).toEqual(['unit', 'e2e']);
    expect(summary.failures[0]!.detail.startsWith('3 tests failed\n')).toBe(true);
    expect(summary.failures[0]!.detail.length).toBeLessThanOrEqual(CI_FAILURE_DETAIL_CHARS);
    expect(summary.failures[1]!.detail).toBe('e2e timed_out');
  });

  it('caps the number of failures', () => {
    const many = Array.from({ length: MAX_CI_FAILURES + 5 }, (_, i) =>
      run({ name: `job-${String(i)}`, conclusion: 'failure' }),
    );
    expect(summarizeChecks(runs(many), NO_STATUS).failures).toHaveLength(MAX_CI_FAILURES);
  });

  it('is red without repairable failures for cancelled or action_required runs', () => {
    expect(summarizeChecks(runs([run({ conclusion: 'cancelled' })]), NO_STATUS)).toEqual({
      state: 'red',
      failures: [],
    });
    expect(summarizeChecks(runs([run({ conclusion: 'action_required' })]), NO_STATUS).state).toBe(
      'red',
    );
  });

  it('prefers red over pending and reads failed commit statuses', () => {
    const summary = summarizeChecks(
      runs([run({ status: 'in_progress', conclusion: null })]),
      {
        state: 'failure',
        totalCount: 2,
        statuses: [
          { context: 'ci/legacy', state: 'failure', description: 'Build broke' },
          { context: 'ci/ok', state: 'success', description: null },
        ],
      },
    );
    expect(summary).toEqual({
      state: 'red',
      failures: [{ name: 'ci/legacy', detail: 'Build broke' }],
    });
  });
});

describe('GitHubAppClient merge and checks', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const config = {
    appId: '123',
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
  const sha = 'a'.repeat(40);

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }

  function makeFetch(mergeStatus = 200) {
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/app/installations/42/access_tokens')) {
        return json({
          token: 'installation-token-42',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      if (url.endsWith('/repos/octo/hello/installation')) return json({ id: 42 });
      if (method === 'PUT' && url.endsWith('/repos/octo/hello/pulls/5/merge')) {
        bodies.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return mergeStatus === 200
          ? json({ merged: true, sha: 'b'.repeat(40), message: 'ok' })
          : json({ message: 'Pull Request is not mergeable' }, mergeStatus);
      }
      if (url.includes(`/repos/octo/hello/commits/${sha}/check-runs`)) {
        return json({
          total_count: 1,
          check_runs: [
            {
              name: 'build',
              status: 'completed',
              conclusion: 'failure',
              output: { title: 'Compile error', summary: 'src/a.ts(3): bad' },
            },
          ],
        });
      }
      if (url.includes(`/repos/octo/hello/commits/${sha}/status`)) {
        return json({
          state: 'pending',
          total_count: 0,
          statuses: [],
        });
      }
      return json({ message: 'Not Found' }, 404);
    });
    return { fetchFn, bodies };
  }

  it('sends a squash merge guarded by the head sha', async () => {
    const { fetchFn, bodies } = makeFetch();
    const client = createGitHubAppClient(config, fetchFn);
    await expect(
      client.mergePullRequest('octo/hello', 5, { sha, method: 'squash' }),
    ).resolves.toEqual({ merged: true, sha: 'b'.repeat(40) });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.body).toMatchObject({ sha, merge_method: 'squash' });
  });

  it('surfaces merge refusals with their HTTP status', async () => {
    const { fetchFn } = makeFetch(405);
    const client = createGitHubAppClient(config, fetchFn);
    await expect(
      client.mergePullRequest('octo/hello', 5, { sha, method: 'squash' }),
    ).rejects.toMatchObject({ status: 405 });
  });

  it('maps check runs and the combined status', async () => {
    const { fetchFn } = makeFetch();
    const client = createGitHubAppClient(config, fetchFn);
    await expect(client.listCheckRuns('octo/hello', sha)).resolves.toEqual({
      totalCount: 1,
      runs: [
        {
          name: 'build',
          status: 'completed',
          conclusion: 'failure',
          outputTitle: 'Compile error',
          outputSummary: 'src/a.ts(3): bad',
        },
      ],
    });
    await expect(client.getCombinedStatus('octo/hello', sha)).resolves.toEqual({
      state: 'pending',
      totalCount: 0,
      statuses: [],
    });
  });

  it('an unconfigured client answers 503 for every new call', async () => {
    const client = createGitHubAppClient(null);
    await expect(client.listCheckRuns('octo/hello', sha)).rejects.toMatchObject({ status: 503 });
    await expect(client.getCombinedStatus('octo/hello', sha)).rejects.toMatchObject({ status: 503 });
    await expect(
      client.mergePullRequest('octo/hello', 5, { sha, method: 'squash' }),
    ).rejects.toMatchObject({ status: 503 });
  });
});
