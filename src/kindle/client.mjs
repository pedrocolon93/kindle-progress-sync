import crypto from 'node:crypto';
import { loadDevice, signRequest } from './auth.mjs';
import {
  guessTitleAndAuthor,
  parseKfxContHeader,
  parseKfxMaxPidFromTail,
  parseMobiHeader,
} from './header.mjs';

const TODO_SERVER = 'https://todo-ta-g7g.amazon.com';
const CDE_SERVER = 'https://cde-ta-g7g.amazon.com';
const DELIVERY_SERVER = 'https://kindle-digital-delivery.amazon.com';

function decodeXml(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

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

export class KindleClient {
  constructor(device = null) {
    this.device = device || loadDevice();
  }

  async signedFetch(serverBase, urlPath, { method = 'GET', body = '', extraHeaders = {} } = {}) {
    const digest = signRequest(this.device.privateKey, this.device.adpToken, method, urlPath, body);
    return fetch(serverBase + urlPath, {
      method,
      signal: AbortSignal.timeout(20000),
      headers: {
        'User-Agent': 'Dalvik/1.2.0',
        Connection: 'close',
        'x-adp-authentication-token': this.device.adpToken.replace(/\s+/g, ''),
        'x-adp-request-digest': digest,
        ...extraHeaders,
      },
      ...(body ? { body } : {}),
    });
  }

  async fetchLibrary({ itemCount = 500, includeEbok = false } = {}) {
    const res = await this.signedFetch(TODO_SERVER, `/FionaTodoListProxy/syncMetaData?item_count=${itemCount}`);
    const xml = await res.text();
    if (!res.ok) {
      throw new Error(`syncMetaData failed (HTTP ${res.status}): ${xml.slice(0, 300)}`);
    }

    const addSection = xmlTag(xml, 'add_update_list') ?? xml;
    const items = xmlAllTags(addSection, 'meta_data').map((block) => {
      const asin = xmlTag(block, 'ASIN');
      const contentType = xmlTag(block, 'cde_contenttype') || 'UNKNOWN';
      const rawTitle = xmlTag(block, 'title') || '(untitled)';
      const authors = xmlAllTags(block, 'author').map(decodeXml);
      const publicationDate = xmlTag(block, 'publication_date');
      const contentSize = Number(xmlTag(block, 'content_size') || 0);
      const guessed = guessTitleAndAuthor(rawTitle, authors[0] || '');

      return {
        asin,
        contentType,
        rawTitle,
        title: guessed.title,
        author: guessed.author,
        publicationDate,
        contentSize,
      };
    });

    return items.filter((item) => item.contentType === 'PDOC' || (includeEbok && item.contentType === 'EBOK'));
  }

  async fetchSidecar(asin, contentType = 'PDOC', guid = null) {
    const qs = new URLSearchParams({ type: contentType, key: asin });
    if (guid) qs.set('guid', guid);
    const urlPath = `/FionaCDEServiceEngine/sidecar?${qs.toString()}`;
    const res = await this.signedFetch(CDE_SERVER, urlPath);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`sidecar HTTP ${res.status} for ${asin}`);
    }

    const text = await res.text();
    if (!text.trimStart().startsWith('{')) {
      return null;
    }

    const json = JSON.parse(text);
    const records = json.payload?.records || [];
    const mrr = records.find((r) => r.type === 'kindle.most_recent_read');
    const lpr = records.find((r) => r.type === 'kindle.lpr');

    return {
      guid: json.payload?.guid || null,
      mrrLocation: Number(mrr?.location || 0),
      lprLocation: Number(lpr?.location || 0),
      lastActivity: mrr?.creationTime || lpr?.creationTime || null,
      raw: json,
    };
  }

  /**
   * Fetches exact KFX maxPid + kfxGuid via Kindle Digital Delivery manifest + two tiny Range requests
   * (~64KB header + 64B tail of position_id_map). Gives exact Kindle percentage match.
   */
  async fetchKfxMetrics(asin, contentType = 'PDOC') {
    const kind = contentType === 'EBOK' ? 'kindle.ebook' : 'kindle.pdoc';
    const urlPath = `/delivery/manifest/${kind}/${encodeURIComponent(asin)}`;
    const res = await this.signedFetch(DELIVERY_SERVER, urlPath, {
      extraHeaders: {
        Accept: 'application/json',
        'x-adp-reason': 'ArchivedItems',
        'x-adp-transport': 'wifi',
        'x-adp-correlationid': crypto.randomUUID(),
        'x-adp-attemptcount': '1',
        'x-amzn-accept-type': 'application/x.amzn.digital.deliverymanifest@1.0',
        'x-adp-sw': this.device.softwareVersion || '1286477811',
        'x-adp-lto': '0',
        'x-adp-country': 'US',
        'x-adp-capabilities': 'yj_fixed_layout,yj_hdv,yj_non_fixed_layout,kfx',
      },
    });
    if (!res.ok) return null;

    const manifest = await res.json().catch(() => null);
    const resources = manifest?.resources || [];
    const main = resources.find((r) => r.type === 'KINDLE_MAIN_BASE');
    const anot = resources.find((r) => r.type === 'KINDLE_USER_ANOT');
    const directUrl = main?.optimalEndpoint?.directUrl || main?.endpoint?.directUrl;
    if (!directUrl) return null;

    let kfxGuid = main?.id || null;
    if (anot?.endpoint?.url) {
      try {
        kfxGuid = new URL(anot.endpoint.url).searchParams.get('guid') || kfxGuid;
      } catch {
        // keep fallback
      }
    }

    // Range request #1: KFX CONT header (up to 64KB, re-fetch if headerLen > 64KB)
    const r1 = await fetch(directUrl, { headers: { Range: 'bytes=0-65535' }, signal: AbortSignal.timeout(20000) });
    if (!r1.ok) return null;
    let buf = Buffer.from(await r1.arrayBuffer());
    let parsed = parseKfxContHeader(buf);
    if (!parsed) return null;

    if (parsed.needsMoreBytes && parsed.headerLen <= 512 * 1024) {
      const r1b = await fetch(directUrl, {
        headers: { Range: `bytes=0-${parsed.headerLen - 1}` },
        signal: AbortSignal.timeout(20000),
      });
      if (!r1b.ok) return null;
      buf = Buffer.from(await r1b.arrayBuffer());
      parsed = parseKfxContHeader(buf);
    }

    if (!parsed || !parsed.posMapLength) return null;

    // Range request #2: last 64 bytes of position_id_map (type 265)
    const tailLen = Math.min(64, parsed.posMapLength);
    const start = parsed.posMapOffset + parsed.posMapLength - tailLen;
    const end = parsed.posMapOffset + parsed.posMapLength - 1;
    const r2 = await fetch(directUrl, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(20000) });
    if (!r2.ok) return null;
    const tail = Buffer.from(await r2.arrayBuffer());
    const maxPid = parseKfxMaxPidFromTail(tail);

    return maxPid > 0 ? { kfxGuid, maxPid } : null;
  }

  async fetchBookHeader(asin, contentType = 'PDOC') {
    const urlPath = `/FionaCDEServiceEngine/FSDownloadContent?type=${encodeURIComponent(contentType)}&key=${encodeURIComponent(asin)}`;
    const res = await this.signedFetch(CDE_SERVER, urlPath, {
      extraHeaders: { Range: 'bytes=0-16383' },
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return parseMobiHeader(buf);
  }
}
