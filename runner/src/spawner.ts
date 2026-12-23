import { spawn } from 'node:child_process';
import type { RunnerModelProfile } from './config.js';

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
  /**
   * Managed-run abort signal (3C): aborting terminates the child's whole
   * process group with SIGTERM, escalating to SIGKILL after `killGraceMs`.
   * Legacy spawns may omit it.
   */
  signal?: AbortSignal;
  /** Managed outcome file path, substitutable as `{result_path}`. */
  resultPath?: string;
  /** Managed run id, substitutable as `{run_id}`. */
  runId?: number;
  /**
   * Verified local model profile passed to the child exactly as
   * configured (7A), substitutable as `{model_profile}`, `{model}`,
   * `{model_provider}` and `{reasoning_effort}`. There is no fallback
   * chain: absent means those placeholders expand empty.
   */
  modelProfile?: RunnerModelProfile;
}

export interface SpawnOutcome {
  exitCode: number | null;
  timedOut: boolean;
  signal: string | null;
  stdoutTail: string;
  stderrTail: string;
  /** Spawn-level failure (ENOENT, bad template, …); counts as a crash. */
  error?: string;
  /** The spawn was terminated through `SpawnRequest.signal`. */
  aborted?: boolean;
}

export interface AgentSpawner {
  spawn(request: SpawnRequest): Promise<SpawnOutcome>;
}

export interface CommandSubstitutions {
  prompt: string;
  issueKey: string;
  folder: string;
  resultPath?: string;
  runId?: number;
  modelProfile?: RunnerModelProfile;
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

  // Typed block (7A review I4): referencing model placeholders with
  // no configured profile must never expand silently to empty strings.
  if (
    substitutions.modelProfile === undefined &&
    rawTokens.some((token) =>
      /\{(model_profile|model_provider|model|reasoning_effort)\}/.test(token),
    )
  ) {
    throw new Error(
      'agent command template references model placeholders ({model}/{model_provider}/{model_profile}/{reasoning_effort}) but no model profile is configured; refusing to spawn (configure RUNNER_MODEL_* or remove the placeholders)',
    );
  }

  const values: Record<string, string> = {
    prompt: substitutions.prompt,
    issue_key: substitutions.issueKey,
    folder: substitutions.folder,
    result_path: substitutions.resultPath ?? '',
    run_id: substitutions.runId !== undefined ? String(substitutions.runId) : '',
    model_profile: substitutions.modelProfile?.profileId ?? '',
    model_provider: substitutions.modelProfile?.provider ?? '',
    model: substitutions.modelProfile?.model ?? '',
    reasoning_effort: substitutions.modelProfile?.reasoningEffort ?? '',
  };
  return rawTokens.map((token) =>
    token.replace(
      /\{(prompt|issue_key|folder|result_path|run_id|model_profile|model_provider|model|reasoning_effort)\}/g,
      (_match, name: string) => values[name]!,
    ),
  );
}

const TAIL_LIMIT = 8_000;
/** How long output may keep arriving after the child itself has exited. */
const EXIT_DRAIN_MS = 1_000;

function appendTail(tail: string, chunk: string): string {
  const next = tail + chunk;
  return next.length > TAIL_LIMIT ? next.slice(-TAIL_LIMIT) : next;
}

export class NodeAgentSpawner implements AgentSpawner {
  spawn(request: SpawnRequest): Promise<SpawnOutcome> {
    return new Promise<SpawnOutcome>((resolve) => {
      // An already-aborted managed signal must never start a child at all.
      if (request.signal?.aborted) {
        resolve({
          exitCode: null,
          timedOut: false,
          signal: 'SIGTERM',
          stdoutTail: '',
          stderrTail: '',
          error: 'aborted before spawn',
          aborted: true,
        });
        return;
      }

      let argv: string[];
      try {
        argv = parseCommandTemplate(request.commandTemplate, {
          prompt: request.prompt,
          issueKey: request.issueKey,
          folder: request.folder,
          resultPath: request.resultPath,
          runId: request.runId,
          modelProfile: request.modelProfile,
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
      let aborted = false;
      let settled = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;

      // Managed spawns (those carrying an abort signal) become their own
      // POSIX process-group leaders so timeout/abort can signal the whole
      // group (agent CLI plus grandchildren) instead of orphaning them.
      // Legacy spawns carry no signal and keep the shared group, so a
      // terminal SIGINT still reaches them exactly as before.
      const useProcessGroup = process.platform !== 'win32' && request.signal !== undefined;
      let child: ReturnType<typeof spawn> | undefined;

      const signalGroup = (signal: NodeJS.Signals): void => {
        if (useProcessGroup && child?.pid !== undefined) {
          try {
            process.kill(-child.pid, signal);
            return;
          } catch {
            // Group already gone (or never created): fall through.
          }
        }
        try {
          child?.kill(signal);
        } catch {
          // Already exited; the close/error path settles the outcome.
        }
      };

      // TERM now, KILL after the grace window — scheduled exactly once:
      // later calls re-signal TERM but never push the KILL deadline out.
      const terminateGroup = (): void => {
        if (child?.pid === undefined) return;
        signalGroup('SIGTERM');
        if (killTimer !== undefined) return;
        killTimer = setTimeout(() => {
          killTimer = undefined;
          signalGroup('SIGKILL');
        }, Math.max(0, request.killGraceMs));
        killTimer.unref?.();
      };

      const finish = (outcome: SpawnOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(drainTimer);
        if (onAbort && request.signal) {
          request.signal.removeEventListener('abort', onAbort);
        }
        if (useProcessGroup && child?.pid !== undefined) {
          // Never clear a pending TERM→KILL escalation here: the leader's
          // `close` can fire long before the grace deadline while a
          // TERM-ignoring grandchild is still alive in the group. Keeping
          // the timer guarantees it receives SIGKILL at grace expiry even
          // though this outcome has settled. terminateGroup is a no-op
          // deadline-wise when escalation already began, and when the
          // leader ended cleanly it terminates any lingering group
          // members (TERM now, KILL at grace) instead of orphaning them.
          terminateGroup();
        } else {
          clearTimeout(killTimer);
        }
        resolve(outcome);
      };
      try {
        child = spawn(command, args, {
          cwd: request.cwd,
          env: request.env,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: useProcessGroup,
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
        terminateGroup();
      }, Math.max(0, request.timeoutMs));
      timeoutTimer.unref?.();

      if (request.signal) {
        onAbort = () => {
          aborted = true;
          terminateGroup();
        };
        request.signal.addEventListener('abort', onAbort, { once: true });
      }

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
          ...(aborted ? { aborted: true } : {}),
        });
      });
      // A process the child left behind can hold the output pipes open, which
      // delays `close` and would turn a finished run into a timeout.
      child.on('exit', () => {
        if (!useProcessGroup) return;
        clearTimeout(timeoutTimer);
        drainTimer = setTimeout(() => {
          terminateGroup();
          // One that left the group survives the signals: stop reading it.
          drainTimer = setTimeout(() => {
            child?.stdout?.destroy();
            child?.stderr?.destroy();
          }, Math.max(0, request.killGraceMs) + EXIT_DRAIN_MS);
        }, EXIT_DRAIN_MS);
      });
      child.on('close', (code, signal) => {
        finish({
          exitCode: code,
          timedOut,
          signal: signal ?? null,
          stdoutTail,
          stderrTail,
          ...(aborted ? { aborted: true } : {}),
        });
      });
    });
  }
}
