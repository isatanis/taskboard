import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RunnerLogger } from './runner.js';

/**
 * Recognising that the agent CLI's account hit a usage or rate limit,
 * pausing new claims for a while, and shaping the local-only hint logged
 * for a failed child. Nothing here is ever sent to the server.
 */

export const LIMIT_DEFAULT_BACKOFF_MS = 30 * 60_000;
export const LIMIT_MAX_BACKOFF_MS = 4 * 60 * 60_000;
export const LIMIT_MAX_PAUSE_MS = 24 * 60 * 60_000;
const LIMIT_MIN_PAUSE_MS = 60_000;

const SCANNED_LINES = 20;
const MAX_MATCH_LINE = 500;
const HINT_LIMIT = 300;

// Every pattern is anchored to the start of the line: an agent that merely
// writes about rate limits and then fails must not pause the runner.
const ERROR_PREFIX = /^[\s>!×✗✖⚠●•⎿]*((?:(?:api )?[a-z]*error:\s*)*)/i;
// Only limits that belong to the account. A context, turn, token or file-size
// limit is about the work, and must count as a failed attempt.
const ACCOUNT_LIMIT_PATTERNS = [
  /^you(?:'ve| have) (?:hit|reached) your limits?(?=$|\s*[|·∙.:;,(—-])/i,
  /^you(?:'ve| have) (?:hit|reached) your (?:[\w.-]+ ){0,6}?(?:usage|rate|session|weekly|monthly|daily|\d+-hour|spend|spending|opus|sonnet|haiku|fable) limits?\b/i,
  /^you(?:'re| are) out of (?:extra )?usage\b/i,
  /^(?:(?:claude(?: ai)?|5-hour|weekly|session) (?:(?:usage|rate) )?|(?:usage|rate) )limit reached(?=$|\s*[|·∙.:;,(])/i,
];
/** Too generic on their own; only count when the CLI printed them as an error. */
const ERROR_ONLY_PATTERNS = [
  /^429\b.*(?:rate.?limit|too many requests|quota)/i,
  /^request rejected \(429\)/i,
  /^rate[ _-]?limit(?:_error| (?:exceeded|reached))/i,
  /^you exceeded your current quota/i,
  /^insufficient_quota\b/i,
  /^\[resource_exhausted\]/i,
];

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function lastLines(text: string, count: number): string[] {
  return stripAnsi(text)
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(-count);
}

/** The error text of a JSON output line, for CLIs run with a JSON output format. */
function jsonErrorText(line: string): string | null {
  if (!line.startsWith('{')) return null;
  try {
    const doc = JSON.parse(line) as Record<string, unknown>;
    if (doc.is_error !== true && doc.type !== 'error') return null;
    const nested = (doc.error as { message?: unknown } | null | undefined)?.message;
    const found = [doc.result, nested, doc.error, doc.message].find((v) => typeof v === 'string');
    return (found as string | undefined) ?? null;
  } catch {
    return null;
  }
}

export interface AgentLimit {
  line: string;
  /** When the CLI says the limit resets, or null when that cannot be read reliably. */
  resetAt: number | null;
}

/** Call only for a child that exited nonzero. */
export function detectAgentLimit(
  output: { stdoutTail: string; stderrTail: string },
  now: number,
): AgentLimit | null {
  for (const stream of [output.stderrTail, output.stdoutTail]) {
    for (const raw of lastLines(stream, SCANNED_LINES).reverse()) {
      const json = jsonErrorText(raw);
      const text = (json ?? raw).replace(/’/g, "'").trim();
      if (text.length > MAX_MATCH_LINE) continue;
      const prefix = ERROR_PREFIX.exec(text)!;
      const body = text.slice(prefix[0].length);
      const isError = json !== null || prefix[1] !== '';
      if (
        ACCOUNT_LIMIT_PATTERNS.some((p) => p.test(body)) ||
        (isError && ERROR_ONLY_PATTERNS.some((p) => p.test(body)))
      ) {
        return { line: text, resetAt: parseResetAt(text, now) };
      }
    }
  }
  return null;
}

export function parseResetAt(line: string, now: number): number | null {
  const epoch = /\|\s*(\d{10})\b/.exec(line);
  if (epoch) {
    const at = Number(epoch[1]) * 1000;
    return at > now ? at : null;
  }
  const relative =
    /\b(?:try again|resets?|retry) in\s+(?:(\d{1,3})\s*(?:hours?|hrs?|h)\b\s*)?(?:(\d{1,4})\s*(?:minutes?|mins?|m)\b)?/i.exec(
      line,
    );
  if (relative && (relative[1] !== undefined || relative[2] !== undefined)) {
    const ms = (Number(relative[1] ?? 0) * 60 + Number(relative[2] ?? 0)) * 60_000;
    return ms > 0 ? now + ms : null;
  }
  // "resets 3pm (Europe/London)". A dated form ("resets Oct 6, 9am") does not match.
  const clock = /\bresets?(?: at)?\s+(\d{1,2})(?::(\d{2}))?\s*([ap])m\b(?:\s*\(([\w+\-/]+)\))?/i.exec(
    line,
  );
  if (!clock) return null;
  const hour = Number(clock[1]);
  const minute = Number(clock[2] ?? 0);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  let wall: { hour: number; minute: number };
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      ...(clock[4] !== undefined ? { timeZone: clock[4] } : {}),
    }).formatToParts(now);
    const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
    wall = { hour: part('hour'), minute: part('minute') };
  } catch {
    return null;
  }
  const target = ((hour % 12) + (clock[3]!.toLowerCase() === 'p' ? 12 : 0)) * 60 + minute;
  const ahead = (target - (wall.hour * 60 + wall.minute) + 1440) % 1440;
  // A time that has only just passed would otherwise read as tomorrow.
  if (ahead === 0 || ahead > 1440 - 10) return null;
  return now - (now % 60_000) + ahead * 60_000;
}

export interface LimitCooldown {
  /** The time claiming resumes, or null when not cooling down. */
  until(now: number): number | null;
  /** Records a limit and returns the time claiming resumes. */
  hit(now: number, resetAt: number | null): number;
  /** A child ran to a clean exit: the next limit starts from the default backoff. */
  clear(now: number): void;
}

export function limitFilePath(managedRoot: string, agentId: number): string {
  return join(managedRoot, '.usage', `${agentId}.limit.json`);
}

export function createLimitCooldown(options: {
  /** Null keeps the cool-down in memory only. */
  file: string | null;
  now: number;
  logger: RunnerLogger;
}): LimitCooldown {
  const { file, logger } = options;
  let { until, streak } = load(file, options.now, logger);

  function persist(): void {
    if (file === null) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ until, streak }), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (err) {
      logger.error(
        `could not persist limit cool-down ${file} (${(err as NodeJS.ErrnoException).code ?? 'error'})`,
      );
    }
  }

  return {
    until: (now) => (until > now ? until : null),
    hit(now, resetAt) {
      const reported =
        resetAt === null
          ? null
          : Math.min(Math.max(resetAt, now + LIMIT_MIN_PAUSE_MS), now + LIMIT_MAX_PAUSE_MS);
      if (until > now) {
        // Runs that were already in flight hit the same limit: not a repeat.
        if (reported !== null) until = Math.max(until, reported);
      } else {
        streak += 1;
        until =
          reported ??
          now + Math.min(LIMIT_DEFAULT_BACKOFF_MS * 2 ** (streak - 1), LIMIT_MAX_BACKOFF_MS);
      }
      persist();
      return until;
    },
    clear(now) {
      if (streak === 0 || until > now) return;
      streak = 0;
      until = 0;
      persist();
    },
  };
}

function load(
  file: string | null,
  now: number,
  logger: RunnerLogger,
): { until: number; streak: number } {
  const empty = { until: 0, streak: 0 };
  if (file === null) return empty;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { until?: unknown; streak?: unknown };
    if (!Number.isFinite(parsed.until) || !Number.isFinite(parsed.streak)) {
      throw new Error('malformed');
    }
    return {
      until: Math.min(parsed.until as number, now + LIMIT_MAX_PAUSE_MS),
      streak: parsed.streak as number,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn(`limit cool-down ${file} is unreadable or corrupt; starting without one`);
    }
    return empty;
  }
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]'],
  [/\b(Bearer|Basic)\s+[^\s"']+/gi, '$1 [redacted]'],
  [/\b(?:tb_|github_pat_|gh[pousr]_|sk-|xai-|xox[a-z]-)[\w-]+/g, '[redacted]'],
  [/\b(?:crsr_|key_|glpat-)[\w-]{8,}/g, '[redacted]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted]'],
  [/\beyJ[\w-]*\.[\w-]*(?:\.[\w-]*)?/g, '[redacted]'],
  [/(:\/\/)[^/\s@]+@/g, '$1[redacted]@'],
  [/((?:token|secret|passw(?:or)?d|api[_-]?key)["']?\s*[=:]\s*["']?)[^\s"',&]+/gi, '$1[redacted]'],
  // Anything long and unbroken that has no known shape may still be a key.
  [/[A-Za-z0-9+_=-]{40,}/g, '[redacted]'],
];

export function redactSecrets(text: string, known: readonly string[] = []): string {
  let out = text;
  for (const value of known) {
    if (value.length >= 6) out = out.split(value).join('[redacted]');
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** One bounded, redacted line with control characters escaped. */
export function sanitizeHint(text: string, known: readonly string[] = []): string {
  // Redact before truncating, so a cut cannot strip the prefix off a token.
  return redactSecrets(stripAnsi(text), known)
    .slice(-HINT_LIMIT)
    .replace(
      /[\p{Cc}\p{Cf}\u2028\u2029]/gu,
      (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`,
    );
}

export function failureHint(
  output: { stdoutTail: string; stderrTail: string },
  known: readonly string[] = [],
): string {
  const redacted = [output.stderrTail, output.stdoutTail]
    .map((tail) => lastLines(redactSecrets(tail, known), 3))
    .find((lines) => lines.length > 0);
  return redacted === undefined ? '' : sanitizeHint(redacted.join(' | '), known);
}
