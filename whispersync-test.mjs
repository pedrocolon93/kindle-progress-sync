#!/usr/bin/env node
/**
 * Minimal zero-dependency Whispersync API test script (Node 20+).
 * Based on ptbrowne/whispersync-lib's Fiona/CDE protocol.
 *
 * Usage:
 *   node whispersync-test.mjs register
 *   node whispersync-test.mjs books [--pdoc-only] [--raw]
 *   node whispersync-test.mjs progress <ASIN> [PDOC|EBOK]
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { pathToFileURL } from 'node:url';

const DEVICE_FILE = path.resolve(process.cwd(), 'device.json');

const SERVERS = {
  FIRS: 'https://firs-ta-g7g.amazon.com',
  TODO: 'https://todo-ta-g7g.amazon.com',
  CDE: 'https://cde-ta-g7g.amazon.com',
};

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        flags[arg.slice(2)] = argv[++i];
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

// ---------------------------------------------------------------------------
// ADP Request Signing (matches ptbrowne/whispersync-lib RequestSigner)
// ---------------------------------------------------------------------------

export function getSigningDate() {
  return new Date().toISOString().slice(0, -5) + 'Z';
}

export function signRequest(privateKeyStr, adpToken, method, urlPath, body = '', signingDate = getSigningDate()) {
  const cleanToken = adpToken.replace(/\s+/g, '');
  const trimmedKey = privateKeyStr.trim();

  let key;
  if (trimmedKey.startsWith('-----BEGIN')) {
    key = crypto.createPrivateKey(trimmedKey);
  } else {
    const der = Buffer.from(trimmedKey.replace(/\s+/g, ''), 'base64');
    try {
      key = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    } catch {
      key = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs1' });
    }
  }

  const sigData = `${method}\n${urlPath}\n${signingDate}\n${body}\n${cleanToken}`;
  const digest = crypto.createHash('sha256').update(sigData, 'utf8').digest();
  const encrypted = crypto.privateEncrypt(
    { key, padding: crypto.constants.RSA_PKCS1_PADDING },
    digest
  );

  return `${encrypted.toString('base64')}:${signingDate}`;
}

// ---------------------------------------------------------------------------
// Minimal XML helpers (zero dependencies)
// ---------------------------------------------------------------------------

function xmlTag(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = xml.match(re);
  return m ? decodeXml(m[1].trim()) : null;
}

function xmlAllTags(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  const results = [];
  let m;
  while ((m = re.exec(xml)) !== null) {
    results.push(m[1]);
  }
  return results;
}

function decodeXml(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function escapeXml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ---------------------------------------------------------------------------
// Device storage & signed fetch
// ---------------------------------------------------------------------------

function loadDevice() {
  if (!fs.existsSync(DEVICE_FILE)) {
    console.error(`No ${path.basename(DEVICE_FILE)} found. Run:\n  node whispersync-test.mjs register`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf8'));
}

async function fionaFetch(serverBase, urlPath, device, { method = 'GET', body = '' } = {}) {
  const digest = signRequest(device.privateKey, device.adpToken, method, urlPath, body);
  const res = await fetch(serverBase + urlPath, {
    method,
    headers: {
      'User-Agent': 'Dalvik/1.2.0',
      'x-adp-authentication-token': device.adpToken.replace(/\s+/g, ''),
      'x-adp-request-digest': digest,
    },
    ...(body ? { body } : {}),
  });
  return res;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const DEVICE_TYPE = 'A3VNNDO1I14V03';
const APP_NAME = 'com.amazon.kindle';
const SOFTWARE_VERSION = '1286477811';
const APP_VERSION = SOFTWARE_VERSION;
const DEVICE_MODEL = 'Pixel 7';
const OS_VERSION = '13';

function buildClientId(serial) {
  return Buffer.from(`${serial}#${DEVICE_TYPE}`, 'utf8').toString('hex');
}

function buildDeviceSerial() {
  return crypto.randomBytes(16).toString('hex').toUpperCase();
}

async function cmdRegister(flags = {}) {
  const domain = typeof flags.domain === 'string' ? flags.domain : 'com';
  const serial = buildDeviceSerial();
  const clientId = buildClientId(serial);
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  const params = new URLSearchParams({
    'openid.oa2.client_id': `device:${clientId}`,
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.ns.oa2': 'http://www.amazon.com/ap/ext/oauth/2',
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.mode': 'checkid_setup',
    'openid.oa2.scope': 'device_auth_access',
    'openid.oa2.response_type': 'code',
    'openid.oa2.code_challenge': codeChallenge,
    'openid.oa2.code_challenge_method': 'S256',
    'openid.return_to': `https://www.amazon.${domain}/`,
    'openid.ns.pape': 'http://specs.openid.net/extensions/pape/1.0',
    'openid.pape.max_auth_age': '0',
    accountStatusPolicy: 'P1',
    pageId: 'amzn_mazama_pc_aui',
    'openid.assoc_handle': 'amzn_mazama_desktop_us',
    disableLoginPrepopulate: '1',
    language: 'en_US',
  });

  const oauthUrl = `https://www.amazon.${domain}/ap/signin?${params.toString()}`;

  if (flags.open && process.platform === 'darwin') {
    execFile('open', [oauthUrl]);
    console.log('\n1. Opened Amazon Kindle sign-in in your browser (sign in with passkey or password + 2FA).');
  } else {
    console.log('\n1. Open this URL in your browser and sign in normally (passkey / 2FA works):\n');
    console.log(oauthUrl);
  }
  console.log('\n2. After signing in, Amazon will redirect to amazon.com/?openid.oa2.authorization_code=...');
  console.log('   Copy the FULL URL from your browser address bar and paste it below.\n');

  const rl = readline.createInterface({ input, output });
  const redirected = (await rl.question('Paste redirected URL: ')).trim();
  rl.close();

  let authorizationCode;
  try {
    const parsed = new URL(redirected);
    authorizationCode = parsed.searchParams.get('openid.oa2.authorization_code');
  } catch {
    console.error('Could not parse URL. Make sure you copied the full https://... address.');
    process.exit(1);
  }

  if (!authorizationCode) {
    console.error('Could not find openid.oa2.authorization_code in that URL.');
    process.exit(1);
  }

  console.log('\nExchanging authorization code for access token...');
  const tokenRes = await fetch(`https://api.amazon.${domain}/auth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-amzn-identity-auth-domain': `api.amazon.${domain}`,
    },
    body: JSON.stringify({
      app_name: APP_NAME,
      client_domain: 'DeviceLegacy',
      client_id: clientId,
      code_algorithm: 'SHA-256',
      code_verifier: codeVerifier,
      requested_token_type: 'access_token',
      source_token: authorizationCode,
      source_token_type: 'authorization_code',
    }),
  });
  const tokenText = await tokenRes.text();
  let tokenData = null;
  try {
    tokenData = JSON.parse(tokenText);
  } catch {
    // non-JSON
  }
  if (!tokenRes.ok || !tokenData?.access_token) {
    console.error(`Token exchange failed (HTTP ${tokenRes.status}):\n`, tokenData ? JSON.stringify(tokenData, null, 2) : tokenText.slice(0, 1000));
    process.exit(1);
  }

  console.log('Registering Kindle for Android device...');
  const regBody = {
    requested_token_type: ['bearer', 'mac_dms', 'website_cookies', 'store_authentication_cookie'],
    cookies: { website_cookies: [], domain: `.amazon.${domain}` },
    registration_data: {
      domain: 'Device',
      device_type: DEVICE_TYPE,
      device_serial: serial,
      device_name: '%FIRST_NAME%%FIRST_NAME_POSSESSIVE_STRING%%DUPE_STRATEGY_1ST%Kindle for Android',
      app_name: APP_NAME,
      app_version: APP_VERSION,
      device_model: DEVICE_MODEL,
      os_version: OS_VERSION,
      software_version: SOFTWARE_VERSION,
    },
    auth_data: {},
    requested_extensions: ['device_info', 'customer_info'],
  };

  const res = await fetch(`https://api.amazon.${domain}/auth/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-amzn-identity-auth-domain': `api.amazon.${domain}`,
      Authorization: `Bearer ${tokenData.access_token}`,
      'Accept-Language': 'en-US',
      Accept: 'application/json',
    },
    body: JSON.stringify(regBody),
  });

  const rawText = await res.text();
  let data = null;
  try {
    data = JSON.parse(rawText);
  } catch {
    // non-JSON response
  }
  if (!res.ok || !data?.response?.success) {
    console.error(`Registration failed (HTTP ${res.status}):\n`, data ? JSON.stringify(data, null, 2) : rawText.slice(0, 1000));
    process.exit(1);
  }

  const success = data.response.success;
  const device = {
    domain,
    deviceSerialNumber: serial,
    deviceType: DEVICE_TYPE,
    softwareVersion: SOFTWARE_VERSION,
    userDeviceName: success.extensions?.device_info?.device_name,
    userDirectedId: success.extensions?.customer_info?.user_id,
    adpToken: success.tokens.mac_dms.adp_token,
    privateKey: success.tokens.mac_dms.device_private_key,
    accessToken: success.tokens.bearer?.access_token || tokenData.access_token,
    refreshToken: success.tokens.bearer?.refresh_token || '',
  };

  fs.writeFileSync(DEVICE_FILE, JSON.stringify(device, null, 2), { mode: 0o600 });
  console.log(`Registered "${device.userDeviceName}" and saved credentials to ${DEVICE_FILE}`);
}

async function cmdRegisterLegacy(flags = {}) {
  const rl = readline.createInterface({ input, output });
  const email = (
    (typeof flags.email === 'string' && flags.email) ||
    process.env.AMAZON_EMAIL ||
    (await rl.question('Amazon email: '))
  ).trim();
  const password = (
    (typeof flags.password === 'string' && flags.password) ||
    process.env.AMAZON_PASSWORD ||
    (await rl.question('Amazon password: '))
  ).trim();
  const otp = (
    (typeof flags.otp === 'string' && flags.otp) ||
    process.env.AMAZON_OTP ||
    (flags['no-otp'] ? '' : await rl.question('2FA OTP code (leave blank if none): '))
  ).trim();
  rl.close();

  const combinedPassword = otp ? `${password}${otp}` : password;
  const serial = crypto.randomBytes(20).toString('hex');
  const payload = `<request><parameters><deviceType>A3VNNDO1I14V03</deviceType><deviceSerialNumber>${serial}</deviceSerialNumber><email>${escapeXml(email)}</email><password>${escapeXml(combinedPassword)}</password><deviceName>%FIRST_NAME%%FIRST_NAME_POSSESSIVE_STRING%%DUPE_STRATEGY_1ST% Android</deviceName><pid>510FD7ED</pid><softwareVersion>1124597795</softwareVersion><os_version>5.0</os_version><device_model>Android Phone</device_model></parameters><softwareVersions><softwareVersion name="oem_vendor" value="Kindle"/><softwareVersion name="oem_platform" value="Redding"/><softwareVersion name="oem_version" value="kindle-android-20"/></softwareVersions></request>`;

  console.log('\nRegistering via legacy FIRS endpoint...');
  const res = await fetch(`${SERVERS.FIRS}/FirsProxy/registerDevice`, {
    method: 'POST',
    headers: {
      'Accept-Language': 'en-US',
      'Content-Type': 'text/xml',
      'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 5.0; Nexus 1)',
    },
    body: payload,
  });

  const xml = await res.text();
  if (!res.ok) {
    console.error(`Legacy registration failed (HTTP ${res.status}):\n${xml}`);
    process.exit(1);
  }

  const privateKey = xmlTag(xml, 'device_private_key');
  const adpToken = xmlTag(xml, 'adp_token');
  if (!privateKey || !adpToken) {
    console.error(`Legacy registration did not return credentials:\n${xml}`);
    process.exit(1);
  }

  const device = {
    domain: 'com',
    deviceSerialNumber: serial,
    deviceType: xmlTag(xml, 'device_type'),
    userDeviceName: xmlTag(xml, 'user_device_name'),
    userDirectedId: xmlTag(xml, 'user_directed_id'),
    privateKey,
    adpToken,
  };

  fs.writeFileSync(DEVICE_FILE, JSON.stringify(device, null, 2), { mode: 0o600 });
  console.log(`Registered "${device.userDeviceName}" and saved credentials to ${DEVICE_FILE}`);
}

async function cmdDeregister() {
  const device = loadDevice();
  const domain = device.domain || 'com';
  const res = await fetch(`https://api.amazon.${domain}/auth/deregister`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${device.accessToken}`,
    },
    body: JSON.stringify({ deregister_all_existing_accounts: false }),
  });
  const text = await res.text();
  console.log(`Deregister HTTP ${res.status}:`, text);
  if (res.ok && fs.existsSync(DEVICE_FILE)) {
    fs.unlinkSync(DEVICE_FILE);
    console.log(`Removed ${DEVICE_FILE}`);
  }
}

async function cmdBooks(flags) {
  const device = loadDevice();
  const res = await fionaFetch(SERVERS.TODO, '/FionaTodoListProxy/syncMetaData?item_count=500', device);
  const xml = await res.text();

  if (!res.ok) {
    console.error(`syncMetaData failed (HTTP ${res.status}):\n${xml.slice(0, 1000)}`);
    process.exit(1);
  }

  if (flags.includes('--raw')) {
    console.log(xml);
    return;
  }

  const pdocOnly = flags.includes('--pdoc-only');
  const addSection = xmlTag(xml, 'add_update_list') ?? xml;
  const items = xmlAllTags(addSection, 'meta_data').map((block) => ({
    asin: xmlTag(block, 'ASIN'),
    type: xmlTag(block, 'cde_contenttype') || 'UNKNOWN',
    title: xmlTag(block, 'title') || '(untitled)',
    authors: xmlAllTags(block, 'author').map(decodeXml),
  }));

  const counts = {};
  for (const item of items) counts[item.type] = (counts[item.type] || 0) + 1;
  console.log('Content types found:', counts);

  const filtered = pdocOnly ? items.filter((i) => i.type === 'PDOC') : items;
  console.log(`\nShowing ${filtered.length} item(s):\n`);
  for (const item of filtered) {
    const by = item.authors.length ? ` — ${item.authors.join(', ')}` : '';
    console.log(`[${item.type}] ${item.asin}  ${item.title}${by}`);
  }
}

async function cmdProgress(asin, contentType = 'PDOC') {
  if (!asin) {
    console.error('Usage: node whispersync-test.mjs progress <ASIN> [PDOC|EBOK]');
    process.exit(1);
  }
  const device = loadDevice();

  // 1. Fetch sidecar to get guid + raw binary inspection
  const sidecarPath = `/FionaCDEServiceEngine/sidecar?type=${encodeURIComponent(contentType)}&key=${encodeURIComponent(asin)}`;
  console.log(`GET ${SERVERS.CDE}${sidecarPath}`);
  const sidecarRes = await fionaFetch(SERVERS.CDE, sidecarPath, device);
  const sidecarBuf = Buffer.from(await sidecarRes.arrayBuffer());
  console.log(`  status: ${sidecarRes.status}, bytes: ${sidecarBuf.length}`);

  let guid = null;
  if (sidecarRes.ok && sidecarBuf.length > 0) {
    const asText = sidecarBuf.toString('utf8');
    if (asText.trimStart().startsWith('{')) {
      try {
        const parsed = JSON.parse(asText);
        console.log('  sidecar JSON:\n', JSON.stringify(parsed, null, 2));
        guid = parsed?.payload?.guid || parsed?.guid || null;
      } catch {
        console.log('  sidecar text:\n', asText);
      }
    } else if (sidecarBuf.length >= 32) {
      const rawGuid = sidecarBuf.subarray(0, 32).toString('ascii').replace(/\0/g, '').trim();
      if (/^[0-9a-zA-Z:_-]+$/.test(rawGuid)) {
        guid = rawGuid;
        console.log(`  extracted guid: ${guid}`);
      } else {
        console.log(`  first 64 bytes (hex): ${sidecarBuf.subarray(0, 64).toString('hex')}`);
      }
    }
  } else if (!sidecarRes.ok) {
    console.log(`  body: ${sidecarBuf.toString('utf8').slice(0, 500)}`);
  }

  // 2. Fetch getAnnotations?filter=last_read
  const qs = new URLSearchParams({
    filter: 'last_read',
    type: contentType,
    key: asin,
    ...(guid ? { guid } : {}),
  });
  const annPath = `/FionaCDEServiceEngine/getAnnotations?${qs.toString()}`;
  console.log(`\nGET ${SERVERS.CDE}${annPath}`);
  const annRes = await fionaFetch(SERVERS.CDE, annPath, device);
  const annText = await annRes.text();
  console.log(`  status: ${annRes.status}`);
  console.log(`  body:\n${annText}`);
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

const [cmd, ...rawArgs] = process.argv.slice(2);
const { flags, positional } = parseArgs(rawArgs);

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  switch (cmd) {
    case 'register':
      await cmdRegister(flags);
      break;
    case 'register-legacy':
      await cmdRegisterLegacy(flags);
      break;
    case 'deregister':
      await cmdDeregister();
      break;
    case 'books':
      await cmdBooks(rawArgs);
      break;
    case 'progress':
      await cmdProgress(positional[0], positional[1]);
      break;
    default:
      console.log(`Usage:
  node whispersync-test.mjs register [--open] [--domain com]
  node whispersync-test.mjs register-legacy --email <email> --password <pass> [--otp <code>]
  node whispersync-test.mjs deregister
  node whispersync-test.mjs books [--pdoc-only] [--raw]
  node whispersync-test.mjs progress <ASIN> [PDOC|EBOK]`);
      process.exit(cmd ? 1 : 0);
  }
}
