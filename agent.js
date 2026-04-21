/**
 * agent.js — Hawaii Travel Email → Google Sheet Agent
 *
 * Polls Gmail for Hawaii travel confirmation emails, uses Claude to extract
 * structured travel data, and appends entries to the "Main Index" Google Sheet.
 *
 * Categories (STRICT — no others allowed):
 *   食  Food/Dining
 *   住  Accommodation
 *   行  Transportation
 *   游  Sightseeing/Activities
 *
 * All timestamps are stored as UTC ISO 8601.
 *
 * Setup:
 *   1. Run: node auth.js          (one-time OAuth setup)
 *   2. cp .env.example .env       (fill in ANTHROPIC_API_KEY + GOOGLE_SPREADSHEET_ID)
 *   3. node agent.js
 */

import Anthropic from '@anthropic-ai/sdk';
import { google } from 'googleapis';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import 'dotenv/config';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATE_FILE  = join(__dirname, '.agent-state.json');

// Support multiple Gmail accounts via comma-separated token files in .env
// e.g. GMAIL_TOKEN_FILES=token.json,token-work.json
const TOKEN_FILES = (process.env.GMAIL_TOKEN_FILES ?? 'token.json')
  .split(',')
  .map(f => join(__dirname, f.trim()));

const anthropic       = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const SPREADSHEET_ID  = process.env.GOOGLE_SPREADSHEET_ID;
const SHEET_NAME      = 'Main Index';
const POLL_INTERVAL   = parseInt(process.env.POLL_INTERVAL_MINUTES ?? '15') * 60_000;

// Gmail search: Hawaii reservation emails received in the last 90 days.
// Includes Chinese keywords (夏威夷/威基基/预订) and Big Island locations (kona/kailua).
const GMAIL_QUERY =
  '(hawaii OR maui OR oahu OR kauai OR honolulu OR "big island" OR waikiki OR kona OR kailua OR 夏威夷 OR 威基基) ' +
  '(reservation OR booking OR confirmation OR confirmed OR 预订 OR "fine hotels" OR FHR) ' +
  'newer_than:60d';

// ── Claude system prompt (cached) ────────────────────────────────────────────

const SYSTEM_PROMPT = `\
You are a Hawaii travel planning assistant. Extract travel booking information \
from emails and return structured JSON.

STRICT CATEGORY RULES — use ONLY one of these four values:
- "食" — Food: restaurants, dining reservations, food tours, luau dinners
- "住" — Accommodation: hotels, resorts, Airbnb, vacation rentals, hostels
- "行" — Transportation: flights, car rentals, shuttles, ferries, airport transfers
- "游" — Sightseeing/Activities: tours, attractions, snorkeling, hiking, excursions, shows

STRICT TIME RULES:
- All datetime values MUST be UTC ISO 8601: "YYYY-MM-DDTHH:MM:SSZ"
- Hawaii Standard Time (HST) = UTC-10. Hawaii does NOT observe Daylight Saving Time.
- To convert HST → UTC: add 10 hours (e.g., 8:00 AM HST = 18:00:00Z same day)
- If timezone is unspecified for a Hawaii event, assume HST and convert to UTC
- If only a date is given with no time, use "YYYY-MM-DDT00:00:00Z"
- If date/time is completely unavailable, use null

Return ONLY valid JSON — no markdown fences, no preamble, no explanation:
{
  "entries": [
    {
      "category": "食|住|行|游",
      "event_name": "concise descriptive name",
      "location": "venue or area name, or null",
      "start_datetime": "UTC ISO 8601 string, or null",
      "end_datetime": "UTC ISO 8601 string, or null",
      "description": "1-2 sentence summary",
      "confirmation_number": "booking/confirmation code, or null",
      "price": "total cost with currency symbol, e.g. '$450.00', or null",
      "notes": "special instructions, dietary notes, or null"
    }
  ]
}

If the email contains multiple separate bookings or events, return one entry per item.
If the email has no Hawaii travel information, return: {"entries": []}`;

// ── Time helpers ─────────────────────────────────────────────────────────────

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function utcToHST(isoString) {
  if (!isoString) return { date: '', time: '', weekday: '' };
  const utc = new Date(isoString);
  const hst = new Date(utc.getTime() - 10 * 60 * 60 * 1000);
  return {
    date:    hst.toISOString().slice(0, 10),
    time:    hst.toISOString().slice(11, 16),
    weekday: WEEKDAYS_ZH[hst.getUTCDay()],
  };
}

function calcDuration(start, end) {
  if (!start || !end) return '';
  const ms = new Date(end) - new Date(start);
  if (ms <= 0) return '';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  return h > 0 ? `${h}h` : `${m}m`;
}

// ── Google OAuth2 ─────────────────────────────────────────────────────────────

function loadGoogleAuth(tokenFile) {
  const creds = JSON.parse(readFileSync(join(__dirname, 'credentials.json'), 'utf-8'));
  const { client_id, client_secret, redirect_uris } = creds.installed ?? creds.web;
  const oauth2 = new google.auth.OAuth2(client_id, client_secret, redirect_uris[0]);

  const tokens = JSON.parse(readFileSync(tokenFile, 'utf-8'));
  oauth2.setCredentials(tokens);

  // Persist refreshed tokens automatically
  oauth2.on('tokens', updated => {
    const saved = JSON.parse(readFileSync(tokenFile, 'utf-8'));
    writeFileSync(tokenFile, JSON.stringify({ ...saved, ...updated }, null, 2));
  });

  return oauth2;
}

// ── State (processed email IDs) ───────────────────────────────────────────────

function loadState() {
  if (!existsSync(STATE_FILE)) return { accounts: {} };
  const s = JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
  // Migrate old single-account format
  if (s.processedIds) return { accounts: { 'token.json': s.processedIds } };
  return s;
}

function getAccountIds(state, tokenFile) {
  const key = tokenFile.replace(__dirname + '/', '');
  state.accounts[key] ??= [];
  return state.accounts[key];
}

function saveState(state) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// ── Gmail helpers ─────────────────────────────────────────────────────────────

async function searchNewEmails(gmail, processedIds) {
  const res = await gmail.users.messages.list({
    userId: 'me',
    q: GMAIL_QUERY,
    maxResults: 50,
  });
  const messages = res.data.messages ?? [];
  return messages.filter(m => !processedIds.includes(m.id));
}

function extractBody(payload) {
  const plainParts = [];
  let htmlFallback = '';

  function walk(part) {
    if (part.mimeType === 'text/plain' && part.body?.data) {
      plainParts.push(Buffer.from(part.body.data, 'base64').toString('utf-8'));
    } else if (part.mimeType === 'text/html' && part.body?.data && !plainParts.length) {
      htmlFallback = Buffer.from(part.body.data, 'base64')
        .toString('utf-8')
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    (part.parts ?? []).forEach(walk);
  }

  walk(payload);
  return (plainParts.join('\n') || htmlFallback).slice(0, 8000);
}

async function fetchEmail(gmail, id) {
  const msg = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
  const headers = msg.data.payload.headers;
  const get = name => headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
  return {
    id,
    threadId: msg.data.threadId,
    subject:  get('Subject'),
    from:     get('From'),
    date:     get('Date'),
    body:     extractBody(msg.data.payload),
  };
}

// ── Claude analysis ───────────────────────────────────────────────────────────

async function analyzeEmail(email) {
  const stream = anthropic.messages.stream({
    model: 'claude-opus-4-7',
    max_tokens: 4096,
    thinking: { type: 'adaptive' },
    system: [
      { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
    ],
    messages: [
      {
        role: 'user',
        content:
          `Extract Hawaii travel info from this email:\n\n` +
          `Subject: ${email.subject}\n` +
          `From: ${email.from}\n` +
          `Date: ${email.date}\n\n` +
          `${email.body}`,
      },
    ],
  });

  const message = await stream.finalMessage();
  const rawText = message.content.find(b => b.type === 'text')?.text ?? '';

  // Parse JSON — Claude may occasionally wrap in backticks on non-Opus models
  try {
    return JSON.parse(rawText);
  } catch {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (match) {
      try { return JSON.parse(match[0]); } catch {}
    }
    console.warn('    ⚠ Could not parse Claude response as JSON — skipping entries.');
    return { entries: [] };
  }
}

// ── Google Sheets helpers ─────────────────────────────────────────────────────

const SHEET_HEADERS = [
  '日期', '星期', '类别', '活动名称', '地点',
  '开始 (HST)', '结束 (HST)', '时长',
  '确认号', '状态', '描述', '备注', '价格', '来源邮件', 'Gmail 链接',
];

async function ensureSheet(sheets) {
  const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  const exists = spreadsheet.data.sheets.some(s => s.properties.title === SHEET_NAME);
  if (exists) return;

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SPREADSHEET_ID,
    requestBody: {
      requests: [{ addSheet: { properties: { title: SHEET_NAME } } }],
    },
  });
  console.log(`  Created sheet tab "${SHEET_NAME}".`);
}

async function ensureHeaders(sheets) {
  await ensureSheet(sheets);

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${SHEET_NAME}'!A1:O1`,
  });
  if (res.data.values?.[0]?.length) return; // Headers already exist

  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${SHEET_NAME}'!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [SHEET_HEADERS] },
  });
  console.log('  Sheet headers initialized.');
}

// seenConfNums is a Set maintained by the caller across all emails in one poll cycle.
// Passing it in (rather than re-reading the sheet per call) prevents cross-email dedup.
async function appendEntries(sheets, entries, email, seenConfNums) {
  if (!entries.length) return;

  const unique = entries.filter(e => {
    const conf = e.confirmation_number?.trim();
    if (!conf) return true;           // no conf# — always include
    if (seenConfNums.has(conf)) return false;
    seenConfNums.add(conf);           // mark as seen so later emails in same cycle dedup
    return true;
  });

  const skipped = entries.length - unique.length;
  if (skipped > 0) console.log(`      Skipped ${skipped} duplicate(s) by confirmation number.`);
  if (!unique.length) return;

  const rows = unique.map(e => {
    const start = utcToHST(e.start_datetime);
    const end   = utcToHST(e.end_datetime);
    return [
      start.date,                                      // A: 日期
      start.weekday,                                   // B: 星期
      e.category,                                      // C: 类别
      e.event_name,                                    // D: 活动名称
      e.location ?? '',                                // E: 地点
      start.time,                                      // F: 开始 (HST)
      end.time,                                        // G: 结束 (HST)
      calcDuration(e.start_datetime, e.end_datetime),  // H: 时长
      e.confirmation_number ?? '',                     // I: 确认号
      '✅ 已确认',                                      // J: 状态
      e.description,                                   // K: 描述
      e.notes ?? '',                                   // L: 备注
      e.price ?? '',                                   // M: 价格
      `${email.subject} | ${email.from}`,              // N: 来源邮件
      `https://mail.google.com/mail/u/0/#all/${email.threadId}`, // O: Gmail 链接
    ];
  });

  await sheets.spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${SHEET_NAME}'!A:O`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows },
  });

  const dupNote = skipped > 0 ? `, ${skipped} duplicate(s) skipped` : '';
  console.log(`    → Appended ${rows.length} row(s) to "${SHEET_NAME}"${dupNote}`);
}

// ── Refresh helpers ───────────────────────────────────────────────────────────

async function clearMainIndex(sheets) {
  await ensureSheet(sheets);
  await sheets.spreadsheets.values.clear({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${SHEET_NAME}'!A:Z`,  // clear full width so no stale header cells survive
  });
  console.log(`  Cleared all data from "${SHEET_NAME}".`);
}

const SCHEDULE_SHEET   = '日程表';
const SCHEDULE_HEADERS = ['时间 (HST)', '类别', '活动名称', '地点', '时长', '确认号', '价格', '描述'];

async function buildDailySchedule(sheets) {
  // Get or create the 日程表 tab
  let spreadsheet = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  let schedSheetId = spreadsheet.data.sheets
    .find(s => s.properties.title === SCHEDULE_SHEET)?.properties.sheetId;

  if (schedSheetId == null) {
    const res = await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: SCHEDULE_SHEET } } }] },
    });
    schedSheetId = res.data.replies[0].addSheet.properties.sheetId;
    console.log(`  Created sheet tab "${SCHEDULE_SHEET}".`);
  } else {
    await sheets.spreadsheets.values.clear({
      spreadsheetId: SPREADSHEET_ID,
      range: `'${SCHEDULE_SHEET}'!A:H`,
    });
  }

  // Read Main Index data (skip header row)
  // A=日期 B=星期 C=类别 D=活动名称 E=地点 F=开始(HST) G=结束(HST) H=时长 I=确认号 J=状态 K=描述 L=备注 M=价格
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${SHEET_NAME}'!A2:O`,
  });
  const entries = (res.data.values ?? [])
    .filter(r => r[0])
    .map(r => ({
      date:     r[0] ?? '',
      weekday:  r[1] ?? '',
      category: r[2] ?? '',
      name:     r[3] ?? '',
      location: r[4] ?? '',
      startHST: r[5] ?? '',
      duration: r[7] ?? '',
      confNum:  r[8] ?? '',
      desc:     r[10] ?? '',
      price:    r[12] ?? '',
    }))
    .sort((a, b) =>
      `${a.date}T${a.startHST || '00:00'}`.localeCompare(`${b.date}T${b.startHST || '00:00'}`)
    );

  if (!entries.length) {
    console.log('  No data in Main Index — daily schedule is empty.');
    return;
  }

  // Group by date
  const byDate = new Map();
  for (const e of entries) {
    if (!byDate.has(e.date)) byDate.set(e.date, []);
    byDate.get(e.date).push(e);
  }

  // Build output rows; track 0-based row indices of date headers
  const outputRows  = [SCHEDULE_HEADERS];
  const dateHeaderRows = [];

  for (const [date, dayEntries] of byDate) {
    dateHeaderRows.push(outputRows.length);
    outputRows.push([`${date}  ${dayEntries[0].weekday}`, '', '', '', '', '', '', '']);
    for (const e of dayEntries) {
      outputRows.push([e.startHST, e.category, e.name, e.location, e.duration, e.confNum, e.price, e.desc]);
    }
    outputRows.push([]); // blank spacer between days
  }

  // Write all rows
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${SCHEDULE_SHEET}'!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: outputRows },
  });

  // Apply formatting: dark header row + light-blue date headers
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SPREADSHEET_ID,
    requestBody: {
      requests: [
        {
          repeatCell: {
            range: { sheetId: schedSheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 8 },
            cell: {
              userEnteredFormat: {
                backgroundColor: { red: 0.18, green: 0.18, blue: 0.18 },
                textFormat: { bold: true, foregroundColor: { red: 1, green: 1, blue: 1 } },
              },
            },
            fields: 'userEnteredFormat(backgroundColor,textFormat)',
          },
        },
        ...dateHeaderRows.map(rowIdx => ({
          repeatCell: {
            range: { sheetId: schedSheetId, startRowIndex: rowIdx, endRowIndex: rowIdx + 1, startColumnIndex: 0, endColumnIndex: 8 },
            cell: {
              userEnteredFormat: {
                backgroundColor: { red: 0.68, green: 0.85, blue: 0.90 },
                textFormat: { bold: true },
              },
            },
            fields: 'userEnteredFormat(backgroundColor,textFormat)',
          },
        })),
      ],
    },
  });

  console.log(`  日程表: ${byDate.size} day(s), ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}.`);
}

// ── Poll cycle ────────────────────────────────────────────────────────────────

async function pollAccount(tokenFile, sheets, state, seenConfNums) {
  const auth  = loadGoogleAuth(tokenFile);
  const gmail = google.gmail({ version: 'v1', auth });
  const label = tokenFile.split('/').pop(); // e.g. "token-work.json"

  const processedIds = getAccountIds(state, tokenFile);
  const newEmails    = await searchNewEmails(gmail, processedIds);

  if (!newEmails.length) {
    console.log(`  [${label}] No new Hawaii emails.`);
    return;
  }

  console.log(`  [${label}] Found ${newEmails.length} new email(s).`);

  for (const { id } of newEmails) {
    try {
      const email = await fetchEmail(gmail, id);
      console.log(`    Processing: "${email.subject}"`);

      const result = await analyzeEmail(email);
      const count  = result.entries?.length ?? 0;
      console.log(`      Claude extracted ${count} entr${count === 1 ? 'y' : 'ies'}.`);

      if (count > 0) {
        await appendEntries(sheets, result.entries, email, seenConfNums);
      }

      processedIds.push(id);
      if (processedIds.length > 2000) processedIds.splice(0, processedIds.length - 2000);
      saveState(state);

    } catch (err) {
      console.error(`    ✗ Error processing email ${id}: ${err.message}`);
    }
  }
}

async function poll() {
  // Use first token file's auth for Sheets (all accounts write to the same sheet)
  const sheetsAuth = loadGoogleAuth(TOKEN_FILES[0]);
  const sheets     = google.sheets({ version: 'v4', auth: sheetsAuth });

  await ensureHeaders(sheets);

  // Load existing confirmation numbers once — shared across all accounts this cycle
  const existingRes = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${SHEET_NAME}'!I2:I`,
  });
  const seenConfNums = new Set(
    (existingRes.data.values ?? []).flat().filter(v => v?.trim())
  );

  const state = loadState();
  console.log(`[${new Date().toISOString()}] Polling ${TOKEN_FILES.length} account(s)...`);

  for (const tokenFile of TOKEN_FILES) {
    await pollAccount(tokenFile, sheets, state, seenConfNums);
  }
}

// ── Entry point ───────────────────────────────────────────────────────────────

async function main() {
  if (!process.env.ANTHROPIC_API_KEY)   throw new Error('ANTHROPIC_API_KEY is not set in .env');
  if (!SPREADSHEET_ID)                  throw new Error('GOOGLE_SPREADSHEET_ID is not set in .env');
  if (!existsSync(join(__dirname, 'credentials.json'))) throw new Error('credentials.json not found — see auth.js');
  for (const f of TOKEN_FILES) {
    if (!existsSync(f)) throw new Error(`Token file not found: ${f} — run: node auth.js`);
  }

  const isRefresh = process.argv.includes('--refresh');

  if (isRefresh) {
    console.log('Hawaii Travel Agent — Full Refresh');
    console.log(`Accounts     : ${TOKEN_FILES.map(f => f.split('/').pop()).join(', ')}`);
    console.log(`Spreadsheet  : ${SPREADSHEET_ID}\n`);

    const sheetsAuth = loadGoogleAuth(TOKEN_FILES[0]);
    const sheets     = google.sheets({ version: 'v4', auth: sheetsAuth });

    console.log('Step 1/4  Clearing Main Index...');
    await clearMainIndex(sheets);

    console.log('Step 2/4  Re-initializing headers...');
    await ensureHeaders(sheets);

    console.log('Step 3/4  Reprocessing all emails...');
    writeFileSync(STATE_FILE, JSON.stringify({ accounts: {} }, null, 2));
    const state = loadState();
    const seenConfNums = new Set(); // fresh — sheet was just cleared
    for (const tokenFile of TOKEN_FILES) {
      await pollAccount(tokenFile, sheets, state, seenConfNums);
    }

    console.log('Step 4/4  Building daily schedule (日程表)...');
    await buildDailySchedule(sheets);

    console.log('\n✅ Refresh complete.');
    return;
  }

  console.log('Hawaii Travel Email Agent started');
  console.log(`Poll interval : ${POLL_INTERVAL / 60_000} min`);
  console.log(`Accounts      : ${TOKEN_FILES.map(f => f.split('/').pop()).join(', ')}`);
  console.log(`Spreadsheet  : ${SPREADSHEET_ID}`);
  console.log(`Sheet tab    : ${SHEET_NAME}\n`);

  // Run immediately, then on interval
  await poll();
  setInterval(() => poll().catch(err => console.error('Poll error:', err.message)), POLL_INTERVAL);
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
