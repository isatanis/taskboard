import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerServiceWorker } from '../../src/web/pwa.js';

const ROOT = resolve(import.meta.dirname, '../..');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('web app manifest', () => {
  it('declares the installability fields browsers require', () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'public/manifest.webmanifest'), 'utf8')) as {
      name: string;
      short_name: string;
      start_url: string;
      display: string;
      icons: Array<{ src: string; sizes: string; type: string }>;
    };
    expect(manifest.name).toBe('Taskboard');
    expect(manifest.short_name).toBe('Taskboard');
    expect(manifest.start_url).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.map((icon) => icon.sizes)).toEqual(
      expect.arrayContaining(['192x192', '512x512']),
    );
    for (const icon of manifest.icons) {
      expect(icon.type).toBe('image/png');
      expect(readFileSync(resolve(ROOT, `public${icon.src}`)).subarray(0, 8)).toEqual(
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      );
    }
  });
});

describe('index.html PWA tags', () => {
  it('links the manifest, theme color, and apple touch icon', () => {
    const html = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
    expect(html).toContain('rel="manifest"');
    expect(html).toContain('href="/manifest.webmanifest"');
    expect(html).toContain('name="theme-color"');
    expect(html).toContain('rel="apple-touch-icon"');
    expect(html).toContain('name="apple-mobile-web-app-capable"');
    // The topbar has no safe-area-inset-top, so it must not draw under the iOS status bar.
    expect(html).not.toContain('black-translucent');
  });
});

describe('registerServiceWorker', () => {
  it('does not register outside a production build', () => {
    const register = vi.fn();
    vi.stubGlobal('navigator', { serviceWorker: { register } });
    const addEventListener = vi.fn();
    vi.stubGlobal('window', { addEventListener });

    registerServiceWorker();

    expect(import.meta.env.PROD).toBe(false);
    expect(addEventListener).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });
});
