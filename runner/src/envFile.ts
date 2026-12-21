import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RunnerConfigError } from './config.js';

/**
 * Files read from the runner's working directory, in order. Later files
 * override earlier ones. The process environment overrides both when its
 * value is non-blank. The server never reads these files, and this loader
 * never reads `.env`.
 */
export const RUNNER_ENV_FILENAMES = ['runner.env', 'runner.env.local'] as const;

const RUNNER_KEY = /^RUNNER_[A-Z0-9_]+$/;

export type RunnerEnvReader = (filename: string) => string | undefined;

function blank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

/**
 * Merges `RUNNER_*` keys from `runner.env` and `runner.env.local` under
 * `cwd` into a copy of `env`. With `options.envFile` (or a non-blank
 * `RUNNER_ENV_FILE` in `env`) only that file is read, so two runners can
 * share one checkout; it must exist. Other keys in those files are ignored, so a
 * pasted server secret never enters the runner config or a child process.
 * The returned object is not written back to `process.env`.
 */
export function loadRunnerEnv(
  env: Record<string, string | undefined>,
  options?: { cwd?: string; readFile?: RunnerEnvReader; envFile?: string },
): Record<string, string | undefined> {
  const readFile = options?.readFile ?? defaultReadFile(options?.cwd ?? process.cwd());
  const explicit = blank(options?.envFile) ? env.RUNNER_ENV_FILE?.trim() : options?.envFile?.trim();
  const filenames: readonly string[] = blank(explicit) ? RUNNER_ENV_FILENAMES : [explicit!];
  const fromFiles: Record<string, string> = {};
  for (const filename of filenames) {
    let text: string | undefined;
    try {
      text = readFile(filename);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new RunnerConfigError(`cannot read ${filename}${code !== undefined ? ` (${code})` : ''}`);
    }
    if (text === undefined) {
      if (!blank(explicit)) throw new RunnerConfigError(`env file ${filename} not found`);
      continue;
    }
    Object.assign(fromFiles, parseRunnerEnvFile(text, filename));
  }

  const merged: Record<string, string | undefined> = { ...env };
  for (const [key, value] of Object.entries(fromFiles)) {
    if (blank(env[key])) merged[key] = value;
  }
  return merged;
}

function defaultReadFile(cwd: string): RunnerEnvReader {
  return (filename) => {
    try {
      return readFileSync(resolve(cwd, filename), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  };
}

function parseRunnerEnvFile(text: string, filename: string): Record<string, string> {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = source.split(/\r\n|\n|\r/);
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i]?.trim() ?? '';
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const body = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
    const eq = body.indexOf('=');
    if (eq === -1) {
      if (body.startsWith('RUNNER_')) {
        throw new RunnerConfigError(`${filename}:${lineNo}: expected KEY=VALUE`);
      }
      continue;
    }
    const key = body.slice(0, eq).trim();
    if (!key.startsWith('RUNNER_')) continue;
    if (!RUNNER_KEY.test(key)) {
      throw new RunnerConfigError(
        `${filename}:${lineNo}: ${key} is not a valid RUNNER_* name (uppercase letters, digits, and underscores)`,
      );
    }
    out[key] = parseValue(body.slice(eq + 1).trim(), filename, lineNo);
  }
  return out;
}

function parseValue(raw: string, filename: string, lineNo: number): string {
  if (raw.startsWith('"')) return parseQuoted(raw, '"', filename, lineNo, true);
  if (raw.startsWith("'")) return parseQuoted(raw, "'", filename, lineNo, false);
  const commentAt = raw.search(/\s#/);
  return (commentAt === -1 ? raw : raw.slice(0, commentAt)).trim();
}

function parseQuoted(
  raw: string,
  quote: '"' | "'",
  filename: string,
  lineNo: number,
  escapes: boolean,
): string {
  let out = '';
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i];
    if (escapes && ch === '\\') {
      const next = raw[i + 1];
      if (next === undefined) {
        throw new RunnerConfigError(`${filename}:${lineNo}: quoted value is not closed`);
      }
      const mapped: Record<string, string> = {
        n: '\n',
        r: '\r',
        t: '\t',
        '"': '"',
        '\\': '\\',
        "'": "'",
      };
      const replacement = mapped[next];
      if (replacement === undefined) {
        throw new RunnerConfigError(
          `${filename}:${lineNo}: unsupported escape in double-quoted value`,
        );
      }
      out += replacement;
      i++;
      continue;
    }
    if (ch === quote) {
      const rest = raw.slice(i + 1).trim();
      if (rest !== '' && !rest.startsWith('#')) {
        throw new RunnerConfigError(
          `${filename}:${lineNo}: unexpected trailing characters after quoted value`,
        );
      }
      return out;
    }
    if (ch === undefined) break;
    out += ch;
  }
  throw new RunnerConfigError(`${filename}:${lineNo}: quoted value is not closed`);
}
