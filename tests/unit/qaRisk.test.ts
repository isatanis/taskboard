import { describe, expect, it } from 'vitest';
import {
  changeTouchesRiskyPath,
  isDocsOrTestPath,
  isRiskyPath,
  qaLevelForChangedFiles,
  qaLevelOf,
} from '../../src/server/lib/qaRisk.js';

describe('risky-path rule', () => {
  it.each([
    ['src/server/auth/middleware.ts', true],
    ['src/server/auth/tokens.ts', true],
    ['src/server/routes/auth.ts', true],
    ['src/web/pages/LoginPage.tsx', true],
    ['src/server/auth/password.ts', true],
    ['src/server/app.ts', true],
    ['src/server/mcp/server.ts', true],
    ['src/server/mcp/tools.ts', true],
    ['src/server/routes/webhook.ts', true],
    ['src/server/github/client.ts', true],
    ['migrations/0035_motionless_captain_flint.sql', true],
    ['src/server/db/schema.ts', true],
    ['runner/src/workspace.ts', true],
    ['runner/sandbox.sh', true],
    ['src/server/routes/issues.ts', false],
    ['src/web/pages/IssueDetailPage.tsx', false],
    ['README.md', false],
    ['docs/architecture.md', false],
    ['tests/unit/tokens.test.ts', false],
    ['tests/integration/auth.test.ts', false],
    ['src/server/lib/prLink.ts', false],
  ] as const)('%s risky=%s', (path, risky) => {
    expect(isRiskyPath(path)).toBe(risky);
  });

  it('treats docs and tests as not risky even when the name mentions auth', () => {
    expect(isDocsOrTestPath('docs/mcp.md')).toBe(true);
    expect(isDocsOrTestPath('tests/integration/mcp.test.ts')).toBe(true);
    expect(isRiskyPath('docs/architecture.md')).toBe(false);
    expect(isRiskyPath('tests/unit/tokens.test.ts')).toBe(false);
  });

  it('treats the old path of a rename as risky', () => {
    expect(
      changeTouchesRiskyPath([
        { filename: 'docs/old-auth.md', previousFilename: 'src/server/auth/middleware.ts' },
      ]),
    ).toBe(true);
    expect(
      qaLevelForChangedFiles([
        { filename: 'docs/notes.md', previousFilename: 'src/server/app.ts' },
      ]),
    ).toBe('full');
  });

  it('chooses deploy_check for docs and tests only, and full when paths are unreadable', () => {
    expect(
      qaLevelForChangedFiles([{ filename: 'docs/runner.md' }, { filename: 'tests/unit/qaRisk.test.ts' }]),
    ).toBe('deploy_check');
    expect(qaLevelForChangedFiles([{ filename: 'src/web/styles.css' }])).toBe('deploy_check');
    expect(qaLevelForChangedFiles(null)).toBe('full');
  });

  it('treats a missing stored level as full', () => {
    expect(qaLevelOf(undefined)).toBe('full');
    expect(qaLevelOf(null)).toBe('full');
    expect(qaLevelOf('deploy_check')).toBe('deploy_check');
  });
});
