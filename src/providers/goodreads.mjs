import { config } from '../config.mjs';
import { getSetting, setSetting } from '../db.mjs';

const BASE_URL = 'https://www.goodreads.com';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const COOKIE_ATTRS = new Set([
  'path',
  'domain',
  'expires',
  'max-age',
  'secure',
  'httponly',
  'samesite',
  'priority',
  'partitioned',
]);

function mergeCookies(existing, setCookieHeaders) {
  const jar = new Map();
  for (const part of (existing || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
  }
  for (const header of setCookieHeaders || []) {
    const first = header.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      if (name && !COOKIE_ATTRS.has(name.toLowerCase())) {
        jar.set(name, val);
      }
    }
  }
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function extractCsrf(html) {
  if (!html) return null;
  const m =
    html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i);
  return m ? m[1] : null;
}

export class GoodreadsClient {
  constructor() {
    this.csrf = null;
  }

  getCookie() {
    return getSetting('goodreads_cookie', '') || config.goodreadsCookie || '';
  }

  setCookie(cookie) {
    setSetting('goodreads_cookie', cookie.trim());
    this.csrf = null;
  }

  isConfigured() {
    return Boolean(this.getCookie());
  }

  async request(urlPath, { method = 'GET', form = null, headers = {}, followRedirects = true } = {}) {
    let cookie = this.getCookie();
    if (!cookie) throw new Error('Goodreads cookie is not configured.');

    let currentUrl = urlPath.startsWith('http') ? urlPath : `${BASE_URL}${urlPath}`;
    let currentMethod = method;
    let body;
    if (form) {
      body = new URLSearchParams(form).toString();
    }

    const maxHops = followRedirects ? 8 : 1;
    let res;
    for (let hop = 0; hop < maxHops; hop++) {
      const reqHeaders = {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: cookie,
        ...(hop === 0 ? headers : {}),
      };
      if (hop === 0 && body) {
        reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      }

      res = await fetch(currentUrl, {
        method: currentMethod,
        headers: reqHeaders,
        body: hop === 0 ? body : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(20000),
      });

      // Merge Set-Cookie on every hop — Goodreads redirects loop forever if cookies aren't updated between hops
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      if (setCookies.length > 0) {
        const merged = mergeCookies(cookie, setCookies);
        if (merged !== cookie) {
          cookie = merged;
          setSetting('goodreads_cookie', merged);
        }
      }

      const loc = res.headers.get('location');
      if (followRedirects && res.status >= 300 && res.status < 400 && loc) {
        currentUrl = new URL(loc, currentUrl).toString();
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET';
        }
        continue;
      }
      break;
    }

    const text = await res.text();
    return { status: res.status, url: currentUrl, headers: res.headers, text };
  }

  async refreshCsrf() {
    const res = await this.request('/');
    if (res.url.includes('/user/sign_in') || res.status === 401) {
      throw new Error('Goodreads session expired — update your Goodreads cookie.');
    }
    const csrf = extractCsrf(res.text);
    if (!csrf) {
      throw new Error(`Could not extract Goodreads CSRF token (HTTP ${res.status}). Possible WAF challenge or expired cookie.`);
    }
    this.csrf = csrf;
    return csrf;
  }

  async testConnection() {
    if (!this.isConfigured()) return { ok: false, error: 'Not configured' };
    try {
      const csrf = await this.refreshCsrf();
      return { ok: Boolean(csrf) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async findBook({ isbn, title, author }) {
    const queries = [];
    if (isbn) queries.push(isbn);
    if (title) queries.push(author ? `${title} ${author}` : title);

    for (const q of queries) {
      const res = await this.request(`/search?q=${encodeURIComponent(q)}`);
      // Goodreads often redirects ISBN searches directly to /book/show/<id>
      const directMatch = res.url.match(/\/book\/show\/(\d+)/);
      if (directMatch) {
        return { bookId: directMatch[1], matchedBy: q === isbn ? 'isbn' : 'search' };
      }
      const htmlMatch = res.text.match(/href="\/book\/show\/(\d+)[^"]*"/);
      if (htmlMatch) {
        return { bookId: htmlMatch[1], matchedBy: q === isbn ? 'isbn' : 'search' };
      }
    }
    return null;
  }

  async setShelf(bookId, shelf = 'currently-reading') {
    const csrf = await this.refreshCsrf();
    const res = await this.request('/shelf/add_to_shelf', {
      method: 'POST',
      form: { book_id: String(bookId), name: shelf, a: '' },
      headers: {
        'X-CSRF-Token': csrf,
        'X-Requested-With': 'XMLHttpRequest',
        'X-Prototype-Version': '1.7',
        Accept: 'text/javascript, text/html, application/xml, text/xml, */*',
        Referer: `${BASE_URL}/`,
        Origin: BASE_URL,
      },
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Goodreads shelf update failed (HTTP ${res.status})`);
    }
    return true;
  }

  async updateProgress(bookId, percent, note = '') {
    const csrf = await this.refreshCsrf();
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    const res = await this.request('/user_status.json', {
      method: 'POST',
      form: {
        'user_status[book_id]': String(bookId),
        'user_status[percent]': String(clamped),
        'user_status[body]': note,
      },
      headers: {
        'X-CSRF-Token': csrf,
        'X-Requested-With': 'XMLHttpRequest',
        Accept: '*/*',
        Referer: `${BASE_URL}/`,
        Origin: BASE_URL,
      },
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Goodreads progress update failed (HTTP ${res.status})`);
    }
    return true;
  }
}
