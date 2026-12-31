/**
 * SWADZY V4.1 (PHASE 2) — FREE FIREBASE CLOUD MESSAGING (FCM HTTP v1) MODULE
 * Uses the existing Firebase Service Account OAuth2 token (100% Free Spark Plan).
 * Zero paid services, zero external npm dependencies.
 */

export function isFcmVapidConfigured(env) {
  const key = String(env?.FCM_VAPID_KEY || '').trim();
  if (!key || key.length < 20) return false;
  if (/YOUR_|REPLACE_|PLACEHOLDER/i.test(key)) return false;
  return true;
}

export function sanitizeFcmToken(token) {
  const clean = String(token || '').trim();
  if (clean.length < 20 || clean.length > 512) return '';
  if (/\s/.test(clean)) return '';
  return clean;
}

export function buildFcmV1Payload({ token, title, body, url = '/index.html', tag = 'swadzy-alert', data = {} }) {
  const strData = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v !== undefined && v !== null) strData[String(k)] = String(v);
  }
  strData.url = String(url || '/index.html');
  strData.title = String(title || 'Swadzy').slice(0, 120);
  strData.body = String(body || '').slice(0, 300);
  strData.tag = String(tag || 'swadzy-alert').slice(0, 80);

  return {
    message: {
      token,
      notification: {
        title: strData.title,
        body: strData.body
      },
      data: strData,
      webpush: {
        headers: { Urgency: 'high' },
        notification: {
          title: strData.title,
          body: strData.body,
          icon: '/assets/logo/icon-192.png',
          badge: '/assets/logo/favicon.png',
          tag: strData.tag,
          renotify: true
        },
        fcm_options: {
          link: strData.url
        }
      }
    }
  };
}

/**
 * Sends FCM HTTP v1 push notifications to an array of device tokens.
 * Returns { sent, failed, invalidTokens } so dead tokens can be pruned cleanly.
 */
export async function sendFcmToTokens({ projectId, accessToken, tokens = [], title, body, url = '/index.html', tag = 'swadzy-alert', data = {} }) {
  const cleanTokens = [...new Set((tokens || []).map(sanitizeFcmToken).filter(Boolean))];
  if (!projectId || !accessToken || !cleanTokens.length) {
    return { sent: 0, failed: 0, invalidTokens: [] };
  }

  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
  let sent = 0;
  let failed = 0;
  const invalidTokens = [];

  await Promise.all(cleanTokens.map(async (token) => {
    try {
      const payload = buildFcmV1Payload({ token, title, body, url, tag, data });
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });
      if (res.ok) {
        sent++;
        return;
      }
      failed++;
      const errText = await res.text().catch(() => '');
      if (res.status === 404 || /UNREGISTERED|NOT_FOUND|INVALID_ARGUMENT|registration-token-not-registered/i.test(errText)) {
        invalidTokens.push(token);
      }
    } catch (_) {
      failed++;
    }
  }));

  return { sent, failed, invalidTokens };
}
