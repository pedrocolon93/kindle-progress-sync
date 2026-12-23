import { config } from '../config.mjs';
import { getSetting, setSetting } from '../db.mjs';

const BASE_URL = 'https://app.thestorygraph.com';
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
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i) ||
    html.match(/<input[^>]+name=["']authenticity_token["'][^>]+value=["']([^"']+)["']/i);
  return m ? m[1] : null;
}

function extractNumPages(html) {
  if (!html) return '0';
  const m =
    html.match(/name="read_status\[book_num_of_pages\]"[^>]*value="([^"]+)"/i) ||
    html.match(/value="([^"]+)"[^>]*name="read_status\[book_num_of_pages\]"/i);
  return m ? m[1] : '0';
}

export class StoryGraphClient {
  getCookie() {
    return getSetting('storygraph_cookie', '') || config.storygraphCookie || '';
  }

  setCookie(cookie) {
    setSetting('storygraph_cookie', cookie.trim());
  }

  isConfigured() {
    return Boolean(this.getCookie());
  }

  /**
   * Attempts direct email + password login to StoryGraph (saves _storygraph_session & remember_user_token).
   * Falls back cleanly with an actionable error if Cloudflare challenges the login.
   */
  async login(email, password) {
    const getRes = await fetch(`${BASE_URL}/users/sign_in`, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    if (getRes.headers.get('cf-mitigated') === 'challenge' || getRes.status === 403) {
      throw new Error('Cloudflare challenged direct login. Use the "Paste Cookie" tab instead.');
    }
    const html = await getRes.text();
    const csrf = extractCsrf(html);
    const setCookies1 = typeof getRes.headers.getSetCookie === 'function' ? getRes.headers.getSetCookie() : [];
    const initCookie = mergeCookies('', setCookies1);
    if (!csrf || !initCookie) {
      throw new Error(`Could not load StoryGraph login form (HTTP ${getRes.status}). Try pasting browser cookies instead.`);
    }

    const postRes = await fetch(`${BASE_URL}/users/sign_in`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        Origin: BASE_URL,
        Referer: `${BASE_URL}/users/sign_in`,
        'X-CSRF-Token': csrf,
        Cookie: initCookie,
      },
      body: new URLSearchParams({
        authenticity_token: csrf,
        'user[email]': email,
        'user[password]': password,
        'user[remember_me]': '1',
      }).toString(),
    });

    if (postRes.headers.get('cf-mitigated') === 'challenge' || postRes.status === 403) {
      throw new Error('Cloudflare blocked login POST. Use the "Paste Cookie" tab instead.');
    }

    const setCookies2 = typeof postRes.headers.getSetCookie === 'function' ? postRes.headers.getSetCookie() : [];
    const merged = mergeCookies(initCookie, setCookies2);
    const loc = postRes.headers.get('location') || '';

    if (postRes.status === 302 && !loc.includes('/users/sign_in') && merged.includes('_storygraph_session=')) {
      this.setCookie(merged);
      return { ok: true };
    }
    throw new Error('StoryGraph rejected email/password (or required CAPTCHA). Double-check credentials or paste browser cookies.');
  }

  async request(urlPath, { method = 'GET', form = null, headers = {}, followRedirects = true } = {}) {
    const cookie = this.getCookie();
    if (!cookie) throw new Error('StoryGraph cookie is not configured.');

    const reqHeaders = {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      Cookie: cookie,
      ...headers,
    };

    let body;
    if (form) {
      reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      body = new URLSearchParams(form).toString();
    }

    const url = urlPath.startsWith('http') ? urlPath : `${BASE_URL}${urlPath}`;
    const res = await fetch(url, {
      method,
      headers: reqHeaders,
      body,
      redirect: followRedirects ? 'follow' : 'manual',
      signal: AbortSignal.timeout(20000),
    });

    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    if (setCookies.length > 0) {
      const merged = mergeCookies(cookie, setCookies);
      if (merged !== cookie) {
        setSetting('storygraph_cookie', merged);
      }
    }

    const text = await res.text();
    if (res.headers.get('cf-mitigated') === 'challenge') {
      throw new Error('StoryGraph returned a Cloudflare challenge. Refresh your browser cookie and retry.');
    }
    return { status: res.status, url: res.url, headers: res.headers, text };
  }

  async testConnection() {
    if (!this.isConfigured()) return { ok: false, error: 'Not configured' };
    try {
      const res = await this.request('/currently-reading', { followRedirects: false });
      if (res.status === 302 && res.headers.get('location')?.includes('/users/sign_in')) {
        return { ok: false, error: 'Session expired — update StoryGraph cookie' };
      }
      return { ok: res.status >= 200 && res.status < 400 };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async findBook({ isbn, title, author }) {
    const queries = [];
    if (isbn) queries.push(isbn);
    if (title) queries.push(author ? `${title} ${author}` : title);

    for (const q of queries) {
      const res = await this.request(`/browse?search_term=${encodeURIComponent(q)}`);
      const m = res.text.match(/href="\/books\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i);
      if (m) {
        return { bookId: m[1], matchedBy: q === isbn ? 'isbn' : 'search' };
      }
    }
    return null;
  }

  async setStatus(bookId, status = 'currently-reading') {
    const bookPath = `/books/${bookId}`;
    const page = await this.request(bookPath);
    const csrf = extractCsrf(page.text);
    if (!csrf) {
      throw new Error(`Could not extract StoryGraph CSRF token for ${bookId} (HTTP ${page.status})`);
    }

    const postStatus = async (statusName) =>
      this.request(`/update-status.js?book_id=${encodeURIComponent(bookId)}&status=${encodeURIComponent(statusName)}`, {
        method: 'POST',
        followRedirects: false,
        form: { authenticity_token: csrf },
        headers: {
          'X-CSRF-Token': csrf,
          'X-Requested-With': 'XMLHttpRequest',
          Accept: 'text/javascript, application/javascript, */*; q=0.01',
          Referer: `${BASE_URL}${bookPath}`,
          Origin: BASE_URL,
        },
      });

    let res = await postStatus(status);
    if (status === 'currently-reading' && (res.status === 422 || res.status === 302)) {
      const loc = res.headers.get('location') || '';
      if (!loc.includes('/users/sign_in')) {
        res = await postStatus('rereading');
      }
    }

    if (res.status >= 200 && res.status < 400) return true;
    throw new Error(`StoryGraph status update failed (HTTP ${res.status})`);
  }

  async updateProgress(bookId, percent) {
    const bookPath = `/books/${bookId}`;
    const page = await this.request(bookPath);
    const csrf = extractCsrf(page.text);
    if (!csrf) {
      throw new Error(`Could not extract StoryGraph CSRF token for ${bookId} (HTTP ${page.status})`);
    }
    const numPages = extractNumPages(page.text);
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));

    const res = await this.request('/update-progress', {
      method: 'POST',
      followRedirects: false,
      form: {
        'read_status[progress_number]': String(clamped),
        'read_status[progress_type]': 'percentage',
        'read_status[book_num_of_pages]': numPages,
        book_id: bookId,
        on_book_page: 'true',
        authenticity_token: csrf,
      },
      headers: {
        'X-CSRF-Token': csrf,
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'text/javascript, application/javascript, */*; q=0.01',
        Referer: `${BASE_URL}${bookPath}`,
        Origin: BASE_URL,
      },
    });

    if (res.status >= 200 && res.status < 400) return true;
    throw new Error(`StoryGraph progress update failed (HTTP ${res.status})`);
  }
}
