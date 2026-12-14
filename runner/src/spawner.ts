import { spawn } from 'node:child_process';

/**
 * Agent-process spawning.
 *
 * The command template is tokenized into an argv array and executed
 * directly (`shell: false`). Placeholders `{prompt}`, `{issue_key}`, and
 * `{folder}` are substituted per-token after tokenization, so issue text
 * (titles, comments) can never be interpreted as shell syntax. The full
 * prompt is additionally written to the child's stdin, so templates
 * without `{prompt}` still receive it. Operators that need shell features
 * (pipes, redirects) should point the template at a wrapper script.
 */

export interface SpawnRequest {
  commandTemplate: string;
  prompt: string;
  issueKey: string;
  folder: string;
  /** Working directory (the resolved repository folder). */
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  killGraceMs: number;
}

export interface SpawnOutcome {
  exitCode: number | null;
  timedOut: boolean;
  signal: string | null;
  stdoutTail: string;
  stderrTail: string;
  /** Spawn-level failure (ENOENT, bad template, …); counts as a crash. */
  error?: string;
}

export interface AgentSpawner {
  spawn(request: SpawnRequest): Promise<SpawnOutcome>;
}

export interface CommandSubstitutions {
  prompt: string;
  issueKey: string;
  folder: string;
}

/**
 * Splits a command template into argv tokens (single/double quotes and
 * backslash escapes honored), then substitutes placeholders in a single
 * pass so substituted values are never re-scanned for placeholders.
 */
export function parseCommandTemplate(
  template: string,
  substitutions: CommandSubstitutions,
): string[] {
  const rawTokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < template.length; i++) {
    const ch = template[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < template.length && '"\\$`'.includes(template[i + 1]!)) {
        current += template[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
    } else if (ch === '\\' && i + 1 < template.length) {
      current += template[++i];
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        rawTokens.push(current);
        current = '';
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote !== null) {
    throw new Error(`unterminated ${quote === "'" ? 'single' : 'double'} quote in agent command template`);
  }
  if (inToken) rawTokens.push(current);
  if (rawTokens.length === 0) {
    throw new Error('agent command template is empty');
  }

  const values: Record<string, string> = {
    prompt: substitutions.prompt,
    issue_key: substitutions.issueKey,
    folder: substitutions.folder,
  };
  return rawTokens.map((token) =>
    token.replace(/\{(prompt|issue_key|folder)\}/g, (_match, name: string) => values[name]!),
  );
}

const TAIL_LIMIT = 8_000;

function appendTail(tail: string, chunk: string): string {
  const next = tail + chunk;
  return next.length > TAIL_LIMIT ? next.slice(-TAIL_LIMIT) : next;
}

export class NodeAgentSpawner implements AgentSpawner {
  spawn(request: SpawnRequest): Promise<SpawnOutcome> {
    return new Promise<SpawnOutcome>((resolve) => {
      let argv: string[];
      try {
        argv = parseCommandTemplate(request.commandTemplate, {
          prompt: request.prompt,
          issueKey: request.issueKey,
          folder: request.folder,
        });
      } catch (err) {
        resolve({
          exitCode: null,
          timedOut: false,
          signal: null,
          stdoutTail: '',
          stderrTail: '',
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      const [command, ...args] = argv as [string, ...string[]];
      let stdoutTail = '';
      let stderrTail = '';
      let timedOut = false;
      let settled = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (outcome: SpawnOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(killTimer);
        resolve(outcome);
      };

      let child;
      try {
        child = spawn(command, args, {
          cwd: request.cwd,
          env: request.env,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        finish({
          exitCode: null,
          timedOut: false,
          signal: null,
          stdoutTail,
          stderrTail,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          child.kill('SIGKILL');
        }, Math.max(0, request.killGraceMs));
        killTimer.unref?.();
      }, Math.max(0, request.timeoutMs));
      timeoutTimer.unref?.();

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutTail = appendTail(stdoutTail, chunk.toString('utf8'));
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = appendTail(stderrTail, chunk.toString('utf8'));
      });
      child.stdin?.on('error', () => {
        // The child may exit before reading stdin (EPIPE); the exit
        // outcome below carries the real result.
      });
      if (child.stdin) {
        child.stdin.write(request.prompt);
        child.stdin.end();
      }

      child.on('error', (err) => {
        finish({
          exitCode: null,
          timedOut,
          signal: null,
          stdoutTail,
          stderrTail,
          error: err.message,
        });
      });
      child.on('close', (code, signal) => {
        finish({
          exitCode: code,
          timedOut,
          signal: signal ?? null,
          stdoutTail,
          stderrTail,
        });
      });
    });
  }
}
