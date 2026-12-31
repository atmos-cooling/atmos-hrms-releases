/**
 * Atmos HRMS — Smart 3-Wave Punch-In / Punch-Out FCM Reminder Script
 * Supports both Android APK and iOS Safari PWA (lock-screen high-urgency Web Push).
 * Runs on GitHub Actions (Node 22, ₹0 lifetime cost) via Firebase Spark FCM HTTP v1.
 * Uses date-filtered Firestore runQuery (single-field indexes — no composite index needed).
 */

import crypto from 'node:crypto';

const saRaw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
if (!saRaw) {
  console.error('ERROR: Missing FIREBASE_SERVICE_ACCOUNT_JSON secret.');
  process.exit(1);
}

const sa = JSON.parse(saRaw);
const PROJECT_ID = sa.project_id;
const FS_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const WEB_APP_URL = 'https://atmos-hrms.web.app';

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
    const qs = pageToken
      ? `?pageSize=300&pageToken=${encodeURIComponent(pageToken)}`
      : '?pageSize=300';
    const res = await fetch(`${FS_BASE}/${collectionName}${qs}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) throw new Error(`Firestore read failed for ${collectionName}: ${res.status}`);
    const data = await res.json();
    for (const d of data.documents || []) docs.push(parseFsDoc(d));
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return docs;
}

/**
 * Runs a single-field Firestore structuredQuery to avoid full collection scans.
 */
async function runFieldQuery(accessToken, collectionId, fieldPath, op, stringValue) {
  const res = await fetch(`${FS_BASE}:runQuery`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId }],
        where: {
          fieldFilter: {
            field: { fieldPath },
            op,
            value: { stringValue },
          },
        },
      },
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Firestore runQuery failed for ${collectionId}: ${res.status} ${errText.slice(0, 160)}`
    );
  }
  const rows = await res.json();
  return rows.filter((r) => r.document).map((r) => parseFsDoc(r.document));
}

async function sendFcm(accessToken, token, title, body, label) {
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
          title,
          body,
          targetTab: 'punch',
          channelId: 'atmos_punch_reminders',
        },
        android: {
          priority: 'HIGH',
          ttl: '1800s',
          notification: {
            channel_id: 'atmos_punch_reminders',
            default_sound: true,
            default_vibrate_timings: true,
            notification_priority: 'PRIORITY_MAX',
            visibility: 'PUBLIC',
          },
        },
        webpush: {
          headers: {
            Urgency: 'high',
            TTL: '1800',
          },
          notification: {
            title,
            body,
            icon: '/Atmos_Logo.png',
            badge: '/Atmos_Logo.png',
          },
          fcm_options: {
            link: `${WEB_APP_URL}/?tab=punch`,
          },
        },
      },
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.warn(`  [FCM Error ${res.status}] ${label}: ${errText.slice(0, 200)}`);
    return false;
  }
  return true;
}

function getIstNow() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const istHour = Number(parts.hour) % 24;
  const istMinute = Number(parts.minute);
  return {
    todayIso: `${parts.year}-${parts.month}-${parts.day}`,
    istHour,
    istMinute,
    istTotalMins: istHour * 60 + istMinute,
    weekday: parts.weekday,
  };
}

function buildWaveMessage(mode, firstName, istTotalMins) {
  if (mode === 'test') {
    return {
      waveLabel: 'TEST',
      title: 'Test Punch Reminder — Atmos HRMS',
      body: `Hi ${firstName}, your closed-app Smart 3-Wave punch reminder channel is working!`,
    };
  }

  if (mode === 'in') {
    if (istTotalMins < 10 * 60 + 15) {
      return {
        waveLabel: 'IN-W1',
        title: 'Punch-In Reminder — Atmos HRMS',
        body: `Good morning ${firstName}, you haven't punched IN yet today. Tap here to punch in.`,
      };
    }
    if (istTotalMins < 10 * 60 + 38) {
      return {
        waveLabel: 'IN-W2',
        title: '2nd Reminder: Punch In — Atmos HRMS',
        body: `Hi ${firstName}, your morning IN punch is still missing. Please punch in now to avoid late marking.`,
      };
    }
    return {
      waveLabel: 'IN-W3',
      title: 'Final Morning Punch-In Reminder',
      body: `Hi ${firstName}, this is your final morning reminder. Tap to punch IN now or apply for leave if absent.`,
    };
  }

  // Evening Punch-Out waves
  if (istTotalMins < 19 * 60 + 18) {
    return {
      waveLabel: 'OUT-W1',
      title: 'Punch-Out Reminder — Atmos HRMS',
      body: `Hi ${firstName}, you are still checked IN for today. Tap here to punch OUT before leaving.`,
    };
  }
  if (istTotalMins < 19 * 60 + 45) {
    return {
      waveLabel: 'OUT-W2',
      title: '2nd Reminder: Punch Out — Atmos HRMS',
      body: `Hi ${firstName}, don't forget to punch OUT so your full day attendance is recorded cleanly.`,
    };
  }
  return {
    waveLabel: 'OUT-W3',
    title: 'Final Punch-Out Reminder — Atmos HRMS',
    body: `Hi ${firstName}, your OUT punch for today is still pending. Tap now to complete your checkout.`,
  };
}

async function main() {
  const { todayIso, istHour, istMinute, istTotalMins, weekday } = getIstNow();
  const requestedMode = (process.env.REMINDER_MODE || 'auto').toLowerCase();
  const padMin = String(istMinute).padStart(2, '0');

  let mode;
  if (requestedMode === 'in' || requestedMode === 'out' || requestedMode === 'test') {
    mode = requestedMode;
  } else {
    // Strict IST windows for scheduled auto runs (prevents delayed GitHub crons from firing at night)
    const inMorningWindow = istTotalMins >= 9 * 60 + 30 && istTotalMins <= 12 * 60;       // 09:30 - 12:00 IST
    const inEveningWindow = istTotalMins >= 18 * 60 + 45 && istTotalMins <= 21 * 60 + 15; // 18:45 - 21:15 IST
    if (inMorningWindow) {
      mode = 'in';
    } else if (inEveningWindow) {
      mode = 'out';
    } else {
      console.log(
        `[Atmos Reminders] Date (IST): ${todayIso} (${weekday}, ${istHour}:${padMin}) | Outside active IST windows (09:30-12:00 / 18:45-21:15) -- skipping (0 Firestore reads).`
      );
      return;
    }
  }

  console.log(
    `[Atmos Reminders] Date (IST): ${todayIso} (${weekday}, ${istHour}:${padMin}) | Mode: ${mode.toUpperCase()}`
  );

  if (weekday === 'Sun' && requestedMode === 'auto') {
    console.log('[Atmos Reminders] Sunday weekly off — skipping (0 Firestore reads).');
    return;
  }

  const accessToken = await getAccessToken();

  // Check holiday first so company holidays exit after ~1 Firestore read
  if (requestedMode === 'auto') {
    const todayHolidays = await runFieldQuery(accessToken, 'holidays', 'date', 'EQUAL', todayIso);
    if (todayHolidays.length > 0) {
      console.log(`[Atmos Reminders] ${todayIso} is a company holiday — skipping.`);
      return;
    }
  }

  // Date-filtered queries for attendance & leaves keep daily reads ~4% of Spark free limit forever
  const [tokens, employees, activeLeaves, todayAttendance] = await Promise.all([
    fetchCollection(accessToken, 'fcmTokens'),
    fetchCollection(accessToken, 'employees'),
    runFieldQuery(accessToken, 'leaves', 'endDate', 'GREATER_THAN_OR_EQUAL', todayIso),
    runFieldQuery(accessToken, 'attendance', 'date', 'EQUAL', todayIso),
  ]);

  console.log(
    `[Atmos Reminders] Filtered reads -> tokens: ${tokens.length}, employees: ${employees.length}, activeLeaves: ${activeLeaves.length}, todayAttendance: ${todayAttendance.length}`
  );

  // Index active employees by authUid, employeeCode, and email
  const activeEmpByUid = new Map();
  const activeEmpByCode = new Map();
  const activeEmpByEmail = new Map();
  for (const e of employees) {
    if (String(e.status || 'Active').toLowerCase() === 'inactive') continue;
    if (e.authUid) activeEmpByUid.set(e.authUid, e);
    if (e.employeeCode) activeEmpByCode.set(String(e.employeeCode).trim().toUpperCase(), e);
    if (e.email) activeEmpByEmail.set(String(e.email).trim().toLowerCase(), e);
  }

  // Approved leaves covering today
  const onLeaveCodes = new Set();
  const onLeaveUids = new Set();
  for (const lv of activeLeaves) {
    if (String(lv.status || '').toLowerCase() !== 'approved') continue;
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
  for (const r of todayAttendance) {
    const code = String(r.employeeCode || '').trim().toUpperCase();
    const pType = String(r.type || '').trim().toLowerCase();
    if (pType === 'in') {
      if (code) punchedInCodes.add(code);
      if (r.ownerId) punchedInUids.add(r.ownerId);
    } else if (pType === 'out') {
      if (code) punchedOutCodes.add(code);
      if (r.ownerId) punchedOutUids.add(r.ownerId);
    }
  }

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const t of tokens) {
    if (!t.token) continue;
    const uid = t.uid || t.id;
    const email = String(t.email || '').trim().toLowerCase();
    const tokenCode = String(t.employeeCode || '').trim().toUpperCase();
    const emailDerivedCode = email.endsWith('@emp.atmos-hrms.local')
      ? email.split('@')[0].replace(/\.v\d+$/i, '').toUpperCase()
      : '';
    const lookupCode = tokenCode || emailDerivedCode;

    const emp =
      activeEmpByUid.get(uid) ||
      (lookupCode ? activeEmpByCode.get(lookupCode) : null) ||
      (email ? activeEmpByEmail.get(email) : null);

    const code = lookupCode || String(emp?.employeeCode || '').trim().toUpperCase();
    const platform = String(t.platform || 'android');
    const label = `${code || `uid:${uid.slice(0, 8)}`} [${platform}]`;

    const isExplicitlyInactive = employees.some(
      (e) =>
        String(e.status || 'Active').toLowerCase() === 'inactive' &&
        (e.authUid === uid ||
          (code && String(e.employeeCode || '').trim().toUpperCase() === code) ||
          (email && String(e.email || '').trim().toLowerCase() === email))
    );
    if (isExplicitlyInactive) {
      console.log(`  [Skip] ${label}: inactive employee`);
      skipped++;
      continue;
    }

    if (mode !== 'test' && (onLeaveUids.has(uid) || (code && onLeaveCodes.has(code)))) {
      console.log(`  [Skip] ${label}: approved leave today`);
      skipped++;
      continue;
    }

    const hasIn = punchedInUids.has(uid) || (code && punchedInCodes.has(code));
    const hasOut = punchedOutUids.has(uid) || (code && punchedOutCodes.has(code));

    if (mode === 'in' && hasIn) {
      console.log(`  [Skip] ${label}: already punched IN today`);
      skipped++;
      continue;
    }
    if (mode === 'out') {
      if (!hasIn) {
        console.log(`  [Skip] ${label}: no IN punch today`);
        skipped++;
        continue;
      }
      if (hasOut) {
        console.log(`  [Skip] ${label}: already punched OUT today`);
        skipped++;
        continue;
      }
    }

    const firstName = String(emp?.fullName || t.employeeName || 'Team Member').split(' ')[0];
    const { waveLabel, title, body } = buildWaveMessage(mode, firstName, istTotalMins);

    const ok = await sendFcm(accessToken, t.token, title, body, label);
    if (ok) {
      console.log(`  [Sent] ${label} (${waveLabel})`);
      sent++;
    } else {
      failed++;
    }
  }

  console.log(
    `[Atmos Reminders] Done! Tokens checked: ${tokens.length} | Sent: ${sent} | Skipped: ${skipped} | Failed: ${failed}`
  );
}

main().catch((err) => {
  console.error('[Atmos Reminders] Fatal error:', err);
  process.exit(1);
});
