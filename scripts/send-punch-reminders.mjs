/**
 * Atmos HRMS — Zero-Dependency Daily Punch-In / Punch-Out FCM Reminder Script
 * Runs on GitHub Actions (Node 22, ₹0 cost) using Firebase Spark FCM HTTP v1.
 *
 * Required Environment Variable:
 *   FIREBASE_SERVICE_ACCOUNT_JSON — Full JSON content of Firebase Service Account key
 * Optional Environment Variable:
 *   REMINDER_MODE — 'in' | 'out' | 'auto' (default: 'auto' based on IST hour)
 */

import crypto from 'node:crypto';

const saRaw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
if (!saRaw) {
  console.error('ERROR: Missing FIREBASE_SERVICE_ACCOUNT_JSON secret.');
  process.exit(1);
}

const sa = JSON.parse(saRaw);
const PROJECT_ID = sa.project_id;

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64Url(
    JSON.stringify({
      iss: sa.client_email,
      scope:
        'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claim}`);
  const sig = signer
    .sign(sa.private_key, 'base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${header}.${claim}.${sig}`,
  });
  const data = await res.json();
  if (!data.access_token) {
    throw new Error(`Failed to mint OAuth token: ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

function parseFsValue(v) {
  if (!v) return undefined;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  return undefined;
}

function parseFsDoc(doc) {
  const obj = { id: doc.name.split('/').pop() };
  for (const [k, v] of Object.entries(doc.fields || {})) {
    obj[k] = parseFsValue(v);
  }
  return obj;
}

async function fetchCollection(accessToken, collectionName) {
  const docs = [];
  let pageToken = '';
  for (let i = 0; i < 10; i++) {
    const qs = pageToken ? `?pageSize=300&pageToken=${encodeURIComponent(pageToken)}` : '?pageSize=300';
    const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/${collectionName}${qs}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) throw new Error(`Firestore read failed for ${collectionName}: ${res.status}`);
    const data = await res.json();
    for (const d of data.documents || []) docs.push(parseFsDoc(d));
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return docs;
}

async function sendFcm(accessToken, token, title, body) {
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message: {
        token,
        notification: { title, body },
        data: {
          targetTab: 'punch',
          channelId: 'atmos_punch_reminders',
        },
        android: {
          priority: 'HIGH',
          notification: {
            channel_id: 'atmos_punch_reminders',
            default_sound: true,
            default_vibrate_timings: true,
            notification_priority: 'PRIORITY_MAX',
            visibility: 'PUBLIC',
          },
        },
      },
    }),
  });
  return res.ok;
}

function getIstNow() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  return {
    todayIso: `${parts.year}-${parts.month}-${parts.day}`,
    istHour: Number(parts.hour),
    weekday: parts.weekday, // Sun, Mon, ...
  };
}

async function main() {
  const { todayIso, istHour, weekday } = getIstNow();
  const requestedMode = (process.env.REMINDER_MODE || 'auto').toLowerCase();
  const mode = requestedMode === 'in' || requestedMode === 'out' ? requestedMode : istHour < 15 ? 'in' : 'out';

  console.log(`[Atmos Reminders] Date (IST): ${todayIso} (${weekday}, ${istHour}:xx) | Mode: ${mode.toUpperCase()}`);

  if (weekday === 'Sun' && requestedMode === 'auto') {
    console.log('[Atmos Reminders] Sunday weekly off — skipping.');
    return;
  }

  const accessToken = await getAccessToken();

  const [holidays, tokens, employees, leaves, attendance] = await Promise.all([
    fetchCollection(accessToken, 'holidays'),
    fetchCollection(accessToken, 'fcmTokens'),
    fetchCollection(accessToken, 'employees'),
    fetchCollection(accessToken, 'leaves'),
    fetchCollection(accessToken, 'attendance'),
  ]);

  if (holidays.some((h) => h.date === todayIso) && requestedMode === 'auto') {
    console.log(`[Atmos Reminders] ${todayIso} is a company holiday — skipping.`);
    return;
  }

  // Index active employees by authUid & employeeCode
  const activeEmpByUid = new Map();
  const activeEmpByCode = new Map();
  for (const e of employees) {
    if (String(e.status || 'Active').toLowerCase() === 'inactive') continue;
    if (e.authUid) activeEmpByUid.set(e.authUid, e);
    if (e.employeeCode) activeEmpByCode.set(String(e.employeeCode).trim().toUpperCase(), e);
  }

  // Approved leaves covering today
  const onLeaveCodes = new Set();
  const onLeaveUids = new Set();
  for (const lv of leaves) {
    if (lv.status !== 'approved') continue;
    if (lv.startDate <= todayIso && todayIso <= lv.endDate) {
      if (lv.employeeCode) onLeaveCodes.add(String(lv.employeeCode).trim().toUpperCase());
      if (lv.ownerId) onLeaveUids.add(lv.ownerId);
    }
  }

  // Today's IN and OUT punches
  const punchedInCodes = new Set();
  const punchedInUids = new Set();
  const punchedOutCodes = new Set();
  const punchedOutUids = new Set();
  for (const r of attendance) {
    if (r.date !== todayIso) continue;
    const code = String(r.employeeCode || '').trim().toUpperCase();
    if (r.type === 'in') {
      if (code) punchedInCodes.add(code);
      if (r.ownerId) punchedInUids.add(r.ownerId);
    } else if (r.type === 'out') {
      if (code) punchedOutCodes.add(code);
      if (r.ownerId) punchedOutUids.add(r.ownerId);
    }
  }

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const t of tokens) {
    if (!t.token) continue;
    const code = String(t.employeeCode || '').trim().toUpperCase();
    const uid = t.uid || t.id;
    const emp = activeEmpByUid.get(uid) || (code ? activeEmpByCode.get(code) : null);

    // Skip inactive employees
    if (employees.length > 0 && !emp) {
      skipped++;
      continue;
    }

    // Skip employees on approved leave today
    if (onLeaveUids.has(uid) || (code && onLeaveCodes.has(code))) {
      skipped++;
      continue;
    }

    const hasIn = punchedInUids.has(uid) || (code && punchedInCodes.has(code));
    const hasOut = punchedOutUids.has(uid) || (code && punchedOutCodes.has(code));
    const firstName = String(emp?.fullName || t.employeeName || 'Team Member').split(' ')[0];

    let title = '';
    let body = '';

    if (mode === 'in') {
      if (hasIn) {
        skipped++;
        continue;
      }
      title = 'Punch-In Reminder — Atmos HRMS';
      body = `Good morning ${firstName}, you haven't punched IN yet today. Tap here to punch in now.`;
    } else {
      if (!hasIn || hasOut) {
        skipped++;
        continue;
      }
      title = 'Punch-Out Reminder — Atmos HRMS';
      body = `Hi ${firstName}, you are still checked IN for today. Tap here to punch OUT before leaving.`;
    }

    const ok = await sendFcm(accessToken, t.token, title, body);
    if (ok) sent++;
    else failed++;
  }

  console.log(
    `[Atmos Reminders] Done! Tokens checked: ${tokens.length} | Sent: ${sent} | Skipped: ${skipped} | Failed: ${failed}`
  );
}

main().catch((err) => {
  console.error('[Atmos Reminders] Fatal error:', err);
  process.exit(1);
});
