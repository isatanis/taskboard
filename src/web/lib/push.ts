import type {
  CreatePushSubscriptionRequest,
  PushDeviceResponse,
  PushPublicKeyResponse,
} from '../../shared/contracts.js';
import { api, jsonInit } from '../api/client.js';

export type PushSupport = 'supported' | 'unsupported' | 'ios-needs-install';

export interface PushEnvironment {
  userAgent: string;
  maxTouchPoints: number;
  standalone: boolean;
  hasPushApis: boolean;
}

function isIos({ userAgent, maxTouchPoints }: PushEnvironment): boolean {
  // iPadOS identifies itself as a Mac; the touch screen gives it away.
  return /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

export function detectPushSupport(env: PushEnvironment): PushSupport {
  if (isIos(env) && !env.standalone) return 'ios-needs-install';
  return env.hasPushApis ? 'supported' : 'unsupported';
}

export function currentPushEnvironment(): PushEnvironment {
  return {
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    standalone:
      window.matchMedia('(display-mode: standalone)').matches ||
      (navigator as { standalone?: boolean }).standalone === true,
    hasPushApis: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
  };
}

export function deviceLabel(userAgent: string): string {
  const system = /iPhone/.test(userAgent)
    ? 'iPhone'
    : /iPad/.test(userAgent)
      ? 'iPad'
      : /Android/.test(userAgent)
        ? 'Android'
        : /Macintosh/.test(userAgent)
          ? 'Mac'
          : /Windows/.test(userAgent)
            ? 'Windows'
            : /Linux/.test(userAgent)
              ? 'Linux'
              : 'Unknown device';
  const browser = /Edg\//.test(userAgent)
    ? 'Edge'
    : /Firefox\/|FxiOS/.test(userAgent)
      ? 'Firefox'
      : /Chrome\/|CriOS/.test(userAgent)
        ? 'Chrome'
        : /Safari\//.test(userAgent)
          ? 'Safari'
          : 'Browser';
  return `${browser} on ${system}`;
}

function decodeKey(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

function sameKey(current: ArrayBuffer | null, wanted: Uint8Array): boolean {
  if (current === null) return false;
  const bytes = new Uint8Array(current);
  return bytes.length === wanted.length && bytes.every((byte, index) => byte === wanted[index]);
}

export async function hashEndpoint(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!('serviceWorker' in navigator)) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager?.getSubscription()) ?? null;
}

// `ready` never settles when no worker is registered (the dev server).
function readyRegistration(): Promise<ServiceWorkerRegistration> {
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error('The service worker is not running. Reload the page and retry.')),
        5_000,
      ),
    ),
  ]);
}

/** Call directly from a click: browsers only prompt for a user gesture. */
export async function enableThisDevice(): Promise<PushDeviceResponse | 'denied'> {
  if ((await Notification.requestPermission()) !== 'granted') return 'denied';
  const registration = await readyRegistration();
  const { publicKey } = await api<PushPublicKeyResponse>('/api/v1/push/public-key');
  const applicationServerKey = decodeKey(publicKey);
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && !sameKey(subscription.options.applicationServerKey, applicationServerKey)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey,
  });
  const { endpoint, keys } = subscription.toJSON();
  const request: CreatePushSubscriptionRequest = {
    endpoint: endpoint!,
    keys: { p256dh: keys!.p256dh!, auth: keys!.auth! },
    label: deviceLabel(navigator.userAgent),
  };
  return api<PushDeviceResponse>('/api/v1/push/devices', jsonInit('POST', request));
}

/**
 * Stops pushes to this browser. The browser side is dropped even when the
 * server cannot be reached; the push service then reports the device gone.
 */
export async function disableThisDevice(): Promise<void> {
  const subscription = await currentSubscription();
  if (!subscription) return;
  try {
    const hash = await hashEndpoint(subscription.endpoint);
    const devices = await api<PushDeviceResponse[]>('/api/v1/push/devices');
    const own = devices.find((device) => device.endpointHash === hash);
    if (own) await api(`/api/v1/push/devices/${String(own.id)}`, { method: 'DELETE' });
  } finally {
    await subscription.unsubscribe();
  }
}
