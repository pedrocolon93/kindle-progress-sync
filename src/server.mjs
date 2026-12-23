import crypto from 'node:crypto';
import http from 'node:http';
import {
  getOpenRouterConfig,
  listFreeOpenRouterModels,
  setOpenRouterConfig,
  testOpenRouter,
} from './ai/resolver.mjs';
import { config } from './config.mjs';
import { getRecentLogs, listBooks, updateBookMapping } from './db.mjs';
import {
  completeKindleOAuthSession,
  createKindleOAuthSession,
  deregisterKindleDevice,
  hasDevice,
  loadDevice,
} from './kindle/auth.mjs';
import { GoodreadsClient } from './providers/goodreads.mjs';
import { StoryGraphClient } from './providers/storygraph.mjs';
import { clearProviderCooldown, getProviderCooldown } from './rate-limit.mjs';
import { aiMatchAllUnmatched, aiResolveAndMatchBook, getLiveStatus, isMatchingAll, isSyncing, runSync } from './sync.mjs';

// Ephemeral in-memory map for pending Kindle OAuth browser handshakes
const pendingOAuthSessions = new Map();

function makeSessionToken(password) {
  return crypto.createHmac('sha256', `kps-session:${password}`).update('authenticated').digest('hex');
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function isAuthorized(req) {
  if (!config.dashboardPassword) return true;
  const cookies = parseCookies(req.headers.cookie || '');
  const expected = makeSessionToken(config.dashboardPassword);
  return cookies.kps_auth === expected;
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, html, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
  });
  res.end(html);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function renderLoginHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Sign In — Kindle Progress Sync</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0d1117; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .box { width: 340px; padding: 28px; border-radius: 14px; background: #161b22; border: 1px solid #30363d; }
  h1 { margin: 0 0 6px; font-size: 20px; }
  p { margin: 0 0 18px; color: #8b949e; font-size: 13px; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-size: 14px; margin-bottom: 12px; }
  button { width: 100%; padding: 10px; border-radius: 8px; border: 0; background: #1db954; color: #051b0d; font-weight: 700; font-size: 14px; cursor: pointer; }
  .err { color: #f85149; font-size: 13px; margin-top: 10px; min-height: 18px; }
</style>
</head>
<body>
  <form class="box" onsubmit="doLogin(event)">
    <h1>Kindle Progress Sync</h1>
    <p>Enter your dashboard password to continue.</p>
    <input type="password" id="pw" placeholder="Dashboard password" autofocus required />
    <button type="submit">Sign In</button>
    <div class="err" id="err"></div>
  </form>
<script>
async function doLogin(e) {
  e.preventDefault();
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: document.getElementById('pw').value }),
  });
  if (res.ok) location.reload();
  else document.getElementById('err').textContent = 'Invalid password';
}
</script>
</body>
</html>`;
}

function renderDashboardHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Kindle Progress Sync</title>
<style>
  :root {
    --bg: #0d1117; --card: #161b22; --border: #30363d;
    --text: #e6edf3; --muted: #8b949e; --accent: #1db954; --accent-dark: #072010;
    --warn: #d29922; --danger: #f85149; --blue: #58a6ff;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.45; }
  .wrap { max-width: 1120px; margin: 28px auto; padding: 0 18px 60px; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; }
  h1 { margin: 0; font-size: 22px; letter-spacing: -0.02em; }
  h2 { margin: 0 0 10px; font-size: 15px; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .pill { padding: 4px 10px; border-radius: 999px; font-size: 12px; border: 1px solid var(--border); background: var(--card); }
  .pill.ok { background: #1db95420; border-color: #1db95466; color: #3fb950; }
  .pill.warn { background: #d2992220; border-color: #d2992266; color: #e3b341; }
  button { padding: 7px 13px; border-radius: 8px; border: 1px solid var(--border); background: #21262d; color: var(--text); cursor: pointer; font-weight: 600; font-size: 13px; }
  button:hover { border-color: #8b949e; }
  button.primary { background: var(--accent); color: var(--accent-dark); border-color: var(--accent); }
  button.primary:hover { filter: brightness(1.08); }
  button.sm { padding: 4px 9px; font-size: 12px; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 14px; margin: 18px 0; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
  .muted { color: var(--muted); font-size: 12px; }
  input[type=text], input[type=password], input[type=email], textarea {
    width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--bg); color: var(--text); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
  }
  .row { display: flex; gap: 8px; align-items: center; margin-top: 8px; flex-wrap: wrap; }
  .tabs { display: flex; gap: 6px; margin-bottom: 10px; }
  .tab { padding: 4px 10px; border-radius: 6px; font-size: 12px; background: transparent; border: 1px solid var(--border); color: var(--muted); }
  .tab.active { background: #21262d; color: var(--text); border-color: var(--blue); }
  table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  th { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; background: #12171e; }
  tr:last-child td { border-bottom: 0; }
  .pbar { width: 92px; height: 7px; background: #21262d; border-radius: 99px; overflow: hidden; margin-top: 4px; }
  .pbar > div { height: 100%; background: var(--accent); }
  .badge-done { display: inline-block; padding: 2px 7px; border-radius: 99px; font-size: 11px; font-weight: 700; background: #1db95428; color: #3fb950; border: 1px solid #1db95466; margin-left: 4px; }
  .id-input { width: 128px !important; padding: 5px 7px !important; }
  details { margin-top: 6px; }
  summary { cursor: pointer; font-size: 12px; color: var(--blue); }
  a { color: var(--blue); }
  .live-banner { display: none; align-items: center; gap: 12px; padding: 11px 14px; border-radius: 10px; background: #1db95418; border: 1px solid #1db95466; margin-bottom: 10px; font-size: 13px; }
  .live-banner.ai { background: #58a6ff18; border-color: #58a6ff66; }
  .live-banner.active { display: flex; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--accent); animation: pulse 1.2s infinite; flex-shrink: 0; }
  .live-banner.ai .dot { background: var(--blue); }
  @keyframes pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.35; transform: scale(0.8); } }
  .live-bar { flex: 0 0 150px; height: 7px; background: #21262d; border-radius: 99px; overflow: hidden; }
  .live-bar > div { height: 100%; background: var(--accent); transition: width 0.3s ease; }
  .live-banner.ai .live-bar > div { background: var(--blue); }
  @media (max-width: 780px) { .grid { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Kindle Progress Sync</h1>
      <div class="bar" id="statusBar" style="margin-top:6px">Loading...</div>
    </div>
    <div class="bar">
      <select id="pollMax" title="How many recent Kindle books to poll" style="padding:7px 8px;border-radius:8px;border:1px solid var(--border);background:#21262d;color:var(--text);font-size:13px">
        <option value="40" selected>Poll 40</option>
        <option value="100">Poll 100</option>
        <option value="500">Poll All (500)</option>
      </select>
      <button class="primary" id="syncBtn" onclick="triggerSync(false)">Sync Now</button>
      <button onclick="triggerSync(true)">Poll Kindle Only</button>
      <button id="matchAllBtn" onclick="triggerMatchAll()">✨ AI Match Unmatched</button>
    </div>
  </header>
  <div class="live-banner" id="syncBanner">
    <span class="dot"></span>
    <span id="syncBannerText" style="flex:1"></span>
    <span class="muted" id="syncBannerPct" style="min-width:34px;text-align:right"></span>
    <div class="live-bar"><div id="syncBannerFill" style="width:0%"></div></div>
  </div>
  <div class="live-banner ai" id="matchBanner">
    <span class="dot"></span>
    <span id="matchBannerText" style="flex:1"></span>
    <span class="muted" id="matchBannerPct" style="min-width:34px;text-align:right"></span>
    <div class="live-bar"><div id="matchBannerFill" style="width:0%"></div></div>
  </div>
  <div class="muted" id="syncMsg" style="min-height:18px;margin-bottom:8px"></div>

  <div class="grid">
    <!-- Kindle Connection -->
    <div class="card">
      <h2>1. Kindle Account (Whispersync)</h2>
      <div class="muted" id="kindleInfo">Checking device status...</div>
      <div class="row">
        <button onclick="startKindleOAuth()">Connect / Re-register Kindle</button>
        <button onclick="deregisterKindle()">Deregister</button>
      </div>
      <div id="kindleOAuthBox" style="display:none;margin-top:10px">
        <div class="muted" style="margin-bottom:6px">
          Step 1: <a id="kindleOAuthLink" href="#" target="_blank" rel="noopener">Open Amazon Sign-In in a new tab</a> (passkey & 2FA supported).<br/>
          Step 2: After signing in, copy the full <code>https://www.amazon.com/?openid.oa2.authorization_code=...</code> URL and paste it below:
        </div>
        <input type="text" id="kindleRedirectUrl" placeholder="Paste full redirected amazon.com URL here..." />
        <div class="row">
          <button class="primary sm" onclick="finishKindleOAuth()">Complete Registration</button>
          <span class="muted" id="kindleMsg"></span>
        </div>
      </div>
    </div>

    <!-- OpenRouter AI Matcher -->
    <div class="card">
      <h2>2. AI Title & ISBN Matcher (OpenRouter)</h2>
      <div class="muted" style="margin-bottom:8px">Uses free public book catalogs (Open Library + Google Books) + an OpenRouter model to clean messy filenames & find missing ISBNs.</div>
      <input type="password" id="orKey" placeholder="OpenRouter API key (sk-or-v1-...)" />
      <div class="row">
        <select id="orModel" style="flex:1;padding:8px 10px;border-radius:8px;border:1px solid var(--border);background:var(--bg);color:var(--text);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px">
          <option value="nvidia/nemotron-3.5-lightning:free">nvidia/nemotron-3.5-lightning:free (Default)</option>
        </select>
      </div>
      <label class="row muted" style="cursor:pointer">
        <input type="checkbox" id="orWeb" /> Enable OpenRouter web search plugin (<code>:online</code>)
      </label>
      <div class="row">
        <button class="primary sm" onclick="saveOpenRouter()">Save</button>
        <button class="sm" onclick="testOpenRouter()">Test</button>
        <span class="muted" id="orMsg"></span>
      </div>
    </div>

    <!-- Goodreads -->
    <div class="card">
      <h2>3. Goodreads</h2>
      <textarea id="grCookie" rows="2" placeholder="Paste full Cookie header from goodreads.com..."></textarea>
      <details>
        <summary>How to get your Goodreads cookie</summary>
        <div class="muted" style="margin-top:4px">
          1. Log into <a href="https://www.goodreads.com" target="_blank" rel="noopener">goodreads.com</a> in Chrome/Safari.<br/>
          2. Open DevTools → Network → refresh → click the first <code>www.goodreads.com</code> request.<br/>
          3. Copy the entire <code>Cookie</code> request header and paste it above.
        </div>
      </details>
      <div class="row">
        <button class="primary sm" onclick="saveCookie('goodreads')">Save Cookie</button>
        <button class="sm" onclick="testProvider('goodreads')">Test</button>
        <span class="muted" id="grMsg"></span>
      </div>
    </div>

    <!-- StoryGraph -->
    <div class="card">
      <h2>4. The StoryGraph</h2>
      <div class="tabs">
        <button class="tab active" id="sgTabLogin" onclick="switchSgTab('login')">Email & Password</button>
        <button class="tab" id="sgTabCookie" onclick="switchSgTab('cookie')">Paste Cookie (Cloudflare fallback)</button>
      </div>
      <div id="sgLoginPane">
        <input type="email" id="sgEmail" placeholder="StoryGraph email" style="margin-bottom:6px" />
        <input type="password" id="sgPass" placeholder="StoryGraph password" />
        <div class="row">
          <button class="primary sm" onclick="loginStoryGraph()">Sign In</button>
          <button class="sm" onclick="testProvider('storygraph')">Test</button>
          <span class="muted" id="sgMsg"></span>
        </div>
      </div>
      <div id="sgCookiePane" style="display:none">
        <textarea id="sgCookie" rows="2" placeholder="_storygraph_session=...; remember_user_token=..."></textarea>
        <div class="row">
          <button class="primary sm" onclick="saveCookie('storygraph')">Save Cookie</button>
          <button class="sm" onclick="testProvider('storygraph')">Test</button>
          <span class="muted" id="sgMsg2"></span>
        </div>
      </div>
    </div>
  </div>

  <div class="bar" style="justify-content:space-between;margin-top:22px">
    <h2 style="margin:0">Tracked Kindle Books</h2>
    <label class="muted" style="cursor:pointer"><input type="checkbox" id="showAllBooks" onchange="load()" /> Show 0% / unopened books too</label>
  </div>
  <table>
    <thead>
      <tr>
        <th>Book</th>
        <th>Kindle Progress</th>
        <th>Goodreads</th>
        <th>StoryGraph</th>
        <th>Actions</th>
      </tr>
    </thead>
    <tbody id="booksBody"></tbody>
  </table>

  <h2 style="margin-top:26px">Recent Sync Log</h2>
  <table>
    <thead><tr><th>Time</th><th>Provider</th><th>Action</th><th>Status</th><th>Detail</th></tr></thead>
    <tbody id="logsBody"></tbody>
  </table>
</div>

<script>
let currentOAuthId = null;
let freeModelsLoaded = false;

async function ensureFreeModels(selectedModel) {
  const sel = document.getElementById('orModel');
  if (!freeModelsLoaded) {
    freeModelsLoaded = true;
    try {
      const models = await fetch('/api/openrouter/free-models').then(r => r.json());
      if (Array.isArray(models) && models.length) {
        const list = selectedModel && !models.includes(selectedModel) ? [selectedModel, ...models] : models;
        sel.innerHTML = list.map(m =>
          '<option value="' + esc(m) + '">' + esc(m) + (m === 'nvidia/nemotron-3.5-lightning:free' ? ' (Default)' : '') + '</option>'
        ).join('');
      }
    } catch {}
  }
  if (selectedModel) sel.value = selectedModel;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function switchSgTab(mode) {
  document.getElementById('sgLoginPane').style.display = mode === 'login' ? '' : 'none';
  document.getElementById('sgCookiePane').style.display = mode === 'cookie' ? '' : 'none';
  document.getElementById('sgTabLogin').classList.toggle('active', mode === 'login');
  document.getElementById('sgTabCookie').classList.toggle('active', mode === 'cookie');
}

async function load() {
  const showAll = document.getElementById('showAllBooks')?.checked ? '0' : '1';
  const [status, books, logs] = await Promise.all([
    fetch('/api/status').then(r => r.json()),
    fetch('/api/books?active=' + showAll).then(r => r.json()),
    fetch('/api/logs').then(r => r.json()),
  ]);

  document.getElementById('statusBar').innerHTML = [
    '<span class="pill ' + (status.kindleRegistered ? 'ok' : 'warn') + '">Kindle: ' + (status.kindleRegistered ? esc(status.kindleDeviceName || 'Connected') : 'Not connected') + '</span>',
    '<span class="pill ' + (status.goodreadsConfigured ? 'ok' : 'warn') + '">Goodreads: ' + (status.goodreadsConfigured ? 'Ready' : 'Not set') + '</span>',
    '<span class="pill ' + (status.storygraphConfigured ? 'ok' : 'warn') + '">StoryGraph: ' + (status.storygraphConfigured ? 'Ready' : 'Not set') + '</span>',
    '<span class="pill ' + (status.openrouterConfigured ? 'ok' : 'warn') + '">AI Matcher: ' + (status.openrouterConfigured ? esc(status.openrouterModel) : 'Optional') + '</span>',
    '<span class="pill">Auto-poll: ' + (status.pollIntervalMinutes > 0 ? status.pollIntervalMinutes + 'm' : 'off') + '</span>',
  ].join('');

  document.getElementById('kindleInfo').textContent = status.kindleRegistered
    ? 'Connected as "' + (status.kindleDeviceName || 'KindleProgressSync') + '" (KFX exact progress enabled).'
    : 'Not connected yet. Click below to sign in with Amazon.';

  await ensureFreeModels(status.openrouterModel || 'nvidia/nemotron-3.5-lightning:free');
  document.getElementById('orWeb').checked = Boolean(status.openrouterWebSearch);
  document.getElementById('syncBtn').disabled = status.syncing;
  document.getElementById('matchAllBtn').disabled = status.matchingAll || !status.openrouterConfigured;

  const live = status.liveStatus || {};
  const syncJob = live.sync || {};
  const matchJob = live.match || {};

  function renderBanner(prefix, job, fallbackLabel) {
    const el = document.getElementById(prefix + 'Banner');
    if (job.active) {
      el.classList.add('active');
      const pct = job.total > 0 ? Math.round((job.current / job.total) * 100) : 10;
      document.getElementById(prefix + 'BannerText').textContent = job.text || fallbackLabel;
      document.getElementById(prefix + 'BannerPct').textContent = job.total > 0 ? pct + '%' : '';
      document.getElementById(prefix + 'BannerFill').style.width = pct + '%';
    } else {
      el.classList.remove('active');
    }
  }

  renderBanner('sync', syncJob, 'Syncing in background...');
  renderBanner('match', matchJob, 'Running AI Match in background...');

  const summaries = [syncJob.lastSummary, matchJob.lastSummary].filter(Boolean);
  if (summaries.length) {
    document.getElementById('syncMsg').textContent = summaries.join('  ·  ');
  }
  if (status.syncing || status.matchingAll) {
    setTimeout(load, 2500);
  }

  const doneThreshold = status.finishedThreshold || 98;
  document.getElementById('booksBody').innerHTML = books.map(b => {
    const isDone = b.progress_percent >= doneThreshold;
    return \`
    <tr>
      <td>
        <input type="text" id="title-\${b.asin}" value="\${esc(b.title)}" style="font-family:inherit;font-weight:600;margin-bottom:4px" />
        <div class="row" style="margin-top:0">
          <input type="text" id="author-\${b.asin}" value="\${esc(b.author || '')}" placeholder="Author" style="flex:1;padding:4px 7px" />
          <input type="text" id="isbn-\${b.asin}" value="\${esc(b.isbn || '')}" placeholder="ISBN-13" style="width:125px;padding:4px 7px" />
        </div>
      </td>
      <td>
        <div><strong>\${b.progress_percent}%</strong>\${isDone ? '<span class="badge-done">Done</span>' : ''}</div>
        <div class="pbar"><div style="width:\${Math.min(100, b.progress_percent)}%"></div></div>
      </td>
      <td>
        <input class="id-input" id="gr-\${b.asin}" value="\${esc(b.goodreads_book_id || '')}" placeholder="numeric id" />
        <div class="muted">\${b.goodreads_synced_percent != null ? esc(b.goodreads_status) + ' (' + b.goodreads_synced_percent + '%)' : 'not synced'}</div>
      </td>
      <td>
        <input class="id-input" id="sg-\${b.asin}" value="\${esc(b.storygraph_book_id || '')}" placeholder="uuid" />
        <div class="muted">\${b.storygraph_synced_percent != null ? esc(b.storygraph_status) + ' (' + b.storygraph_synced_percent + '%)' : 'not synced'}</div>
      </td>
      <td>
        <div class="row" style="margin-top:0">
          <button class="sm" onclick="aiMatch('\${b.asin}', this)" title="Use AI + catalog search to resolve title/ISBN and link Goodreads & StoryGraph">✨ AI Match</button>
          <button class="sm primary" onclick="saveMap('\${b.asin}')">Save</button>
        </div>
      </td>
    </tr>\`;
  }).join('') || '<tr><td colspan="5" class="muted">No active books yet. Click "Poll Kindle Only" or "Sync Now".</td></tr>';

  document.getElementById('logsBody').innerHTML = logs.map(l => \`
    <tr>
      <td class="muted">\${esc(l.created_at)}</td>
      <td>\${esc(l.provider)}</td>
      <td>\${esc(l.action)}</td>
      <td>\${esc(l.status)}</td>
      <td class="muted">\${esc(l.detail || '')}</td>
    </tr>
  \`).join('');
}

async function startKindleOAuth() {
  const res = await fetch('/api/kindle/oauth/start', { method: 'POST' }).then(r => r.json());
  currentOAuthId = res.sessionId;
  const link = document.getElementById('kindleOAuthLink');
  link.href = res.oauthUrl;
  document.getElementById('kindleOAuthBox').style.display = '';
  document.getElementById('kindleMsg').textContent = '';
}

async function finishKindleOAuth() {
  const msg = document.getElementById('kindleMsg');
  msg.textContent = 'Registering...';
  const res = await fetch('/api/kindle/oauth/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: currentOAuthId,
      redirectUrl: document.getElementById('kindleRedirectUrl').value,
    }),
  }).then(r => r.json());
  if (res.ok) {
    msg.textContent = 'Connected as ' + res.deviceName + '!';
    document.getElementById('kindleRedirectUrl').value = '';
    load();
  } else {
    msg.textContent = 'Error: ' + (res.error || 'failed');
  }
}

async function deregisterKindle() {
  if (!confirm('Deregister this virtual Kindle device from your Amazon account?')) return;
  await fetch('/api/kindle/deregister', { method: 'POST' });
  load();
}

async function triggerSync(dryRun) {
  const msg = document.getElementById('syncMsg');
  const max = document.getElementById('pollMax')?.value || '40';
  msg.textContent = dryRun ? 'Started Kindle poll in background...' : 'Started sync in background...';
  document.getElementById('syncBtn').disabled = true;
  await fetch('/api/sync?async=1&max=' + encodeURIComponent(max) + (dryRun ? '&dryRun=1' : ''), { method: 'POST' });
  setTimeout(load, 800);
}

async function triggerMatchAll() {
  const msg = document.getElementById('syncMsg');
  const btn = document.getElementById('matchAllBtn');
  msg.textContent = 'Started batch AI Match in background...';
  btn.disabled = true;
  await fetch('/api/books/ai-match-all?async=1', { method: 'POST' });
  setTimeout(load, 800);
}

async function saveCookie(provider) {
  const el = document.getElementById(provider === 'goodreads' ? 'grCookie' : 'sgCookie');
  const msg = document.getElementById(provider === 'goodreads' ? 'grMsg' : 'sgMsg2');
  const res = await fetch('/api/credentials/' + provider, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookie: el.value }),
  }).then(r => r.json());
  el.value = '';
  msg.textContent = res.ok ? 'Saved!' : (res.error || 'Error');
  load();
}

async function loginStoryGraph() {
  const msg = document.getElementById('sgMsg');
  msg.textContent = 'Signing in...';
  const res = await fetch('/api/credentials/storygraph/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: document.getElementById('sgEmail').value,
      password: document.getElementById('sgPass').value,
    }),
  }).then(r => r.json());
  document.getElementById('sgPass').value = '';
  msg.textContent = res.ok ? 'Signed in!' : ('Failed: ' + res.error);
  load();
}

async function testProvider(provider) {
  const msg = document.getElementById(provider === 'goodreads' ? 'grMsg' : 'sgMsg');
  msg.textContent = 'Testing...';
  const res = await fetch('/api/credentials/' + provider + '/test', { method: 'POST' }).then(r => r.json());
  msg.textContent = res.ok ? 'Connected!' : ('Failed: ' + res.error);
}

async function saveOpenRouter() {
  const msg = document.getElementById('orMsg');
  const res = await fetch('/api/credentials/openrouter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      apiKey: document.getElementById('orKey').value,
      model: document.getElementById('orModel').value,
      webSearch: document.getElementById('orWeb').checked,
    }),
  }).then(r => r.json());
  document.getElementById('orKey').value = '';
  msg.textContent = res.ok ? 'Saved!' : (res.error || 'Error');
  load();
}

async function testOpenRouter() {
  const msg = document.getElementById('orMsg');
  msg.textContent = 'Testing...';
  const res = await fetch('/api/credentials/openrouter/test', { method: 'POST' }).then(r => r.json());
  msg.textContent = res.ok ? 'OK (' + res.model + ')' : ('Failed: ' + res.error);
}

async function aiMatch(asin, btn) {
  btn.disabled = true;
  btn.textContent = 'Matching...';
  try {
    const res = await fetch('/api/books/' + encodeURIComponent(asin) + '/ai-match', { method: 'POST' }).then(r => r.json());
    if (!res.ok) alert('AI Match failed: ' + (res.error || 'unknown error'));
  } finally {
    await load();
  }
}

async function saveMap(asin) {
  const title = document.getElementById('title-' + asin).value.trim();
  const author = document.getElementById('author-' + asin).value.trim();
  const isbn = document.getElementById('isbn-' + asin).value.trim();
  const gr = document.getElementById('gr-' + asin).value.trim();
  const sg = document.getElementById('sg-' + asin).value.trim();
  await fetch('/api/books/' + encodeURIComponent(asin), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, author, isbn, goodreadsBookId: gr, storygraphBookId: sg }),
  });
  load();
}

load();
</script>
</body>
</html>`;
}

export function startServer({ port = config.port, host = config.host } = {}) {
  const goodreads = new GoodreadsClient();
  const storygraph = new StoryGraphClient();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      // Public healthcheck for Caddy / App Navigator monitor
      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true });
      }

      // Login endpoint when DASHBOARD_PASSWORD is set
      if (req.method === 'POST' && pathname === '/api/login') {
        if (!config.dashboardPassword) return sendJson(res, 200, { ok: true });
        const body = await readJsonBody(req);
        if (body.password === config.dashboardPassword) {
          const token = makeSessionToken(config.dashboardPassword);
          return sendJson(
            res,
            200,
            { ok: true },
            { 'Set-Cookie': `kps_auth=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` }
          );
        }
        return sendJson(res, 401, { ok: false, error: 'Invalid password' });
      }

      if (!isAuthorized(req)) {
        if (pathname.startsWith('/api/')) {
          return sendJson(res, 401, { error: 'Unauthorized' });
        }
        return sendHtml(res, renderLoginHtml(), 401);
      }

      if (req.method === 'GET' && pathname === '/') {
        return sendHtml(res, renderDashboardHtml());
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const or = getOpenRouterConfig();
        let kindleDeviceName = null;
        if (hasDevice()) {
          try {
            kindleDeviceName = loadDevice().userDeviceName || 'Connected';
          } catch {
            kindleDeviceName = 'Connected';
          }
        }
        return sendJson(res, 200, {
          kindleRegistered: hasDevice(),
          kindleDeviceName,
          goodreadsConfigured: goodreads.isConfigured(),
          goodreadsCooldown: getProviderCooldown('goodreads'),
          storygraphConfigured: storygraph.isConfigured(),
          storygraphCooldown: getProviderCooldown('storygraph'),
          openrouterConfigured: Boolean(or.apiKey),
          openrouterModel: or.model,
          openrouterWebSearch: or.webSearch,
          finishedThreshold: config.finishedThreshold,
          syncing: isSyncing(),
          matchingAll: isMatchingAll(),
          liveStatus: getLiveStatus(),
          pollIntervalMinutes: config.pollIntervalMinutes,
        });
      }

      // In-browser Kindle OAuth registration
      if (req.method === 'POST' && pathname === '/api/kindle/oauth/start') {
        const session = createKindleOAuthSession({ domain: 'com' });
        const sessionId = crypto.randomUUID();
        pendingOAuthSessions.set(sessionId, session);
        return sendJson(res, 200, { sessionId, oauthUrl: session.oauthUrl });
      }

      if (req.method === 'POST' && pathname === '/api/kindle/oauth/complete') {
        const body = await readJsonBody(req);
        const session = pendingOAuthSessions.get(body.sessionId);
        if (!session) return sendJson(res, 400, { ok: false, error: 'OAuth session expired; start again.' });
        const dev = await completeKindleOAuthSession(session, body.redirectUrl || '');
        pendingOAuthSessions.delete(body.sessionId);
        return sendJson(res, 200, { ok: true, deviceName: dev.userDeviceName });
      }

      if (req.method === 'POST' && pathname === '/api/kindle/deregister') {
        const r = await deregisterKindleDevice();
        return sendJson(res, 200, { ok: true, status: r.status });
      }

      if (req.method === 'GET' && pathname === '/api/books') {
        const onlyActive = url.searchParams.get('active') === '1';
        const limit = Number(url.searchParams.get('limit') || 500);
        return sendJson(res, 200, listBooks({ limit, onlyActive }));
      }

      if (req.method === 'POST' && pathname === '/api/books/ai-match-all') {
        if (url.searchParams.get('async') === '1') {
          aiMatchAllUnmatched().catch((err) => console.error('AI match-all error:', err.message));
          return sendJson(res, 202, { started: true });
        }
        const result = await aiMatchAllUnmatched();
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname.startsWith('/api/books/') && pathname.endsWith('/ai-match')) {
        const asin = decodeURIComponent(pathname.slice('/api/books/'.length, -'/ai-match'.length));
        const result = await aiResolveAndMatchBook(asin);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'PATCH' && pathname.startsWith('/api/books/')) {
        const asin = decodeURIComponent(pathname.slice('/api/books/'.length));
        const body = await readJsonBody(req);
        updateBookMapping(asin, {
          title: body.title,
          author: body.author,
          isbn: body.isbn,
          goodreadsBookId: body.goodreadsBookId,
          storygraphBookId: body.storygraphBookId,
          ignored: body.ignored,
        });
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && pathname === '/api/logs') {
        return sendJson(res, 200, getRecentLogs(50));
      }

      if (req.method === 'POST' && pathname === '/api/sync') {
        const dryRun = url.searchParams.get('dryRun') === '1';
        const maxBooks = Number(url.searchParams.get('max') || 0) || undefined;
        const opts = { dryRun, ...(maxBooks ? { maxBooks } : {}) };
        if (url.searchParams.get('async') === '1') {
          runSync(opts).catch((err) => console.error('Sync error:', err.message));
          return sendJson(res, 202, { started: true });
        }
        const result = await runSync(opts);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/credentials/goodreads') {
        const body = await readJsonBody(req);
        if (!body.cookie) return sendJson(res, 400, { ok: false, error: 'Missing cookie' });
        goodreads.setCookie(body.cookie);
        clearProviderCooldown('goodreads');
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/credentials/goodreads/test') {
        return sendJson(res, 200, await goodreads.testConnection());
      }

      if (req.method === 'POST' && pathname === '/api/credentials/storygraph') {
        const body = await readJsonBody(req);
        if (!body.cookie) return sendJson(res, 400, { ok: false, error: 'Missing cookie' });
        storygraph.setCookie(body.cookie);
        clearProviderCooldown('storygraph');
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/credentials/storygraph/login') {
        const body = await readJsonBody(req);
        if (!body.email || !body.password) {
          return sendJson(res, 400, { ok: false, error: 'Email and password required' });
        }
        try {
          await storygraph.login(body.email, body.password);
          clearProviderCooldown('storygraph');
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/credentials/storygraph/test') {
        return sendJson(res, 200, await storygraph.testConnection());
      }

      if (req.method === 'GET' && pathname === '/api/openrouter/free-models') {
        const models = await listFreeOpenRouterModels();
        return sendJson(res, 200, models);
      }

      if (req.method === 'POST' && pathname === '/api/credentials/openrouter') {
        const body = await readJsonBody(req);
        setOpenRouterConfig({
          apiKey: body.apiKey,
          model: body.model,
          webSearch: body.webSearch,
        });
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/credentials/openrouter/test') {
        return sendJson(res, 200, await testOpenRouter());
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  server.listen(port, host, () => {
    console.log(`Kindle Progress Sync server listening on http://${host}:${port}`);
    if (config.pollIntervalMinutes > 0) {
      console.log(`Background polling enabled: ~every ${config.pollIntervalMinutes} minute(s) (with ±10% jitter)`);
      const scheduleNext = () => {
        const baseMs = config.pollIntervalMinutes * 60 * 1000;
        const jitterMs = Math.round(baseMs * (0.9 + Math.random() * 0.2));
        setTimeout(async () => {
          try {
            await runSync();
          } catch (err) {
            console.error('Scheduled sync error:', err.message);
          }
          scheduleNext();
        }, jitterMs).unref();
      };
      scheduleNext();
    }
  });

  return server;
}
