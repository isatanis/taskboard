import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

/**
 * Child outcome protocol (Taskboard packet 3C).
 *
 * A managed child never impersonates the runner and never talks to the
 * server with the runner credential. Instead it writes exactly one
 * JSON document to the per-run result path the supervisor passes in
 * `TASKBOARD_RESULT_PATH`, and the supervisor maps that document to
 * exactly one fenced operation (`ask_question`, the injected submit
 * adapter, or `release_work`).
 *
 * This module is the strict gate between untrusted child output and
 * those operations: anything missing, oversized, malformed,
 * multi-document, wrong-run, symlinked, or of an unknown shape is an
 * {@link OutcomeError} and must be treated by callers as a failure
 * path — never as success. Stdout is never consulted for completion.
 *
 * No import from `src/server`/`src/shared`: the runner compiler root
 * stays `runner/src`, so the wire shapes are validated by hand here
 * (snake_case out, camelCase in — see CONTRACT's submission mapping).
 */

export const MAX_OUTCOME_BYTES = 64 * 1024;

export type OutcomeErrorCode =
  | 'missing'
  | 'malformed'
  | 'multiple_documents'
  | 'oversized'
  | 'wrong_run_id'
  | 'symlink'
  | 'unreadable';

export class OutcomeError extends Error {
  readonly code: OutcomeErrorCode;

  constructor(code: OutcomeErrorCode, message: string) {
    super(message);
    this.name = 'OutcomeError';
    this.code = code;
  }
}

export type CheckResult = 'pass' | 'fail' | 'unknown';

export interface CamelCheck {
  criterionId: string;
  result: CheckResult;
  evidence: string;
}

export type ArtifactKind = 'pr' | 'report' | 'commit' | 'test';

export interface CamelArtifact {
  role: string;
  kind: ArtifactKind;
  value: string;
  repositoryId?: number;
  headSha?: string;
}

export interface CamelSubmission {
  summary: string;
  checks: CamelCheck[];
  artifacts: CamelArtifact[];
}

export interface CamelFollowup {
  title: string;
  descriptionMd?: string;
  repositoryIds?: number[];
}

/** Bounded follow-up suggestions a child may attach to a valid outcome (5C). */
export const MAX_FOLLOWUPS = 5;

/**
 * Optional observed usage a child may attach to a question/submission
 * outcome (6B). SELF-REPORTED by the reporting agent/runner and
 * UNVERIFIED: the server shape-validates it but cannot verify values
 * against any provider or transport, and `measurementSource` is
 * declarer-claimed. Every field is optional; unknown measurements are
 * simply absent (stored null server-side) — the supervisor never
 * estimates tokens or price, and usage never influences whether the
 * outcome is accepted. A priced measurement (costMicros) must name
 * its currency and claimed measurement source.
 */
export interface CamelUsage {
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  promptBytes?: number;
  durationMs?: number;
  costMicros?: number;
  currency?: string;
  measurementSource?: 'provider_reported' | 'runner_observed';
}

export type ChildOutcome =
  | {
      type: 'question';
      runId: number;
      questionMd: string;
      options?: string[];
      recommendedDefaultMd?: string | null;
      handoffMd: string;
      followups?: CamelFollowup[];
      usage?: CamelUsage;
    }
  | {
      type: 'submission';
      runId: number;
      submission: CamelSubmission;
      followups?: CamelFollowup[];
      usage?: CamelUsage;
    };

const CHECK_RESULTS = new Set(['pass', 'fail', 'unknown']);
const ARTIFACT_KINDS = new Set(['pr', 'report', 'commit', 'test']);
// Bounds mirror the server-side delivery limits arriving with 4A; the
// runner rejects early so an oversized evidence payload is held as an
// invalid result instead of half-reaching the submit adapter.
const MAX_CHECKS = 32;
const MAX_ARTIFACTS = 16;
const MAX_HANDOFF_CHARS = 4000;

function malformed(detail: string): OutcomeError {
  return new OutcomeError('malformed', `Invalid runner outcome: ${detail}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw malformed(`${where} has unknown field "${key}"`);
    }
  }
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw malformed(`${field} must be a non-empty string`);
  }
  return value;
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw malformed(`${field} must be a string`);
  }
  return value;
}

/**
 * Finds the end (exclusive) of the first JSON value in `text`, honouring
 * strings/escapes and bracket nesting. Returns -1 when no complete
 * value is present. Used only to tell "two documents" apart from
 * "garbage": after the first document, only whitespace may follow.
 */
function firstDocumentEnd(text: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      started = true;
    } else if (ch === '{' || ch === '[') {
      depth++;
      started = true;
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (started && depth === 0) return i + 1;
      if (depth < 0) return -1;
    } else if (!started && !/\s/.test(ch)) {
      // A bare scalar document (number/string/true/...) — let JSON.parse
      // judge it; a trailing second document after a scalar is caught
      // by the parse attempt below failing on the whole text.
      return -1;
    }
  }
  return -1;
}


/**
 * Validates the optional bounded `followups` array (5C). A malformed
 * array fails the whole outcome (the caller releases `invalid_result`)
 * rather than being silently dropped: a suggestion the server would
 * reject must never vanish while the outcome reports success.
 */
function parseFollowups(value: unknown): CamelFollowup[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw malformed('followups must be an array');
  }
  if (value.length > MAX_FOLLOWUPS) {
    throw malformed(`followups exceeds ${MAX_FOLLOWUPS} entries`);
  }
  return value.map((raw, index) => {
    if (!isPlainObject(raw)) throw malformed(`followups[${index}] must be an object`);
    requireKeys(raw, ['title', 'description_md', 'repository_ids'], `followups[${index}]`);
    const followup: CamelFollowup = {
      title: nonEmptyString(raw.title, `followups[${index}].title`),
    };
    if (raw.description_md !== undefined) {
      followup.descriptionMd = stringValue(raw.description_md, `followups[${index}].description_md`);
    }
    if (raw.repository_ids !== undefined) {
      if (!Array.isArray(raw.repository_ids)) {
        throw malformed(`followups[${index}].repository_ids must be an array of positive integers`);
      }
      followup.repositoryIds = raw.repository_ids.map((id) => {
        if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) {
          throw malformed(`followups[${index}].repository_ids must be positive integers`);
        }
        return id;
      });
    }
    return followup;
  });
}

const USAGE_SOURCES = new Set(['provider_reported', 'runner_observed']);

/**
 * Validates the optional bounded `usage` object (6B) with the same
 * strictness as `followups`: a malformed measurement invalidates the
 * outcome document rather than being silently dropped or, worse,
 * stored as if observed. Absent usage stays absent (null upstream).
 */
function parseUsage(value: unknown): CamelUsage | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw malformed('usage must be an object');
  }
  requireKeys(
    value,
    [
      'provider',
      'model',
      'input_tokens',
      'output_tokens',
      'prompt_bytes',
      'duration_ms',
      'cost_micros',
      'currency',
      'measurement_source',
    ],
    'usage',
  );
  const usage: CamelUsage = {};
  const boundedString = (field: string, max: number): string | undefined => {
    const raw = value[field];
    if (raw === undefined) return undefined;
    const text = nonEmptyString(raw, `usage.${field}`);
    if (text.length > max) {
      throw malformed(`usage.${field} exceeds ${max} characters`);
    }
    return text;
  };
  const provider = boundedString('provider', 64);
  if (provider !== undefined) usage.provider = provider;
  const model = boundedString('model', 128);
  if (model !== undefined) usage.model = model;
  const count = (field: string): number | undefined => {
    const raw = value[field];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
      throw malformed(`usage.${field} must be a non-negative integer`);
    }
    return raw;
  };
  const inputTokens = count('input_tokens');
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  const outputTokens = count('output_tokens');
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  const promptBytes = count('prompt_bytes');
  if (promptBytes !== undefined) usage.promptBytes = promptBytes;
  const durationMs = count('duration_ms');
  if (durationMs !== undefined) usage.durationMs = durationMs;
  const costMicros = count('cost_micros');
  if (costMicros !== undefined) usage.costMicros = costMicros;
  if (value.currency !== undefined) {
    const currency = nonEmptyString(value.currency, 'usage.currency');
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw malformed('usage.currency must be a three-letter uppercase code');
    }
    usage.currency = currency;
  }
  if (value.measurement_source !== undefined) {
    const source = nonEmptyString(value.measurement_source, 'usage.measurement_source');
    if (!USAGE_SOURCES.has(source)) {
      throw malformed('usage.measurement_source must be provider_reported or runner_observed');
    }
    usage.measurementSource = source as CamelUsage['measurementSource'];
  }
  if (usage.costMicros !== undefined && (usage.currency === undefined || usage.measurementSource === undefined)) {
    throw malformed('usage.cost_micros requires currency and measurement_source');
  }
  return usage;
}

/**
 * Parses and strictly validates one outcome document for `expectedRunId`.
 * Throws {@link OutcomeError} for every invalid shape.
 */
export function parseOutcomeText(text: string, expectedRunId: number): ChildOutcome {
  if (!Number.isInteger(expectedRunId) || expectedRunId < 1) {
    throw malformed(`expected run id must be a positive integer (got ${String(expectedRunId)})`);
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_OUTCOME_BYTES) {
    throw new OutcomeError('oversized', `Outcome exceeds the ${MAX_OUTCOME_BYTES} byte limit`);
  }
  const trimmed = text.trim();
  if (trimmed === '') {
    throw malformed('outcome document is empty');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Distinguish a second concatenated document from plain garbage so
    // operators can tell a confused child from a truncated write.
    const end = firstDocumentEnd(trimmed);
    if (end > 0 && trimmed.slice(end).trim() !== '') {
      throw new OutcomeError('multiple_documents', 'Outcome contains more than one JSON document');
    }
    throw malformed('outcome is not valid JSON');
  }

  if (!isPlainObject(parsed)) {
    throw malformed('outcome must be a JSON object');
  }

  const runId = parsed.run_id;
  if (typeof runId !== 'number' || !Number.isInteger(runId) || runId < 1) {
    throw malformed('run_id must be a positive integer');
  }
  if (runId !== expectedRunId) {
    throw new OutcomeError(
      'wrong_run_id',
      `Outcome run_id ${runId} does not match the claimed run ${expectedRunId}`,
    );
  }

  if (parsed.type === 'question') {
    requireKeys(
      parsed,
      ['run_id', 'type', 'question_md', 'options', 'recommended_default_md', 'handoff_md', 'followups', 'usage'],
      'question outcome',
    );
    const questionMd = nonEmptyString(parsed.question_md, 'question_md');
    const handoffMd = nonEmptyString(parsed.handoff_md, 'handoff_md');
    if (handoffMd.length > MAX_HANDOFF_CHARS) {
      throw malformed(`handoff_md exceeds ${MAX_HANDOFF_CHARS} characters`);
    }
    let options: string[] | undefined;
    if (parsed.options !== undefined) {
      if (!Array.isArray(parsed.options)) {
        throw malformed('options must be an array of strings');
      }
      options = parsed.options.map((o) => nonEmptyString(o, 'options entry'));
    }
    let recommendedDefaultMd: string | null | undefined;
    if (parsed.recommended_default_md !== undefined) {
      if (parsed.recommended_default_md === null) {
        recommendedDefaultMd = null;
      } else {
        recommendedDefaultMd = nonEmptyString(
          parsed.recommended_default_md,
          'recommended_default_md',
        );
      }
    }
    const followups = parseFollowups(parsed.followups);
    const usage = parseUsage(parsed.usage);
    return {
      type: 'question',
      runId,
      questionMd,
      ...(options !== undefined ? { options } : {}),
      ...(recommendedDefaultMd !== undefined
        ? { recommendedDefaultMd }
        : {}),
      handoffMd,
      ...(followups !== undefined ? { followups } : {}),
      ...(usage !== undefined ? { usage } : {}),
    };
  }

  if (parsed.type === 'submission') {
    requireKeys(parsed, ['run_id', 'type', 'submission', 'followups', 'usage'], 'submission outcome');
    const followups = parseFollowups(parsed.followups);
    const usage = parseUsage(parsed.usage);
    return {
      type: 'submission',
      runId,
      submission: parseSubmission(parsed.submission),
      ...(followups !== undefined ? { followups } : {}),
      ...(usage !== undefined ? { usage } : {}),
    };
  }

  throw malformed(`unknown outcome type ${JSON.stringify(parsed.type)}`);
}

function parseSubmission(value: unknown): CamelSubmission {
  if (!isPlainObject(value)) {
    throw malformed('submission must be an object');
  }
  requireKeys(value, ['summary', 'checks', 'artifacts'], 'submission');
  const summary = nonEmptyString(value.summary, 'submission.summary');

  if (!Array.isArray(value.checks)) {
    throw malformed('submission.checks must be an array');
  }
  if (value.checks.length > MAX_CHECKS) {
    throw malformed(`submission.checks exceeds ${MAX_CHECKS} entries`);
  }
  const checks: CamelCheck[] = [];
  const seenCriteria = new Set<string>();
  value.checks.forEach((raw, index) => {
    if (!isPlainObject(raw)) throw malformed(`submission.checks[${index}] must be an object`);
    requireKeys(raw, ['criterion_id', 'result', 'evidence'], `submission.checks[${index}]`);
    const criterionId = nonEmptyString(raw.criterion_id, `submission.checks[${index}].criterion_id`);
    if (seenCriteria.has(criterionId)) {
      throw malformed(`duplicate criterion_id "${criterionId}"`);
    }
    seenCriteria.add(criterionId);
    if (typeof raw.result !== 'string' || !CHECK_RESULTS.has(raw.result)) {
      throw malformed(`submission.checks[${index}].result must be pass, fail or unknown`);
    }
    checks.push({
      criterionId,
      result: raw.result as CheckResult,
      evidence: stringValue(raw.evidence, `submission.checks[${index}].evidence`),
    });
  });

  if (!Array.isArray(value.artifacts)) {
    throw malformed('submission.artifacts must be an array');
  }
  if (value.artifacts.length > MAX_ARTIFACTS) {
    throw malformed(`submission.artifacts exceeds ${MAX_ARTIFACTS} entries`);
  }
  const artifacts: CamelArtifact[] = [];
  const seenRoles = new Set<string>();
  value.artifacts.forEach((raw, index) => {
    if (!isPlainObject(raw)) throw malformed(`submission.artifacts[${index}] must be an object`);
    requireKeys(
      raw,
      ['role', 'kind', 'value', 'repository_id', 'head_sha'],
      `submission.artifacts[${index}]`,
    );
    const role = nonEmptyString(raw.role, `submission.artifacts[${index}].role`);
    if (seenRoles.has(role)) {
      throw malformed(`duplicate artifact role "${role}"`);
    }
    seenRoles.add(role);
    if (typeof raw.kind !== 'string' || !ARTIFACT_KINDS.has(raw.kind)) {
      throw malformed(
        `submission.artifacts[${index}].kind must be pr, report, commit or test`,
      );
    }
    const artifact: CamelArtifact = {
      role,
      kind: raw.kind as ArtifactKind,
      value: nonEmptyString(raw.value, `submission.artifacts[${index}].value`),
    };
    if (raw.repository_id !== undefined) {
      if (
        typeof raw.repository_id !== 'number' ||
        !Number.isInteger(raw.repository_id) ||
        raw.repository_id < 1
      ) {
        throw malformed(`submission.artifacts[${index}].repository_id must be a positive integer`);
      }
      artifact.repositoryId = raw.repository_id;
    }
    if (raw.head_sha !== undefined) {
      artifact.headSha = nonEmptyString(raw.head_sha, `submission.artifacts[${index}].head_sha`);
    }
    // CONTRACT: a pr artifact requires both the repository id and the
    // immutable head SHA it claims to deliver.
    if (artifact.kind === 'pr' && (artifact.repositoryId === undefined || !artifact.headSha)) {
      throw malformed(`submission.artifacts[${index}] of kind pr requires repository_id and head_sha`);
    }
    artifacts.push(artifact);
  });

  return { summary, checks, artifacts };
}

/**
 * Reads a byte stream with a hard bound: chunks are accumulated only
 * while the total stays within `maxBytes`; the first chunk that pushes
 * the total over the cap stops the iteration (the source is not pulled
 * any further) and rejects `oversized`. Buffering is therefore bounded
 * by `maxBytes` plus at most one source chunk, however large or fast
 * the underlying file grows while being read — a stat-then-readFile
 * race cannot balloon memory.
 */
export async function readBoundedStreamText(
  stream: AsyncIterable<Uint8Array | string>,
  maxBytes: number,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new OutcomeError('oversized', `Outcome exceeds the ${maxBytes} byte limit`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Reads the per-run outcome file without following a symlink and
 * without buffering an oversized file: size is checked from `stat`
 * before any read, then the content is streamed through the hard
 * byte cap (a file growing after the stat still cannot balloon the
 * read), and the parsed document is revalidated against the cap as
 * defence in depth.
 */
export async function readOutcomeFile(
  path: string,
  expectedRunId: number,
  maxBytes: number = MAX_OUTCOME_BYTES,
): Promise<ChildOutcome> {
  let lst;
  try {
    lst = await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new OutcomeError('missing', `Outcome file ${path} does not exist`);
    }
    throw new OutcomeError('unreadable', `Outcome file ${path} cannot be inspected`);
  }
  if (lst.isSymbolicLink()) {
    throw new OutcomeError('symlink', `Outcome file ${path} is a symlink; refusing to follow it`);
  }
  if (!lst.isFile()) {
    throw malformed(`outcome path ${path} is not a regular file`);
  }
  if (lst.size > maxBytes) {
    throw new OutcomeError('oversized', `Outcome exceeds the ${maxBytes} byte limit`);
  }
  let text: string;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    // O_NOFOLLOW closes the lstat→read swap race: a symlink planted after
    // the check above fails the open instead of being followed.
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile()) {
      throw malformed(`outcome path ${path} is not a regular file`);
    }
    if (info.size > maxBytes) {
      throw new OutcomeError('oversized', `Outcome exceeds the ${maxBytes} byte limit`);
    }
    // Small read chunks bound the overshoot past the cap to one chunk
    // even if the file grows after the stat above; the iterator is
    // destroyed when the cap throws, so no further bytes are pulled.
    text = await readBoundedStreamText(handle.createReadStream({ highWaterMark: 8192 }), maxBytes);
  } catch (err) {
    if (err instanceof OutcomeError) throw err;
    if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') {
      throw new OutcomeError('symlink', `Outcome file ${path} is a symlink; refusing to follow it`);
    }
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new OutcomeError('missing', `Outcome file ${path} does not exist`);
    }
    throw new OutcomeError('unreadable', `Outcome file ${path} cannot be read`);
  } finally {
    await handle?.close().catch(() => undefined);
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new OutcomeError('oversized', `Outcome exceeds the ${maxBytes} byte limit`);
  }
  return parseOutcomeText(text, expectedRunId);
}

/**
 * The child-facing protocol appendix. Carries the result path and the
 * two document shapes — and no credential of any kind: the child has
 * no Taskboard access in managed mode, the supervisor reports for it.
 */
export function buildOutcomeInstructions(input: {
  runId: number;
  resultPath: string;
}): string {
  return [
    '## Runner outcome file',
    '',
    `Write exactly one JSON document (no prose around it) to the result file path in TASKBOARD_RESULT_PATH: ${input.resultPath}`,
    `A question document has the shape {"run_id":${input.runId},"type":"question","question_md":"...","options":["..."],"recommended_default_md":"...","handoff_md":"..."}.`,
    `A submission document has the shape {"run_id":${input.runId},"type":"submission","submission":{"summary":"...","checks":[{"criterion_id":"c1","result":"pass","evidence":"..."}],"artifacts":[{"role":"...","kind":"report","value":"..."}]}}.`,
    'Record one check for every listed criterion, using its id exactly as listed, and copy each artifact role and kind from "Required artifacts".',
    'An artifact of kind `pr` also requires "repository_id" (the number shown with that artifact under "Required artifacts") and "head_sha" (the full SHA of the pull request head after your last push, from `git rev-parse HEAD`): {"role":"pr","kind":"pr","value":"https://github.com/owner/repo/pull/1","repository_id":1,"head_sha":"<40-character SHA>"}. Without both, the whole document is invalid.',
    'Either document may carry an optional "followups" array (at most 5 entries, each {"title":"...","description_md":"...","repository_ids":[1]} with description_md and repository_ids optional) proposing observed, reproducible defects found while working — not ideas or improvements; the supervisor captures them as linked backlog issues, or merges a likely duplicate into an existing issue, before acting on the outcome, and a malformed followups array invalidates the whole document.',
    'Refinement (refine) orders are read-only: their required artifact is `proposal` (kind report), and its value is one JSON document — {"objective":"...","nonGoals":[],"repositorySuggestions":[],"candidateDuplicateKeys":[],"criteria":[],"unresolvedDecisions":[],"testPlan":"...","children":[{"localId":"...","title":"...","descriptionMd":"...","acceptanceCriteriaMd":"...","repositoryIds":[],"criteria":[],"dependsOnLocalIds":[]}]} — with children only when the work cannot ship as one reviewable pull request (at most five), unique localIds, and dependencies only between those children. Keep the proposal concise: add only what the issue is missing, never restate the description or existing criteria, and for an already clear issue send a one or two sentence objective with empty nonGoals and criteria; if the description already holds an earlier refinement (Scope, Out of scope, Test plan), the new proposal replaces that part, so carry over what still applies; testPlan lists only checks specific to this change (not standard project steps) and may be empty; the submission summary follows the same rules. A refine submission never carries code-change evidence, branches or pull requests. When a product decision is genuinely open, write a question outcome instead of submitting and leave `unresolvedDecisions` empty in any proposal you do submit; in a factory project a proposal with no unresolved decisions is applied to the issue automatically.',
    'Independent review (review) orders are read-only detached checkouts of the exact delivered revision: their required artifact is `verdict` (kind report), and its value is one JSON document — {"verdict":"pass","summary":"...","findings":[{"criterionId":"c1","path":"src/file.ts","line":42,"message":"..."}]} — with verdict pass, changes_requested or inconclusive and findings referencing criterion ids and/or paths (changes_requested requires at least one finding). Add the optional positive integer `line` (a line of the reviewed revision) whenever a finding points at one: it is posted as an inline GitHub review comment. A review submission never changes code, branches or pull requests and never accepts the source delivery; the verdict is recorded as a fact and meets only the independent-review gate.',
    'Post-deploy QA (qa) orders are read-only detached checkouts of the merged commit: record one check per criterion (result pass or fail, or unknown when you could not observe it) and one required `qa_report` artifact (kind report) summarising what you tested. Put each distinct observed, reproducible defect in the "followups" array with repro steps and expected versus actual behaviour in description_md; do not report ideas or improvements. A QA submission never changes code and never reopens the source issue.',
    'Either document may also carry an optional "usage" object reporting only measurements you actually observed — {"provider":"...","model":"...","input_tokens":1,"output_tokens":1,"prompt_bytes":1,"duration_ms":1,"cost_micros":1,"currency":"USD","measurement_source":"provider_reported"} with every field optional except that a priced measurement requires currency and measurement_source; usage is self-reported and unverified (the server validates its shape only and cannot check it against your provider), never estimate values you did not observe, and usage never affects whether the outcome is accepted.',
    'Before writing the file, stop every background process you started (dev servers, watchers, containers). Writing the file is your last step: write the document once, then end your session. Anything else in that file — missing, malformed, or multiple documents — is treated as an invalid result.',
  ].join('\n');
}
