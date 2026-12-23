import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { config } from '../config.mjs';

export const DEVICE_TYPE = 'A3VNNDO1I14V03';
export const APP_NAME = 'com.amazon.kindle';
export const SOFTWARE_VERSION = '1286477811';
export const APP_VERSION = SOFTWARE_VERSION;
export const DEVICE_MODEL = 'Pixel 7';
export const OS_VERSION = '13';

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

export function hasDevice() {
  return fs.existsSync(config.deviceFile);
}

export function loadDevice() {
  if (!hasDevice()) {
    throw new Error(`No device.json found at ${config.deviceFile}. Run: npm run register`);
  }
  return JSON.parse(fs.readFileSync(config.deviceFile, 'utf8'));
}

function buildClientId(serial) {
  return Buffer.from(`${serial}#${DEVICE_TYPE}`, 'utf8').toString('hex');
}

function buildDeviceSerial() {
  return crypto.randomBytes(16).toString('hex').toUpperCase();
}

export function createKindleOAuthSession({ domain = 'com' } = {}) {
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

  return {
    domain,
    serial,
    clientId,
    codeVerifier,
    oauthUrl: `https://www.amazon.${domain}/ap/signin?${params.toString()}`,
  };
}

export async function completeKindleOAuthSession(session, redirectedUrl) {
  const { domain, serial, clientId, codeVerifier } = session;
  const parsed = new URL(redirectedUrl.trim());
  const authorizationCode = parsed.searchParams.get('openid.oa2.authorization_code');
  if (!authorizationCode) {
    throw new Error('Could not find openid.oa2.authorization_code in that URL.');
  }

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
  const tokenData = await tokenRes.json().catch(() => null);
  if (!tokenRes.ok || !tokenData?.access_token) {
    throw new Error(`Token exchange failed (HTTP ${tokenRes.status}): ${JSON.stringify(tokenData)}`);
  }

  const res = await fetch(`https://api.amazon.${domain}/auth/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-amzn-identity-auth-domain': `api.amazon.${domain}`,
      Authorization: `Bearer ${tokenData.access_token}`,
      'Accept-Language': 'en-US',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      requested_token_type: ['bearer', 'mac_dms', 'website_cookies', 'store_authentication_cookie'],
      cookies: { website_cookies: [], domain: `.amazon.${domain}` },
      registration_data: {
        domain: 'Device',
        device_type: DEVICE_TYPE,
        device_serial: serial,
        device_name: '%FIRST_NAME%%FIRST_NAME_POSSESSIVE_STRING%%DUPE_STRATEGY_1ST%KindleProgressSync',
        app_name: APP_NAME,
        app_version: APP_VERSION,
        device_model: DEVICE_MODEL,
        os_version: OS_VERSION,
        software_version: SOFTWARE_VERSION,
      },
      auth_data: {},
      requested_extensions: ['device_info', 'customer_info'],
    }),
  });

  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.response?.success) {
    throw new Error(`Registration failed (HTTP ${res.status}): ${JSON.stringify(data)}`);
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

  fs.mkdirSync(path.dirname(config.deviceFile), { recursive: true });
  fs.writeFileSync(config.deviceFile, JSON.stringify(device, null, 2), { mode: 0o600 });
  return device;
}

export async function registerKindleDevice({ domain = 'com', openBrowser = false } = {}) {
  const session = createKindleOAuthSession({ domain });

  if (openBrowser && process.platform === 'darwin') {
    execFile('open', [session.oauthUrl]);
    console.log('\n1. Opened Amazon Kindle sign-in in your browser (sign in with passkey or password + 2FA).');
  } else {
    console.log('\n1. Open this URL in your browser and sign in normally:\n');
    console.log(session.oauthUrl);
  }
  console.log('\n2. After signing in, Amazon redirects to amazon.com/?openid.oa2.authorization_code=...');
  console.log('   Copy the FULL URL from your browser address bar and paste it below.\n');

  const rl = readline.createInterface({ input, output });
  const redirected = (await rl.question('Paste redirected URL: ')).trim();
  rl.close();

  return completeKindleOAuthSession(session, redirected);
}

export async function deregisterKindleDevice() {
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
  if (res.ok && fs.existsSync(config.deviceFile)) {
    fs.unlinkSync(config.deviceFile);
  }
  return { status: res.status, text };
}
