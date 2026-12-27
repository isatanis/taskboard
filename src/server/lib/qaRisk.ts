/**
 * Risky-path rule for post-deploy QA. The server picks `full` when any
 * changed path of a merged delivery touches a listed area; otherwise
 * `deploy_check`. Docs and tests never count as risky. The old path of a
 * rename is judged with the new one.
 */

export type QaChangedFile = {
  filename: string;
  previousFilename?: string | null;
};

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
}

function basename(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] ?? path;
}

function tokens(path: string): string[] {
  return path.split(/[/._-]+/).filter((part) => part.length > 0);
}

/** Docs, markdown, and test files are never risky on their own. */
export function isDocsOrTestPath(path: string): boolean {
  const p = normalizePath(path);
  if (p === '') return false;
  if (p.startsWith('docs/') || p.startsWith('tests/') || p.startsWith('test/')) return true;
  if (p.endsWith('.md')) return true;
  if (/(^|\/)(__tests__|__mocks__)\//.test(p)) return true;
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(p);
}

const RISKY_EXACT = new Set([
  'src/server/app.ts',
  'src/server/routes/auth.ts',
  'src/server/routes/webhook.ts',
  'src/server/routes/mcpattachments.ts',
  'src/server/github/client.ts',
  'src/server/db/schema.ts',
  'runner/src/workspace.ts',
  'runner/src/skills.ts',
  'runner/sandbox.sh',
  'runner/dockerfile',
  'runner/compose.yaml',
]);

const RISKY_PREFIXES = [
  'src/server/auth/',
  'src/server/mcp/',
  'src/server/db/',
  'migrations/',
];

const RISKY_TOKENS = new Set([
  'auth',
  'session',
  'sessions',
  'csrf',
  'token',
  'tokens',
  'webhook',
  'webhooks',
  'sandbox',
  'migration',
  'migrations',
  'schema',
]);

/**
 * True when this path is in a risky area. Docs and tests return false
 * even if their names mention a risky word.
 */
export function isRiskyPath(path: string): boolean {
  if (isDocsOrTestPath(path)) return false;
  const p = normalizePath(path);
  if (p === '') return false;
  if (RISKY_EXACT.has(p)) return true;
  if (RISKY_PREFIXES.some((prefix) => p.startsWith(prefix))) return true;
  if (p.includes('webhook')) return true;
  if (p.includes('login') || p.includes('password') || p.includes('csrf') || p.includes('session')) {
    return true;
  }
  if (p.includes('secureheader') || p.includes('secure-header') || p.includes('security-header')) {
    return true;
  }
  if (p.includes('sandbox')) return true;
  if (
    p === 'runner/src/workspace.ts' ||
    p.startsWith('runner/src/workspace') ||
    /(^|\/)workspace\.[cm]?[jt]s$/.test(p)
  ) {
    return true;
  }
  const parts = tokens(p);
  if (parts.some((part) => RISKY_TOKENS.has(part))) return true;
  const base = basename(p);
  if (base === 'schema.ts' || base === 'schema.js') return true;
  return false;
}

export function changeTouchesRiskyPath(files: readonly QaChangedFile[]): boolean {
  for (const file of files) {
    if (isRiskyPath(file.filename)) return true;
    if (file.previousFilename && isRiskyPath(file.previousFilename)) return true;
  }
  return false;
}

export function qaLevelForChangedFiles(
  files: readonly QaChangedFile[] | null,
): 'deploy_check' | 'full' {
  if (files === null) return 'full';
  return changeTouchesRiskyPath(files) ? 'full' : 'deploy_check';
}

/** A missing level is a pre-TB-96 order and behaves as `full`. */
export function qaLevelOf(level: 'deploy_check' | 'full' | null | undefined): 'deploy_check' | 'full' {
  return level === 'deploy_check' ? 'deploy_check' : 'full';
}
