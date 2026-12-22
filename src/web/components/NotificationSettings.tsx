import { useCallback, useEffect, useState } from 'react';
import type { PushDeviceResponse, PushTestResponse } from '../../shared/contracts.js';
import { api, errorMessage } from '../api/client.js';
import {
  currentPushEnvironment,
  currentSubscription,
  detectPushSupport,
  disableThisDevice,
  enableThisDevice,
  hashEndpoint,
} from '../lib/push.js';
import { formatDate } from '../lib/workLabels.js';

export default function NotificationSettings() {
  const [support] = useState(() => detectPushSupport(currentPushEnvironment()));
  const [permission, setPermission] = useState<NotificationPermission>(() =>
    'Notification' in window ? Notification.permission : 'default',
  );
  const [devices, setDevices] = useState<PushDeviceResponse[] | null>(null);
  const [ownHash, setOwnHash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [list, subscription] = await Promise.all([
      api<PushDeviceResponse[]>('/api/v1/push/devices'),
      currentSubscription().catch(() => null),
    ]);
    setOwnHash(subscription ? await hashEndpoint(subscription.endpoint) : null);
    setDevices(list);
  }, []);

  useEffect(() => {
    load().catch((err: unknown) => setError(errorMessage(err)));
  }, [load]);

  async function run(action: () => Promise<string | null>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await action());
      await load();
    } catch (err) {
      // Browser push errors are not ApiErrors but do say what went wrong.
      setError(err instanceof Error ? err.message : errorMessage(err));
      await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  const enable = () =>
    run(async () => {
      const result = await enableThisDevice();
      setPermission(Notification.permission);
      return result === 'denied' ? null : 'Notifications are on for this device.';
    });

  const remove = (device: PushDeviceResponse) =>
    run(async () => {
      if (device.endpointHash === ownHash) await disableThisDevice();
      else await api(`/api/v1/push/devices/${String(device.id)}`, { method: 'DELETE' });
      return `${device.label} removed.`;
    });

  const sendTest = () =>
    run(async () => {
      const { sent, failed } = await api<PushTestResponse>('/api/v1/push/test', { method: 'POST' });
      return failed === 0
        ? `Test sent to ${String(sent)} ${sent === 1 ? 'device' : 'devices'}.`
        : `Test sent to ${String(sent)}; ${String(failed)} failed.`;
    });

  const enabledHere = devices?.some((device) => device.endpointHash === ownHash) ?? false;

  return (
    <section className="detail-section" aria-labelledby="settings-notifications-title">
      <h2 id="settings-notifications-title">Notifications</h2>
      <p className="state-message">
        Get a notification when an issue needs you, or when a runner stops checking in while work is
        waiting.
      </p>

      {error !== null && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      {notice !== null && (
        <p className="success-message" role="status">
          {notice}
        </p>
      )}

      {support === 'ios-needs-install' ? (
        <div className="hint-card" role="note">
          <p className="hint-card-title">Add to Home Screen first</p>
          <p>
            On iPhone and iPad, notifications work only in the installed app. In Safari, tap Share,
            then Add to Home Screen, open Taskboard from the new icon and return here.
          </p>
        </div>
      ) : support === 'unsupported' ? (
        <div className="hint-card" role="note">
          <p className="hint-card-title">Not supported here</p>
          <p>This browser cannot receive push notifications.</p>
        </div>
      ) : permission === 'denied' ? (
        <div className="hint-card" role="note">
          <p className="hint-card-title">Notifications are blocked</p>
          <p>Allow notifications for this site in your browser or system settings, then reload.</p>
        </div>
      ) : (
        devices !== null &&
        !enabledHere && (
          <div className="form-actions">
            <button type="button" className="primary-button" disabled={busy} onClick={enable}>
              Enable on this device
            </button>
          </div>
        )
      )}

      {devices === null ? (
        error === null && (
          <p className="state-message" aria-busy="true">
            Loading devices…
          </p>
        )
      ) : devices.length === 0 ? (
        <p className="state-message">No devices receive notifications yet.</p>
      ) : (
        <>
          <ul className="push-devices">
            {devices.map((device) => (
              <li key={device.id} className="token-row">
                <div className="token-row-top">
                  <span className="entity-title">{device.label}</span>
                  {device.endpointHash === ownHash && <span className="chip">This device</span>}
                </div>
                <p className="token-meta">
                  Added {formatDate(device.createdAt)}
                  {device.lastSuccessAt !== null &&
                    ` · Last delivery ${formatDate(device.lastSuccessAt)}`}
                </p>
                <div className="list-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={busy}
                    aria-label={`Remove ${device.label}`}
                    onClick={() => void remove(device)}
                  >
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <div className="form-actions">
            <button type="button" className="secondary-button" disabled={busy} onClick={sendTest}>
              Send test notification
            </button>
          </div>
        </>
      )}
    </section>
  );
}
