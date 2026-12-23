import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  issueAttachmentBytes,
  issueAttachments,
  issues,
  projects,
  workOrders,
} from '../../src/server/db/schema.js';
import { deleteExpiredDraftAttachments } from '../../src/server/services/attachments.js';
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_TOO_LARGE_MESSAGE,
  ATTACHMENT_TOO_MANY_MESSAGE,
} from '../../src/server/lib/attachments.js';

const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';

type App = ReturnType<typeof createApp>;
let app: App;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00');
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP'),
  Buffer.from('xxxx'),
]);
const PDF = Buffer.from('%PDF-1.4\n%EOF\n');

function setCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const combined = res.headers.get('set-cookie');
  return combined ? [combined] : [];
}

function cookieMap(res: Response): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of setCookies(res)) {
    const [pair] = line.split(';');
    const eqIdx = pair.indexOf('=');
    if (eqIdx > 0) map.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim());
  }
  return map;
}

function cookieHeader(map: Map<string, string>): string {
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

interface Session {
  cookie: string;
  csrfToken: string;
}

async function setupSession(): Promise<Session> {
  const res = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  expect(res.status).toBe(201);
  const cookies = cookieMap(res);
  return { cookie: cookieHeader(cookies), csrfToken: cookies.get('tb_csrf')! };
}

function authHeaders(session: Session, extra: Record<string, string> = {}): Record<string, string> {
  return {
    cookie: session.cookie,
    'x-csrf-token': session.csrfToken,
    ...extra,
  };
}

async function createProjectOk(session: Session) {
  const res = await app.request('/api/v1/projects', {
    method: 'POST',
    headers: authHeaders(session, { 'content-type': 'application/json' }),
    body: JSON.stringify({ name: 'Infra', slug: 'infra', keyPrefix: 'IS' }),
  });
  expect(res.status).toBe(201);
  return res.json();
}

async function createIssueOk(session: Session, projectId: number, extra: Record<string, unknown> = {}) {
  const res = await app.request('/api/v1/issues', {
    method: 'POST',
    headers: authHeaders(session, { 'content-type': 'application/json' }),
    body: JSON.stringify({ projectId, title: 'Task', ...extra }),
  });
  expect(res.status).toBe(201);
  return res.json();
}

async function uploadRaw(
  session: Session,
  path: string,
  filename: string,
  bytes: Buffer,
  extra: Record<string, string> = {},
): Promise<Response> {
  const url = `${path}${path.includes('?') ? '&' : '?'}filename=${encodeURIComponent(filename)}`;
  return app.request(url, {
    method: 'POST',
    headers: authHeaders(session, {
      'content-type': 'application/octet-stream',
      ...extra,
    }),
    body: new Uint8Array(bytes),
  });
}

async function countBytes(): Promise<number> {
  const rows = await testDb.select({ id: issueAttachmentBytes.attachmentId }).from(issueAttachmentBytes);
  return rows.length;
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('issue attachments', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('accepts allowed types and refuses SVG, HTML, mismatch, oversize, and a 21st file', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, project.id);

    const allowed: Array<[string, Buffer, string]> = [
      ['shot.png', PNG, 'image/png'],
      ['shot.jpg', JPEG, 'image/jpeg'],
      ['shot.gif', GIF, 'image/gif'],
      ['shot.webp', WEBP, 'image/webp'],
      ['spec.pdf', PDF, 'application/pdf'],
      ['notes.md', Buffer.from('# Title\n'), 'text/plain'],
      ['notes.txt', Buffer.from('hello'), 'text/plain'],
      ['table.csv', Buffer.from('a,b\n'), 'text/plain'],
      ['data.json', Buffer.from('{"a":1}'), 'text/plain'],
      ['app.log', Buffer.from('ok\n'), 'text/plain'],
    ];
    for (const [filename, bytes, contentType] of allowed) {
      const res = await uploadRaw(session, `/api/v1/issues/${issue.id}/attachments`, filename, bytes, {
        'content-type': 'image/svg+xml',
      });
      expect(res.status, filename).toBe(201);
      const body = await res.json();
      expect(body.contentType).toBe(contentType);
      expect(body.filename).toBe(filename);
    }

    const svg = await uploadRaw(
      session,
      `/api/v1/issues/${issue.id}/attachments`,
      'icon.svg',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    );
    expect(svg.status).toBe(400);
    expect(await svg.json()).toEqual({ error: 'SVG files are not allowed' });

    const html = await uploadRaw(
      session,
      `/api/v1/issues/${issue.id}/attachments`,
      'page.html',
      Buffer.from('<html><body>hi</body></html>'),
    );
    expect(html.status).toBe(400);
    expect(await html.json()).toEqual({ error: 'HTML files are not allowed' });

    const renamed = await uploadRaw(
      session,
      `/api/v1/issues/${issue.id}/attachments`,
      'photo.png',
      JPEG,
    );
    expect(renamed.status).toBe(400);
    expect(await renamed.json()).toEqual({ error: 'File content does not match its type' });

    const oversized = Buffer.concat([PNG, Buffer.alloc(ATTACHMENT_MAX_BYTES)]);
    const tooBig = await uploadRaw(
      session,
      `/api/v1/issues/${issue.id}/attachments`,
      'huge.png',
      oversized,
    );
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toEqual({ error: ATTACHMENT_TOO_LARGE_MESSAGE });

    for (let i = 0; i < 10; i += 1) {
      const res = await uploadRaw(
        session,
        `/api/v1/issues/${issue.id}/attachments`,
        `extra-${i}.txt`,
        Buffer.from(`file ${i}`),
      );
      expect(res.status).toBe(201);
    }

    const listed = await app.request(`/api/v1/issues/${issue.id}/attachments`, {
      headers: { cookie: session.cookie },
    });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toHaveLength(20);

    const twentyFirst = await uploadRaw(
      session,
      `/api/v1/issues/${issue.id}/attachments`,
      'too-many.txt',
      Buffer.from('nope'),
    );
    expect(twentyFirst.status).toBe(400);
    expect(await twentyFirst.json()).toEqual({ error: ATTACHMENT_TOO_MANY_MESSAGE });
  });

  it('refuses a 21st file when uploads run in parallel', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, project.id);

    for (let i = 0; i < 19; i += 1) {
      const res = await uploadRaw(
        session,
        `/api/v1/issues/${issue.id}/attachments`,
        `n-${i}.txt`,
        Buffer.from(`n${i}`),
      );
      expect(res.status).toBe(201);
    }

    const [a, b] = await Promise.all([
      uploadRaw(session, `/api/v1/issues/${issue.id}/attachments`, 'p1.txt', Buffer.from('p1')),
      uploadRaw(session, `/api/v1/issues/${issue.id}/attachments`, 'p2.txt', Buffer.from('p2')),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 400]);
    const refused = a.status === 400 ? a : b;
    expect(await refused.json()).toEqual({ error: ATTACHMENT_TOO_MANY_MESSAGE });

    const listed = await app.request(`/api/v1/issues/${issue.id}/attachments`, {
      headers: { cookie: session.cookie },
    });
    expect(await listed.json()).toHaveLength(20);
  });

  it('refuses every attachment route without a session, and mutations without CSRF', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, project.id);
    const uploaded = await uploadRaw(
      session,
      `/api/v1/issues/${issue.id}/attachments`,
      'a.txt',
      Buffer.from('hello'),
    );
    expect(uploaded.status).toBe(201);
    const attachment = await uploaded.json();

    const noSession = [
      app.request(`/api/v1/attachments?filename=a.txt`, {
        method: 'POST',
        headers: { 'x-csrf-token': session.csrfToken, cookie: `tb_csrf=${session.csrfToken}` },
        body: new Uint8Array(Buffer.from('hello')),
      }),
      app.request(`/api/v1/issues/${issue.id}/attachments?filename=a.txt`, {
        method: 'POST',
        headers: { 'x-csrf-token': session.csrfToken, cookie: `tb_csrf=${session.csrfToken}` },
        body: new Uint8Array(Buffer.from('hello')),
      }),
      app.request(`/api/v1/issues/${issue.id}/attachments`),
      app.request(`/api/v1/attachments/${attachment.id}`),
      app.request(`/api/v1/attachments/${attachment.id}`, {
        method: 'DELETE',
        headers: { 'x-csrf-token': session.csrfToken, cookie: `tb_csrf=${session.csrfToken}` },
      }),
    ];
    for (const pending of noSession) {
      expect((await pending).status).toBe(401);
    }

    const noCsrfUpload = await app.request(
      `/api/v1/issues/${issue.id}/attachments?filename=b.txt`,
      {
        method: 'POST',
        headers: { cookie: session.cookie, 'content-type': 'application/octet-stream' },
        body: new Uint8Array(Buffer.from('hello')),
      },
    );
    expect(noCsrfUpload.status).toBe(403);

    const noCsrfDraft = await app.request(`/api/v1/attachments?filename=b.txt`, {
      method: 'POST',
      headers: { cookie: session.cookie, 'content-type': 'application/octet-stream' },
        body: new Uint8Array(Buffer.from('hello')),
    });
    expect(noCsrfDraft.status).toBe(403);

    const noCsrfDelete = await app.request(`/api/v1/attachments/${attachment.id}`, {
      method: 'DELETE',
      headers: { cookie: session.cookie },
    });
    expect(noCsrfDelete.status).toBe(403);
  });

  it('sets download security headers and disposition by type', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, project.id);

    const png = await (
      await uploadRaw(session, `/api/v1/issues/${issue.id}/attachments`, 'shot.png', PNG)
    ).json();
    const pdf = await (
      await uploadRaw(session, `/api/v1/issues/${issue.id}/attachments`, 'spec.pdf', PDF)
    ).json();
    const txt = await (
      await uploadRaw(
        session,
        `/api/v1/issues/${issue.id}/attachments`,
        'data.json',
        Buffer.from('{"a":1}'),
      )
    ).json();

    const pngDl = await app.request(`/api/v1/attachments/${png.id}`, {
      headers: { cookie: session.cookie },
    });
    expect(pngDl.status).toBe(200);
    expect(pngDl.headers.get('x-content-type-options')).toBe('nosniff');
    expect(pngDl.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(pngDl.headers.get('cache-control')).toBe('private');
    expect(pngDl.headers.get('content-type')).toBe('image/png');
    expect(pngDl.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(Buffer.from(await pngDl.arrayBuffer()).equals(PNG)).toBe(true);

    const pdfDl = await app.request(`/api/v1/attachments/${pdf.id}`, {
      headers: { cookie: session.cookie },
    });
    expect(pdfDl.headers.get('content-type')).toBe('application/pdf');
    expect(pdfDl.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(pdfDl.headers.get('cache-control')).toBe('private');

    const txtDl = await app.request(`/api/v1/attachments/${txt.id}`, {
      headers: { cookie: session.cookie },
    });
    expect(txtDl.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(txtDl.headers.get('content-disposition')).toMatch(/^attachment;/);

    const form = new FormData();
    form.append('file', new Blob([PNG], { type: 'image/svg+xml' }), 'via-form.png');
    const multipart = await app.request(`/api/v1/issues/${issue.id}/attachments`, {
      method: 'POST',
      headers: authHeaders(session),
      body: form,
    });
    expect(multipart.status).toBe(201);
    expect((await multipart.json()).contentType).toBe('image/png');
  });

  it('attaches drafts in the create transaction so the first queue sees them, and deletes unused drafts after 24 hours', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);

    const draftRes = await uploadRaw(session, '/api/v1/attachments', 'draft.md', Buffer.from('# draft\n'));
    expect(draftRes.status).toBe(201);
    const draft = await draftRes.json();
    expect(draft.issueId).toBeNull();

    const issue = await createIssueOk(session, project.id, { attachmentIds: [draft.id] });
    const listed = await app.request(`/api/v1/issues/${issue.id}/attachments`, {
      headers: { cookie: session.cookie },
    });
    expect(listed.status).toBe(200);
    const files = await listed.json();
    expect(files).toHaveLength(1);
    expect(files[0].id).toBe(draft.id);
    expect(files[0].filename).toBe('draft.md');

    const [order] = await testDb.select().from(workOrders).where(eq(workOrders.issueId, issue.id));
    expect(order).toBeDefined();
    expect(order!.state).toBe('queued');

    const stale = await uploadRaw(session, '/api/v1/attachments', 'old.txt', Buffer.from('old'));
    const staleBody = await stale.json();
    await testDb
      .update(issueAttachments)
      .set({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) })
      .where(eq(issueAttachments.id, staleBody.id));

    const kept = await uploadRaw(session, '/api/v1/attachments', 'fresh.txt', Buffer.from('fresh'));
    const keptBody = await kept.json();

    const deleted = await deleteExpiredDraftAttachments(testDb, new Date());
    expect(deleted).toBe(1);

    const remaining = await testDb.select({ id: issueAttachments.id }).from(issueAttachments);
    const ids = remaining.map((row) => row.id).sort((a, b) => a - b);
    expect(ids).toContain(draft.id);
    expect(ids).toContain(keptBody.id);
    expect(ids).not.toContain(staleBody.id);
  });

  it('deletes stored bytes when a file, issue, parent issue, or project is deleted', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const parent = await createIssueOk(session, project.id, { title: 'Parent' });
    const child = await createIssueOk(session, project.id, { title: 'Child', parentId: parent.id });

    const parentFile = await (
      await uploadRaw(session, `/api/v1/issues/${parent.id}/attachments`, 'p.txt', Buffer.from('p'))
    ).json();
    await uploadRaw(session, `/api/v1/issues/${child.id}/attachments`, 'c.txt', Buffer.from('c'));
    expect(await countBytes()).toBe(2);

    const delFile = await app.request(`/api/v1/attachments/${parentFile.id}`, {
      method: 'DELETE',
      headers: authHeaders(session),
    });
    expect(delFile.status).toBe(204);
    expect(await countBytes()).toBe(1);

    await uploadRaw(session, `/api/v1/issues/${parent.id}/attachments`, 'p2.txt', Buffer.from('p2'));
    expect(await countBytes()).toBe(2);

    const delChild = await app.request(`/api/v1/issues/${child.id}`, {
      method: 'DELETE',
      headers: authHeaders(session),
    });
    expect(delChild.status).toBe(204);
    expect(await countBytes()).toBe(1);

    const delParent = await app.request(`/api/v1/issues/${parent.id}`, {
      method: 'DELETE',
      headers: authHeaders(session),
    });
    expect(delParent.status).toBe(204);
    expect(await countBytes()).toBe(0);

    const again = await createIssueOk(session, project.id, { title: 'Again' });
    await uploadRaw(session, `/api/v1/issues/${again.id}/attachments`, 'x.txt', Buffer.from('x'));
    expect(await countBytes()).toBe(1);
    await testDb.delete(projects).where(eq(projects.id, project.id));
    expect(await countBytes()).toBe(0);
    const leftover = await testDb.select().from(issueAttachmentBytes);
    expect(leftover).toHaveLength(0);
  });

  it('stores and downloads awkward filenames safely', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, project.id);
    const filename = 're"port\n/tmp/файл.txt';

    const uploaded = await uploadRaw(
      session,
      `/api/v1/issues/${issue.id}/attachments`,
      filename,
      Buffer.from('safe'),
    );
    expect(uploaded.status).toBe(201);
    const body = await uploaded.json();
    expect(body.filename).toBe(filename);

    const listed = await (
      await app.request(`/api/v1/issues/${issue.id}/attachments`, {
        headers: { cookie: session.cookie },
      })
    ).json();
    expect(listed[0].filename).toBe(filename);

    const download = await app.request(`/api/v1/attachments/${body.id}`, {
      headers: { cookie: session.cookie },
    });
    expect(download.status).toBe(200);
    const disposition = download.headers.get('content-disposition') ?? '';
    expect(disposition).toMatch(/^attachment;/);
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toContain("filename*=UTF-8''");
    expect(await download.text()).toBe('safe');
  });

  it('does not drop a draft from a newly created issue without bumping context', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const draft = await (
      await uploadRaw(session, '/api/v1/attachments', 'race.txt', Buffer.from('race'))
    ).json();

    const [created, deleted] = await Promise.all([
      app.request('/api/v1/issues', {
        method: 'POST',
        headers: authHeaders(session, { 'content-type': 'application/json' }),
        body: JSON.stringify({
          projectId: project.id,
          title: 'Race',
          attachmentIds: [draft.id],
        }),
      }),
      app.request(`/api/v1/attachments/${draft.id}`, {
        method: 'DELETE',
        headers: authHeaders(session),
      }),
    ]);

    if (created.status === 201) {
      const issue = await created.json();
      const listed = await (
        await app.request(`/api/v1/issues/${issue.id}/attachments`, {
          headers: { cookie: session.cookie },
        })
      ).json();
      const [row] = await testDb
        .select({ contextVersion: issues.contextVersion })
        .from(issues)
        .where(eq(issues.id, issue.id));
      if (deleted.status === 204 && listed.length === 0) {
        expect(row!.contextVersion).toBeGreaterThan(1);
      } else {
        expect(listed).toHaveLength(1);
        expect(listed[0].id).toBe(draft.id);
      }
    } else {
      expect(created.status).toBe(400);
      expect(deleted.status).toBe(204);
    }
  });

  it('advances contextVersion when a file is added or deleted on an issue', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, project.id);
    const [before] = await testDb
      .select({ contextVersion: issues.contextVersion })
      .from(issues)
      .where(eq(issues.id, issue.id));

    const uploaded = await (
      await uploadRaw(session, `/api/v1/issues/${issue.id}/attachments`, 'a.txt', Buffer.from('a'))
    ).json();
    const [afterAdd] = await testDb
      .select({ contextVersion: issues.contextVersion })
      .from(issues)
      .where(eq(issues.id, issue.id));
    expect(afterAdd!.contextVersion).toBe(before!.contextVersion + 1);

    const del = await app.request(`/api/v1/attachments/${uploaded.id}`, {
      method: 'DELETE',
      headers: authHeaders(session),
    });
    expect(del.status).toBe(204);
    const [afterDel] = await testDb
      .select({ contextVersion: issues.contextVersion })
      .from(issues)
      .where(eq(issues.id, issue.id));
    expect(afterDel!.contextVersion).toBe(before!.contextVersion + 2);
  });
});
