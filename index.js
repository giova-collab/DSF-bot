// Discord webhook bot for the Deployable Specialized Forces (DSF) Roblox group.
// Auto-updated message (every run): "Deployable Specialized Forces | Information" card
// with teams, chain of command, unit headquarters and documents.
// Usage: node index.js        -> continuous loop
//        node index.js --once -> one update, then exit

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(ROOT, '.env');
const STATE_FILE = path.join(ROOT, '.state.json');
const EMBLEM_FILE = path.join(ROOT, 'assets', 'dsf-emblem.png');
const EMBLEM_NAME = 'dsf-emblem.png';

if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const WEBHOOK_URL = (process.env.WEBHOOK_URL || '').trim();
const GROUP_ID = (process.env.GROUP_ID || '16181082').trim();
const POLL_SECONDS = Math.max(15, Number(process.env.POLL_SECONDS) || 300);
const ENV_MESSAGE_ID = (process.env.MESSAGE_ID || '').trim();
const ONCE = process.argv.includes('--once');
// In loop mode, stop cleanly after this many minutes (0 = run forever).
// Used by GitHub Actions to run a long job on an hourly schedule.
const RUN_MINUTES = Math.max(0, Number(process.env.RUN_MINUTES) || 0);

function parseRanks(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .map(Number)
    .filter((item) => Number.isFinite(item));
}

// DSF command: Commanding Officer, Executive Officer, Master Chief Petty Officer, Chief of Staff.
const COMMAND_RANKS = parseRanks(process.env.COMMAND_RANKS);
const COMMAND_FALLBACK = [90, 85, 80, 75];
// DSF unit headquarters: Unit Commanding Officer, Unit Executive Officer, Unit Senior Enlisted Advisor.
const UNIT_RANKS = parseRanks(process.env.UNIT_RANKS);
const UNIT_FALLBACK = [70, 65, 63];

if (!WEBHOOK_URL) {
  console.error('WEBHOOK_URL is missing: add it to the .env file');
  process.exit(1);
}

function parseWebhook(url) {
  const clean = url.split('?')[0].replace(/\/+$/, '');
  const m = clean.match(/\/api\/webhooks\/(\d+)\/([^/]+)$/);
  if (!m) throw new Error('WEBHOOK_URL is not valid');
  return { id: m[1], token: m[2], base: `https://discord.com/api/webhooks/${m[1]}/${m[2]}` };
}
const WEBHOOK = parseWebhook(WEBHOOK_URL);

const VACANT = '[ VACANT ]';
const EMBED_COLOR = 0x163a70;
const PROFILE_URL = (userId) => `https://www.roblox.com/users/${userId}/profile`;

const REFRESH_LABEL =
  POLL_SECONDS === 60
    ? 'minute'
    : POLL_SECONDS > 60 && POLL_SECONDS % 60 === 0
      ? `${POLL_SECONDS / 60} minutes`
      : `${POLL_SECONDS} seconds`;
const FOOTER = `Auto-updated every ${REFRESH_LABEL}`;

const EMBLEM = loadEmblem();

function loadEmblem() {
  try {
    return { name: EMBLEM_NAME, type: 'image/png', data: fs.readFileSync(EMBLEM_FILE) };
  } catch {
    return null;
  }
}

// DSF officers who hold a Roblox unit role but lead another DSF unit.
// They are listed in their own headquarters block instead of the MSRT one.
const OTHER_UNIT_OFFICERS = [
  { userId: '5421179878', unit: 'Special Missions Training Center (SMTC)', title: 'Commanding Officer' },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, attempt = 0) {
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'DSF-Information/1.0 (Discord webhook updater)',
    },
  });
  // Retry on rate limits and on temporary Roblox errors (5xx).
  if ((res.status === 429 || res.status >= 500) && attempt < 4) {
    const retryAfter = Number(res.headers.get('retry-after')) || 0;
    await sleep(retryAfter ? (retryAfter + 0.5) * 1000 : (attempt + 1) * 2000);
    return fetchJson(url, attempt + 1);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`HTTP ${res.status} on ${url}${text ? `: ${text.slice(0, 200)}` : ''}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function fetchRoles() {
  const data = await fetchJson(`https://groups.roblox.com/v1/groups/${GROUP_ID}/roles`);
  return Array.isArray(data.roles) ? data.roles : [];
}

// Returns Map<roleId, [{ userId, username }]>.
async function fetchMembersByRole() {
  const map = new Map();
  let cursor = '';
  for (let page = 0; page < 50; page++) {
    const url =
      `https://groups.roblox.com/v1/groups/${GROUP_ID}/users?limit=100&sortOrder=Asc` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const data = await fetchJson(url);
    for (const item of data.data || []) {
      const roleId = item?.role?.id;
      const user = item?.user;
      if (!roleId || !user?.userId || !user?.username) continue;
      if (!map.has(roleId)) map.set(roleId, []);
      map.get(roleId).push({ userId: user.userId, username: user.username });
    }
    cursor = data.nextPageCursor;
    if (!cursor) break;
  }
  return map;
}

function visibleRoles(roles) {
  // Guest (rank 0) and the base "Member" role are not part of the chain of command.
  return roles
    .filter((role) => role.rank > 0 && !role.isBase)
    .sort((a, b) => b.rank - a.rank || String(a.name).localeCompare(String(b.name)));
}

function clampDescription(text) {
  return text.length > 4096 ? text.slice(0, 4093) + '…' : text;
}

function pickRolesByRank(roles, wanted, fallbackCount) {
  const picked = wanted
    .map((rank) => roles.find((role) => role.rank === rank))
    .filter(Boolean);
  return picked.length ? picked : roles.slice(0, fallbackCount);
}

// Members of a role as "→ [name](profile)" lines, or "→ [ VACANT ]" when empty.
function memberLines(role, membersByRole, excludedUserIds = null) {
  const members = [...(membersByRole.get(role.id) || [])]
    .filter((user) => !excludedUserIds || !excludedUserIds.has(String(user.userId)))
    .sort((a, b) => a.username.localeCompare(b.username, 'en', { sensitivity: 'base' }));
  if (members.length === 0) return [`→ ${VACANT}`];
  return members.map((user) => `→ [${user.username}](${PROFILE_URL(user.userId)})`);
}

function findMember(membersByRole, userId) {
  for (const members of membersByRole.values()) {
    const found = members.find((user) => String(user.userId) === String(userId));
    if (found) return found;
  }
  return null;
}

function buildEmbeds(roles, membersByRole) {
  const visible = visibleRoles(roles);
  const command = pickRolesByRank(
    visible,
    COMMAND_RANKS.length ? COMMAND_RANKS : COMMAND_FALLBACK,
    4,
  );
  const unit = pickRolesByRank(visible, UNIT_RANKS.length ? UNIT_RANKS : UNIT_FALLBACK, 0);

  const lines = [
    'The **Deployable Specialized Forces (DSF)** are the elite, rapid-response units of the United States Coast Guard. They operate under the Department of Homeland Security and carry out high-risk maritime security, law enforcement, counterterrorism and emergency response missions at home and abroad.',
    'Roblox group: [Deployable Specialized Forces](https://www.roblox.com/communities/16181082/Deployable-Specialized-Force)',
    '',
    '**Teams within DSF**',
    '• **Maritime Safety and Security Team (MSST)** — Protects ports, waterways and coastal facilities.',
    '• **Maritime Security Response Team (MSRT)** — Tactical unit for high-risk law enforcement and counterterrorism.',
    '• **Port Security Unit (PSU)** — Deploys fast to secure ports and harbors.',
    '• **Regional Dive Lockers** — Runs dive, underwater security and salvage operations.',
    '• **National Strike Force** — [ CLOSED ]',
    '',
    '**Chain of Command**',
  ];

  if (command.length === 0) {
    lines.push(VACANT);
  }
  for (const role of command) {
    lines.push(`**${role.name}**`, ...memberLines(role, membersByRole));
  }

  const otherUserIds = new Set(OTHER_UNIT_OFFICERS.map((officer) => officer.userId));
  if (unit.length) {
    lines.push('', '**Unit Headquarters — Maritime Security Response Team**');
    for (const role of unit) {
      lines.push(`**${role.name}**`, ...memberLines(role, membersByRole, otherUserIds));
    }
  }

  const otherUnits = new Map();
  for (const officer of OTHER_UNIT_OFFICERS) {
    if (!otherUnits.has(officer.unit)) otherUnits.set(officer.unit, []);
    otherUnits.get(officer.unit).push(officer);
  }
  for (const [unitName, officers] of otherUnits) {
    lines.push('', `**Unit Headquarters — ${unitName}**`);
    for (const officer of officers) {
      const member = findMember(membersByRole, officer.userId);
      lines.push(`**${officer.title}**`);
      lines.push(member ? `→ [${member.username}](${PROFILE_URL(member.userId)})` : `→ ${VACANT}`);
    }
  }

  lines.push(
    '',
    '**Documents**',
    '• [DSF Roster and Documents](https://docs.google.com/spreadsheets/d/1__pqhhr1G-9P3MASYEdqUB3jEMaeA8UbdIU4u-syG9I/edit?usp=drivesd) — DSF roster, team assignments and documents.',
    '',
    '-# DM the ATC for any changes.',
  );

  const embed = {
    title: 'Deployable Specialized Forces | Information',
    description: clampDescription(lines.join('\n')),
    color: EMBED_COLOR,
    footer: { text: FOOTER },
  };
  if (EMBLEM) embed.thumbnail = { url: `attachment://${EMBLEM.name}` };
  return [embed];
}

async function discordRequest(method, url, payload, files) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const headers = {};
    let body;
    if (files && files.length) {
      const form = new FormData();
      form.append('payload_json', JSON.stringify(payload));
      files.forEach((file, index) => {
        form.append(`files[${index}]`, new Blob([file.data], { type: file.type }), file.name);
      });
      body = form;
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(payload);
    }

    const res = await fetch(url, { method, headers, body });
    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      const wait = (Number(data.retry_after) || 1) * 1000 + 250;
      await sleep(wait);
      continue;
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      const err = new Error(`Discord HTTP ${res.status}: ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return text ? JSON.parse(text) : null;
  }
  throw new Error('Discord: too many attempts (rate limit)');
}

function loadState() {
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
  } catch {
    state = {};
  }
  if (!state.messages || typeof state.messages !== 'object') state.messages = {};
  if (!state.messages.dsf?.messageId && ENV_MESSAGE_ID) {
    state.messages.dsf = { messageId: ENV_MESSAGE_ID, hash: '' };
  }
  return state;
}

const state = loadState();

function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function syncMessage(key, embeds) {
  const payload = { embeds, allowed_mentions: { parse: [] } };
  const files = [];
  if (EMBLEM) files.push(EMBLEM);
  if (files.length) {
    payload.attachments = files.map((file, index) => ({ id: index, filename: file.name }));
  }
  const hash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');

  if (!state.messages[key]) state.messages[key] = {};
  const entry = state.messages[key];

  if (entry.messageId && entry.hash === hash) {
    // Same content: check that the message still exists (it may have been deleted).
    try {
      await discordRequest('GET', `${WEBHOOK.base}/messages/${entry.messageId}`);
      return { action: 'unchanged', messageId: entry.messageId };
    } catch (err) {
      if (err.status !== 404) throw err;
      entry.messageId = null;
    }
  }

  let action = 'updated';
  if (entry.messageId) {
    try {
      await discordRequest('PATCH', `${WEBHOOK.base}/messages/${entry.messageId}`, payload, files);
    } catch (err) {
      if (err.status === 404) {
        // The message was deleted: create a new one.
        entry.messageId = null;
      } else {
        throw err;
      }
    }
  }

  if (!entry.messageId) {
    const message = await discordRequest('POST', `${WEBHOOK.base}?wait=true`, payload, files);
    if (!message?.id) throw new Error('Discord did not return the message id');
    entry.messageId = message.id;
    action = 'created';
  }

  entry.hash = hash;
  saveState();
  return { action, messageId: entry.messageId };
}

const stamp = () => new Date().toISOString();

async function tick() {
  try {
    const [roles, membersByRole] = await Promise.all([fetchRoles(), fetchMembersByRole()]);
    const dsf = await syncMessage('dsf', buildEmbeds(roles, membersByRole));
    console.log(`[${stamp()}] DSF Information: ${dsf.action} (id ${dsf.messageId})`);
    return true;
  } catch (err) {
    console.error(`[${stamp()}] Error: ${err.message}`);
    return false;
  }
}

if (ONCE) {
  const ok = await tick();
  process.exitCode = ok ? 0 : 1;
} else {
  const deadline = RUN_MINUTES > 0 ? Date.now() + RUN_MINUTES * 60 * 1000 : 0;
  console.log(
    `Start: group ${GROUP_ID}, update every ${POLL_SECONDS}s${RUN_MINUTES > 0 ? `, stop after ${RUN_MINUTES} minutes` : ''}`,
  );
  let timer = null;
  let stopped = false;

  const loop = async () => {
    if (stopped) return;
    await tick();
    if (stopped) return;
    const wait = POLL_SECONDS * 1000;
    if (deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        console.log(`[${stamp()}] Run time limit reached, stopping`);
        return;
      }
      timer = setTimeout(loop, Math.min(wait, remaining));
      return;
    }
    timer = setTimeout(loop, wait);
  };

  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  await loop();
}
