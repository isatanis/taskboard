import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attachmentDiskName,
  materializeAttachments,
  safeAttachmentFileName,
} from '../../runner/src/attachments.js';

const cleanups: string[] = [];
afterEach(async () => {
  while (cleanups.length) await rm(cleanups.pop()!, { recursive: true, force: true });
});

async function workspace(): Promise<{ dir: string; worktree: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'tb-attach-'));
  cleanups.push(dir);
  const worktree = join(dir, 'app');
  await mkdir(worktree);
  return { dir, worktree };
}

describe('safeAttachmentFileName', () => {
  it('strips path segments and hostile characters', () => {
    expect(safeAttachmentFileName('../../etc/passwd')).toBe('passwd');
    expect(safeAttachmentFileName('..\\..\\secret.txt')).toBe('secret.txt');
    expect(safeAttachmentFileName('re"port.txt')).toBe('re_port.txt');
    expect(safeAttachmentFileName('foo..bar.txt')).toBe('foo..bar.txt');
    expect(attachmentDiskName(12, '../../etc/passwd')).toBe('12-passwd');
  });
});

describe('materializeAttachments', () => {
  it('writes files under .attachments and skips a missing download', async () => {
    const { dir, worktree } = await workspace();
    const written = await materializeAttachments({
      workspaceDir: dir,
      worktreePaths: [worktree],
      files: [
        { id: 1, name: 'notes.md', type: 'text/plain', size: 5, issueKey: 'IS-1' },
        { id: 2, name: 'gone.txt', type: 'text/plain', size: 4, issueKey: 'IS-1' },
      ],
      download: async (id) => (id === 2 ? 'missing' : Buffer.from('hello')),
    });
    expect(written).toHaveLength(1);
    expect(written[0]!.path.endsWith(`${join('.attachments', '1-notes.md')}`)).toBe(true);
    expect(await readFile(written[0]!.path, 'utf8')).toBe('hello');
  });

  it('keeps a legal name that contains consecutive dots', async () => {
    const { dir, worktree } = await workspace();
    const written = await materializeAttachments({
      workspaceDir: dir,
      worktreePaths: [worktree],
      files: [{ id: 3, name: 'foo..bar.txt', type: 'text/plain', size: 5, issueKey: 'IS-1' }],
      download: async () => Buffer.from('hello'),
    });
    expect(written[0]!.path.endsWith(`${join('.attachments', '3-foo..bar.txt')}`)).toBe(true);
    expect(await readFile(written[0]!.path, 'utf8')).toBe('hello');
  });

  it('refuses a destination inside a worktree', async () => {
    const { worktree } = await workspace();
    await expect(
      materializeAttachments({
        workspaceDir: worktree,
        worktreePaths: [worktree],
        files: [],
        download: async () => Buffer.from('x'),
      }),
    ).rejects.toThrow(/inside a git worktree/);
  });

  it('rebuilds the directory so a stale file from an earlier run is gone', async () => {
    const { dir, worktree } = await workspace();
    await mkdir(join(dir, '.attachments'));
    await writeFile(join(dir, '.attachments', '9-old.txt'), 'stale');
    await materializeAttachments({
      workspaceDir: dir,
      worktreePaths: [worktree],
      files: [{ id: 1, name: 'notes.md', type: 'text/plain', size: 5, issueKey: 'IS-1' }],
      download: async () => Buffer.from('hello'),
    });
    await expect(readFile(join(dir, '.attachments', '9-old.txt'))).rejects.toThrow();
    expect(await readFile(join(dir, '.attachments', '1-notes.md'), 'utf8')).toBe('hello');
  });

  it('replaces a symlink .attachments directory instead of writing through it', async () => {
    const { dir, worktree } = await workspace();
    const outside = await mkdtemp(join(tmpdir(), 'tb-attach-out-'));
    cleanups.push(outside);
    await symlink(outside, join(dir, '.attachments'));
    const written = await materializeAttachments({
      workspaceDir: dir,
      worktreePaths: [worktree],
      files: [{ id: 1, name: 'notes.md', type: 'text/plain', size: 5, issueKey: 'IS-1' }],
      download: async () => Buffer.from('hello'),
    });
    expect(written[0]!.path.startsWith(await realpath(dir))).toBe(true);
    await expect(readFile(join(outside, '1-notes.md'))).rejects.toThrow();
  });

  it('works when the workspace is reached through a symlinked parent', async () => {
    const { dir } = await workspace();
    const parent = await mkdtemp(join(tmpdir(), 'tb-attach-link-'));
    cleanups.push(parent);
    const linked = join(parent, 'ws');
    await symlink(dir, linked);
    const written = await materializeAttachments({
      workspaceDir: linked,
      worktreePaths: [join(linked, 'app')],
      files: [{ id: 1, name: 'notes.md', type: 'text/plain', size: 5, issueKey: 'IS-1' }],
      download: async () => Buffer.from('hello'),
    });
    expect(written[0]!.path).toBe(join(await realpath(dir), '.attachments', '1-notes.md'));
    expect(await readFile(written[0]!.path, 'utf8')).toBe('hello');
  });
});
