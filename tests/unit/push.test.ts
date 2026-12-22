import { parse as parseLegacy } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createDecipheriv, createECDH, hkdfSync, randomBytes, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { Agent, createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import webpush from 'web-push';
import { describe, expect, it } from 'vitest';
import { createWebPushSender } from '../../src/server/services/push.js';
import { createPushSubscriptionRequestSchema } from '../../src/shared/contracts.js';
import { detectPushSupport, deviceLabel } from '../../src/web/lib/push.js';

const KEYS = { p256dh: 'B'.padEnd(87, 'a'), auth: 'a'.repeat(22) };

function accepts(endpoint: string): boolean {
  return createPushSubscriptionRequestSchema.safeParse({ endpoint, keys: KEYS, label: 'x' })
    .success;
}

describe('push endpoint validation', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
    'https://fcm.googleapis.com:443/fcm/send/abc',
  ])('accepts %s', (endpoint) => {
    expect(accepts(endpoint)).toBe(true);
  });

  it.each([
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com:8443/fcm/send/abc',
    'https://localhost/abc',
    'https://127.0.0.1/abc',
    'https://[::1]/abc',
    'https://169.254.169.254/latest',
    'https://fcm.googleapis.com.evil.example/abc',
    'https://evilpush.apple.com/abc',
    'https://push.apple.com.evil.example/abc',
    'https://user:pass@fcm.googleapis.com/abc',
    'https://evil.example/?https://fcm.googleapis.com',
    'not a url',
  ])('rejects %s', (endpoint) => {
    expect(accepts(endpoint)).toBe(false);
  });

  // web-push connects to the host that `url.parse` finds.
  it('never accepts an endpoint whose host the send library reads differently', () => {
    const disagreements: string[] = [];
    for (let code = 1; code < 0x180; code += 1) {
      const char = String.fromCharCode(code);
      for (const variant of [char, encodeURIComponent(char)]) {
        for (const base of [
          `https://127.0.0.1${variant}.push.apple.com/x`,
          `https://127.0.0.1${variant}fcm.googleapis.com/x`,
          `https://fcm.googleapis.com${variant}127.0.0.1/x`,
        ]) {
          const parsed = createPushSubscriptionRequestSchema.safeParse({
            endpoint: base,
            keys: KEYS,
            label: 'x',
          });
          if (!parsed.success) continue;
          const host = parseLegacy(parsed.data.endpoint).hostname ?? '';
          if (!/(^fcm\.googleapis\.com|\.push\.apple\.com)$/.test(host)) {
            disagreements.push(`${JSON.stringify(base)} -> ${host}`);
          }
        }
      }
    }
    expect(disagreements).toEqual([]);
  });

  it('stores the normalised form, so a second parser sees the checked host', () => {
    const parsed = createPushSubscriptionRequestSchema.parse({
      endpoint: 'https://fcm.googleapis.com\\@evil.example/x',
      keys: KEYS,
      label: 'x',
    });
    expect(parsed.endpoint).toBe('https://fcm.googleapis.com/@evil.example/x');
  });
});

describe('push support detection', () => {
  const base = { maxTouchPoints: 0, standalone: false, hasPushApis: true };
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1';
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15';

  it('asks iPhone and iPad users to install first', () => {
    expect(detectPushSupport({ ...base, userAgent: iphone, hasPushApis: false })).toBe(
      'ios-needs-install',
    );
    expect(detectPushSupport({ ...base, userAgent: mac, maxTouchPoints: 5 })).toBe(
      'ios-needs-install',
    );
    expect(detectPushSupport({ ...base, userAgent: iphone, standalone: true })).toBe('supported');
  });

  it('reports desktop support by the available APIs', () => {
    expect(detectPushSupport({ ...base, userAgent: mac })).toBe('supported');
    expect(detectPushSupport({ ...base, userAgent: mac, hasPushApis: false })).toBe('unsupported');
  });

  it('names the device', () => {
    expect(deviceLabel(iphone)).toBe('Safari on iPhone');
    expect(deviceLabel(mac)).toBe('Safari on Mac');
  });
});

interface Received {
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** RFC 8291 / 8188 decryption of a single-record aes128gcm body. */
function decrypt(body: Buffer, client: ReturnType<typeof createECDH>, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idLength = body.readUInt8(20);
  const serverKey = body.subarray(21, 21 + idLength);
  const cipher = body.subarray(21 + idLength);
  const derive = (key: Buffer, hkdfSalt: Buffer, info: Buffer, length: number) =>
    Buffer.from(hkdfSync('sha256', key, hkdfSalt, info, length));
  const ikm = derive(
    client.computeSecret(serverKey),
    auth,
    Buffer.concat([Buffer.from('WebPush: info\0'), client.getPublicKey(), serverKey]),
    32,
  );
  const key = derive(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = derive(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const decipher = createDecipheriv('aes-128-gcm', key, nonce);
  decipher.setAuthTag(cipher.subarray(-16));
  const plain = Buffer.concat([decipher.update(cipher.subarray(0, -16)), decipher.final()]);
  return plain.subarray(0, plain.lastIndexOf(2)).toString('utf8');
}

async function withPushStub(
  status: number,
  run: (endpoint: string, received: Received[]) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'tb-push-'));
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1',
      '-subj', '/CN=localhost',
    ],
    { stdio: 'ignore' },
  );
  const received: Received[] = [];
  const server = createServer(
    { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(status).end();
      });
    },
  );
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    await run(`https://localhost:${String((server.address() as AddressInfo).port)}/push/1`, received);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('web push sender', () => {
  const client = createECDH('prime256v1');
  client.generateKeys();
  const auth = randomBytes(16);
  const keys = {
    p256dh: client.getPublicKey().toString('base64url'),
    auth: auth.toString('base64url'),
  };
  // The stub's certificate is self-signed.
  const sender = createWebPushSender({ agent: new Agent({ rejectUnauthorized: false }) });

  it('sends an encrypted, VAPID-signed request with a TTL', async () => {
    const vapid = webpush.generateVAPIDKeys();
    const payload = JSON.stringify({ title: 'TB-1 needs an answer', body: 'Pick one' });
    await withPushStub(201, async (endpoint, received) => {
      await sender.send({ endpoint, keys }, payload, vapid);

      const [{ headers, body }] = received as [Received];
      expect(headers['content-encoding']).toBe('aes128gcm');
      expect(headers.ttl).toBe('86400');
      expect(body.includes('needs an answer')).toBe(false);
      expect(decrypt(body, client, auth)).toBe(payload);

      const match = /^vapid t=([^,]+), k=(.+)$/.exec(String(headers.authorization))!;
      expect(match[2]).toBe(vapid.publicKey);
      const [head, claims, signature] = match[1]!.split('.') as [string, string, string];
      expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
        aud: new URL(endpoint).origin,
        sub: 'https://github.com/isatanis/taskboard',
      });
      const point = Buffer.from(vapid.publicKey, 'base64url');
      expect(
        verify(
          'sha256',
          Buffer.from(`${head}.${claims}`),
          {
            key: {
              kty: 'EC',
              crv: 'P-256',
              x: point.subarray(1, 33).toString('base64url'),
              y: point.subarray(33).toString('base64url'),
            },
            format: 'jwk',
            dsaEncoding: 'ieee-p1363',
          },
          Buffer.from(signature, 'base64url'),
        ),
      ).toBe(true);
    });
  });

  it('reports the status of a gone subscription', async () => {
    await withPushStub(410, async (endpoint) => {
      await expect(
        sender.send({ endpoint, keys }, '{}', webpush.generateVAPIDKeys()),
      ).rejects.toMatchObject({ statusCode: 410 });
    });
  });
});
