import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_OUTCOME_BYTES,
  OutcomeError,
  buildOutcomeInstructions,
  parseOutcomeText,
  readBoundedStreamText,
  readOutcomeFile,
} from '../../runner/src/outcome.js';

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof OutcomeError) return err.code;
    throw err;
  }
  throw new Error('expected OutcomeError');
}

async function fileErrorCode(path: string, runId: number): Promise<string> {
  try {
    await readOutcomeFile(path, runId);
  } catch (err) {
    if (err instanceof OutcomeError) return err.code;
    throw err;
  }
  throw new Error('expected OutcomeError');
}

describe('parseOutcomeText', () => {
  it('maps a valid question document to camelCase internals', () => {
    const parsed = parseOutcomeText(
      JSON.stringify({
        run_id: 42,
        type: 'question',
        question_md: 'Which timezone?',
        options: ['UTC', 'Local'],
        recommended_default_md: 'UTC',
        handoff_md: 'Formatter committed; timezone unresolved.',
      }),
      42,
    );
    expect(parsed).toEqual({
      type: 'question',
      runId: 42,
      questionMd: 'Which timezone?',
      options: ['UTC', 'Local'],
      recommendedDefaultMd: 'UTC',
      handoffMd: 'Formatter committed; timezone unresolved.',
    });
  });

  it('maps a valid submission document (criterion_id/repository_id/head_sha)', () => {
    const parsed = parseOutcomeText(
      JSON.stringify({
        run_id: 42,
        type: 'submission',
        submission: {
          summary: 'Report ready',
          checks: [{ criterion_id: 'C1', result: 'pass', evidence: 'Compared both flows' }],
          artifacts: [
            {
              role: 'analysis',
              kind: 'report',
              value: 'Findings and decision',
            },
            {
              role: 'patch',
              kind: 'pr',
              value: 'owner/repo#7',
              repository_id: 7,
              head_sha: 'a'.repeat(40),
            },
          ],
        },
      }),
      42,
    );
    expect(parsed).toEqual({
      type: 'submission',
      runId: 42,
      submission: {
        summary: 'Report ready',
        checks: [{ criterionId: 'C1', result: 'pass', evidence: 'Compared both flows' }],
        artifacts: [
          { role: 'analysis', kind: 'report', value: 'Findings and decision' },
          {
            role: 'patch',
            kind: 'pr',
            value: 'owner/repo#7',
            repositoryId: 7,
            headSha: 'a'.repeat(40),
          },
        ],
      },
    });
  });

  it('rejects wrong run id, unknown type and unknown keys', () => {
    expect(
      errorCode(() =>
        parseOutcomeText(
          JSON.stringify({ run_id: 7, type: 'question', question_md: 'Q?', handoff_md: 'H' }),
          42,
        ),
      ),
    ).toBe('wrong_run_id');
    expect(
      errorCode(() => parseOutcomeText(JSON.stringify({ run_id: 42, type: 'done' }), 42)),
    ).toBe('malformed');
    expect(
      errorCode(() =>
        parseOutcomeText(
          JSON.stringify({
            run_id: 42,
            type: 'question',
            question_md: 'Q?',
            handoff_md: 'H',
            extra: true,
          }),
          42,
        ),
      ),
    ).toBe('malformed');
  });

  it('rejects malformed JSON, empty text and multiple documents', () => {
    expect(errorCode(() => parseOutcomeText('{nope', 42))).toBe('malformed');
    expect(errorCode(() => parseOutcomeText('  \n', 42))).toBe('malformed');
    const doc = JSON.stringify({ run_id: 42, type: 'question', question_md: 'Q?', handoff_md: 'H' });
    expect(errorCode(() => parseOutcomeText(`${doc}\n${doc}`, 42))).toBe('multiple_documents');
    expect(errorCode(() => parseOutcomeText(`${doc} trailing`, 42))).toBe('multiple_documents');
  });

  it('rejects oversized documents but accepts exactly 64 KiB', () => {
    const base = { run_id: 42, type: 'question', question_md: '', handoff_md: 'H' };
    const overhead = Buffer.byteLength(JSON.stringify(base), 'utf8');
    const exact = JSON.stringify({ ...base, question_md: 'x'.repeat(MAX_OUTCOME_BYTES - overhead) });
    expect(Buffer.byteLength(exact, 'utf8')).toBe(MAX_OUTCOME_BYTES);
    expect(parseOutcomeText(exact, 42).type).toBe('question');
    expect(errorCode(() => parseOutcomeText(`${exact}x`, 42))).toBe('oversized');
  });

  it('strictly validates question fields', () => {
    const q = (over: Record<string, unknown>) =>
      JSON.stringify({ run_id: 42, type: 'question', question_md: 'Q?', handoff_md: 'H', ...over });
    expect(errorCode(() => parseOutcomeText(q({ handoff_md: undefined }), 42))).toBe('malformed');
    expect(errorCode(() => parseOutcomeText(q({ question_md: '  ' }), 42))).toBe('malformed');
    expect(errorCode(() => parseOutcomeText(q({ options: [''] }), 42))).toBe('malformed');
    expect(errorCode(() => parseOutcomeText(q({ options: 'UTC' }), 42))).toBe('malformed');
    expect(errorCode(() => parseOutcomeText(q({ recommended_default_md: '' }), 42))).toBe('malformed');
    expect(errorCode(() => parseOutcomeText(q({ handoff_md: 'h'.repeat(4001) }), 42))).toBe('malformed');
  });

  it('strictly validates submission fields', () => {
    const sub = (submission: unknown) =>
      JSON.stringify({ run_id: 42, type: 'submission', submission });
    const good = {
      summary: 'S',
      checks: [{ criterion_id: 'C1', result: 'pass', evidence: 'E' }],
      artifacts: [{ role: 'r', kind: 'report', value: 'V' }],
    };
    expect(errorCode(() => parseOutcomeText(sub({ ...good, summary: ' ' }), 42))).toBe('malformed');
    expect(
      errorCode(() =>
        parseOutcomeText(sub({ ...good, checks: [{ criterion_id: 'C1', result: 'maybe', evidence: 'E' }] }), 42)),
    ).toBe('malformed');
    expect(
      errorCode(() =>
        parseOutcomeText(
          sub({
            ...good,
            checks: [
              { criterion_id: 'C1', result: 'pass', evidence: 'E' },
              { criterion_id: 'C1', result: 'fail', evidence: 'E2' },
            ],
          }), 42),
      ),
    ).toBe('malformed');
    // A pr artifact needs repository_id + head_sha (CONTRACT).
    expect(
      errorCode(() =>
        parseOutcomeText(
          sub({ ...good, artifacts: [{ role: 'patch', kind: 'pr', value: 'owner/repo#7' }] }), 42),
      ),
    ).toBe('malformed');
    expect(
      errorCode(() =>
        parseOutcomeText(
          sub({
            ...good,
            artifacts: [
              { role: 'r', kind: 'report', value: 'V1' },
              { role: 'r', kind: 'report', value: 'V2' },
            ],
          }), 42),
      ),
    ).toBe('malformed');
    expect(errorCode(() => parseOutcomeText(sub({ ...good, bogus: 1 }), 42))).toBe('malformed');
  });

  it('(5C) maps bounded followups on submission and question outcomes to camelCase', () => {
    const followups = [
      { title: 'Fix unrelated defect', description_md: 'Found while working', repository_ids: [7, 9] },
      { title: 'Typo in docs' },
    ];
    const submission = parseOutcomeText(
      JSON.stringify({
        run_id: 42,
        type: 'submission',
        followups,
        submission: {
          summary: 'S',
          checks: [{ criterion_id: 'C1', result: 'pass', evidence: 'E' }],
          artifacts: [{ role: 'r', kind: 'report', value: 'V' }],
        },
      }),
      42,
    );
    expect(submission).toMatchObject({
      type: 'submission',
      followups: [
        { title: 'Fix unrelated defect', descriptionMd: 'Found while working', repositoryIds: [7, 9] },
        { title: 'Typo in docs' },
      ],
    });

    const question = parseOutcomeText(
      JSON.stringify({
        run_id: 42,
        type: 'question',
        question_md: 'Q?',
        handoff_md: 'H',
        followups: [{ title: 'Spotted bug' }],
      }),
      42,
    );
    expect(question).toMatchObject({ type: 'question', followups: [{ title: 'Spotted bug' }] });
  });

  it('(5C) a malformed followups array fails the whole outcome instead of being discarded', () => {
    const doc = (followups: unknown) =>
      JSON.stringify({
        run_id: 42,
        type: 'submission',
        followups,
        submission: {
          summary: 'S',
          checks: [{ criterion_id: 'C1', result: 'pass', evidence: 'E' }],
          artifacts: [{ role: 'r', kind: 'report', value: 'V' }],
        },
      });
    // More than five suggestions.
    const six = Array.from({ length: 6 }, (_, i) => ({ title: `F${i}` }));
    expect(errorCode(() => parseOutcomeText(doc(six), 42))).toBe('malformed');
    // Unknown item keys, empty title, non-string description, bad ids.
    expect(errorCode(() => parseOutcomeText(doc([{ title: 'F', bogus: 1 }]), 42))).toBe('malformed');
    expect(errorCode(() => parseOutcomeText(doc([{ title: '  ' }]), 42))).toBe('malformed');
    expect(errorCode(() => parseOutcomeText(doc([{ title: 'F', description_md: 3 }]), 42))).toBe('malformed');
    expect(errorCode(() => parseOutcomeText(doc([{ title: 'F', repository_ids: [0] }]), 42))).toBe('malformed');
    expect(errorCode(() => parseOutcomeText(doc([{ title: 'F', repository_ids: 'x' }]), 42))).toBe('malformed');
    expect(errorCode(() => parseOutcomeText(doc('nope'), 42))).toBe('malformed');
  });
});

describe('readOutcomeFile', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function tempDir(): string {
    const d = mkdtempSync(join(tmpdir(), 'tb-outcome-test-'));
    dirs.push(d);
    return d;
  }

  it('reports a missing file distinctly and reads a valid one', async () => {
    const dir = tempDir();
    const path = join(dir, 'result.json');
    expect(await fileErrorCode(path, 42)).toBe('missing');
    writeFileSync(
      path,
      JSON.stringify({ run_id: 42, type: 'question', question_md: 'Q?', handoff_md: 'H' }),
    );
    expect((await readOutcomeFile(path, 42)).type).toBe('question');
  });

  it('rejects a symlinked result file without following it', async () => {
    const dir = tempDir();
    const target = join(dir, 'target.json');
    writeFileSync(
      target,
      JSON.stringify({ run_id: 42, type: 'question', question_md: 'Q?', handoff_md: 'H' }),
    );
    const link = join(dir, 'result.json');
    symlinkSync(target, link);
    expect(await fileErrorCode(link, 42)).toBe('symlink');
  });

  it('rejects an oversized file by size before parsing', async () => {
    const dir = tempDir();
    const path = join(dir, 'result.json');
    writeFileSync(path, 'x'.repeat(MAX_OUTCOME_BYTES + 1));
    expect(await fileErrorCode(path, 42)).toBe('oversized');
  });
});


describe('readBoundedStreamText', () => {
  it('stops reading beyond the cap instead of buffering the whole stream', async () => {
    let yielded = 0;
    async function* source(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 5; i++) {
        yielded++;
        yield Buffer.alloc(6, 120);
      }
    }
    const err = await readBoundedStreamText(source(), 10).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OutcomeError);
    expect((err as OutcomeError).code).toBe('oversized');
    // Cap 10: chunks of 6 + 6 cross it; the source must not be pulled further.
    expect(yielded).toBe(2);
  });

  it('concatenates an under-cap stream', async () => {
    async function* source(): AsyncGenerator<string> {
      yield '{';
      yield '"ok"';
      yield '}';
    }
    await expect(readBoundedStreamText(source(), 64)).resolves.toBe('{"ok"}');
  });
});

describe('parseOutcomeText usage (6B)', () => {
  const submissionDoc = (usage: unknown) =>
    JSON.stringify({
      run_id: 42,
      type: 'submission',
      submission: {
        summary: 'Report ready',
        checks: [{ criterion_id: 'C1', result: 'pass', evidence: 'ok' }],
        artifacts: [{ role: 'analysis', kind: 'report', value: 'Findings' }],
      },
      ...(usage !== undefined ? { usage } : {}),
    });

  it('maps a fully priced observed usage to camelCase', () => {
    const parsed = parseOutcomeText(
      submissionDoc({
        provider: 'acme',
        model: 'm1',
        input_tokens: 100,
        output_tokens: 50,
        prompt_bytes: 1234,
        duration_ms: 600_000,
        cost_micros: 1500,
        currency: 'USD',
        measurement_source: 'provider_reported',
      }),
      42,
    );
    expect(parsed.type).toBe('submission');
    if (parsed.type === 'submission') {
      expect(parsed.usage).toEqual({
        provider: 'acme',
        model: 'm1',
        inputTokens: 100,
        outputTokens: 50,
        promptBytes: 1234,
        durationMs: 600_000,
        costMicros: 1500,
        currency: 'USD',
        measurementSource: 'provider_reported',
      });
    }
  });

  it('absent usage stays absent (unknown is null upstream, never estimated)', () => {
    const parsed = parseOutcomeText(submissionDoc(undefined), 42);
    if (parsed.type === 'submission') {
      expect(parsed.usage).toBeUndefined();
    }
  });

  it('rejects priced usage without currency/source and unknown fields', () => {
    expect(errorCode(() => parseOutcomeText(submissionDoc({ cost_micros: 100 }), 42))).toBe(
      'malformed',
    );
    expect(
      errorCode(() =>
        parseOutcomeText(submissionDoc({ transcript: 'raw output' }), 42),
      ),
    ).toBe('malformed');
    expect(
      errorCode(() => parseOutcomeText(submissionDoc({ input_tokens: -1 }), 42)),
    ).toBe('malformed');
    expect(
      errorCode(() =>
        parseOutcomeText(submissionDoc({ currency: 'usd' }), 42),
      ),
    ).toBe('malformed');
  });
});

describe('buildOutcomeInstructions', () => {
  it('shows a pr artifact the parser accepts', () => {
    const text = buildOutcomeInstructions({ runId: 42, resultPath: '/x/result.json' });
    const example = /\{"role":"pr".*?\}/.exec(text)?.[0] ?? '';
    const artifact = JSON.parse(example);
    const parse = (value: unknown) =>
      parseOutcomeText(
        JSON.stringify({
          run_id: 42,
          type: 'submission',
          submission: { summary: 's', checks: [], artifacts: [value] },
        }),
        42,
      );
    expect(parse(artifact)).toMatchObject({
      submission: { artifacts: [{ kind: 'pr', repositoryId: 1, headSha: expect.any(String) }] },
    });
    expect(() => parse({ ...artifact, head_sha: undefined })).toThrow(/head_sha/);
  });

  it('describes the file protocol with the run id and no credentials', () => {
    const text = buildOutcomeInstructions({
      runId: 42,
      resultPath: '/private/outcomes/run-42/result.json',
    });
    expect(text).toContain('TASKBOARD_RESULT_PATH');
    expect(text).toContain('/private/outcomes/run-42/result.json');
    expect(text).toContain('"run_id":42');
    expect(text).toContain('followups');
    expect(text).toContain('observed, reproducible defects');
    expect(text).toContain('not ideas or improvements');
    expect(text).toContain('exactly one');
    expect(text).toContain('stop every background process you started');
    expect(text).toContain('your last step');
    expect(text).not.toContain('RUNNER_API_TOKEN');
    expect(text).not.toContain('tb_');
  });
});
