import { config } from '../config.mjs';
import { getSetting, setSetting } from '../db.mjs';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

export const DEFAULT_FREE_MODEL = 'nvidia/nemotron-3.5-lightning:free';

const FALLBACK_FREE_MODELS = [
  'nvidia/nemotron-3.5-lightning:free',
  'openrouter/free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'google/gemma-4-26b-a4b-it:free',
  'google/gemma-4-31b-it:free',
  'z-ai/glm-5.3:free',
  'recursive/flint-v1.1:free',
];

let cachedFreeModels = null;
let cachedFreeModelsAt = 0;

export async function listFreeOpenRouterModels() {
  if (cachedFreeModels && Date.now() - cachedFreeModelsAt < 60 * 60 * 1000) {
    return cachedFreeModels;
  }
  try {
    const res = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const { data } = await res.json();
      const ids = (data || [])
        .map((m) => m.id)
        .filter((id) => typeof id === 'string' && (id.endsWith(':free') || id === 'openrouter/free') && !id.startsWith('~'));
      const ordered = [...new Set([DEFAULT_FREE_MODEL, 'openrouter/free', ...ids])];
      cachedFreeModels = ordered;
      cachedFreeModelsAt = Date.now();
      return ordered;
    }
  } catch {
    // use fallback
  }
  return FALLBACK_FREE_MODELS;
}

export function getOpenRouterConfig() {
  return {
    apiKey: getSetting('openrouter_api_key', '') || config.openrouterApiKey || '',
    model: getSetting('openrouter_model', '') || config.openrouterModel || DEFAULT_FREE_MODEL,
    webSearch: getSetting('openrouter_web_search', '') === 'true' || config.openrouterWebSearch,
  };
}

export function setOpenRouterConfig({ apiKey, model, webSearch }) {
  if (apiKey !== undefined && apiKey !== '') setSetting('openrouter_api_key', apiKey.trim());
  if (model !== undefined && model !== '') setSetting('openrouter_model', model.trim());
  if (webSearch !== undefined) setSetting('openrouter_web_search', webSearch ? 'true' : 'false');
}

/**
 * Free public book search (Open Library + Google Books) so we have grounded web candidates
 * even without paying for OpenRouter's web search plugin.
 */
async function searchPublicBookCatalogs(query) {
  const candidates = [];
  const cleaned = query
    .replace(/^_?OceanofPDF\.com_?/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return candidates;

  const [olRes, gbRes] = await Promise.allSettled([
    fetch(`https://openlibrary.org/search.json?q=${encodeURIComponent(cleaned)}&limit=5`, {
      signal: AbortSignal.timeout(10000),
    }),
    fetch(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(cleaned)}&maxResults=5`, {
      signal: AbortSignal.timeout(10000),
    }),
  ]);

  if (olRes.status === 'fulfilled' && olRes.value.ok) {
    const data = await olRes.value.json().catch(() => null);
    for (const doc of data?.docs || []) {
      const isbn = (doc.isbn || []).find((x) => x.length === 13) || (doc.isbn || [])[0] || null;
      candidates.push({
        source: 'openlibrary',
        title: doc.title,
        author: (doc.author_name || [])[0] || '',
        isbn,
        year: doc.first_publish_year || null,
      });
    }
  }

  if (gbRes.status === 'fulfilled' && gbRes.value.ok) {
    const data = await gbRes.value.json().catch(() => null);
    for (const item of data?.items || []) {
      const info = item.volumeInfo || {};
      const ids = info.industryIdentifiers || [];
      const isbn13 = ids.find((i) => i.type === 'ISBN_13')?.identifier;
      const isbn10 = ids.find((i) => i.type === 'ISBN_10')?.identifier;
      candidates.push({
        source: 'google_books',
        title: info.title || '',
        author: (info.authors || [])[0] || '',
        isbn: isbn13 || isbn10 || null,
        year: info.publishedDate?.slice(0, 4) || null,
      });
    }
  }

  return candidates.slice(0, 8);
}

async function callOpenRouter(apiKey, model, messages, { maxTokens = 500, webSearch = false, timeoutMs = 25000 } = {}) {
  const rawAttempts = [
    webSearch && !model.endsWith(':online') ? `${model}:online` : model,
    model,
    'nvidia/nemotron-3.5-lightning:free',
    'openrouter/free',
  ];
  const attempts = [...new Set(rawAttempts.filter(Boolean))];

  let lastErr = null;
  for (const candidateModel of attempts) {
    try {
      const res = await fetch(OPENROUTER_URL, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://github.com/pedrocolon93/kindle-progress-sync',
          'X-Title': 'Kindle Progress Sync',
        },
        body: JSON.stringify({
          model: candidateModel,
          temperature: 0,
          max_tokens: maxTokens,
          messages,
        }),
      });
      const text = await res.text();
      if (!res.ok) {
        lastErr = new Error(`OpenRouter (${candidateModel}) HTTP ${res.status}: ${text.slice(0, 200)}`);
        continue;
      }
      const data = JSON.parse(text);
      const msg = data?.choices?.[0]?.message || {};
      const content = (msg.content || '').trim() || (msg.reasoning || '').trim();
      if (!content) {
        lastErr = new Error(`OpenRouter (${candidateModel}) returned empty content`);
        continue;
      }
      return { content, modelUsed: data.model || candidateModel };
    } catch (err) {
      lastErr = new Error(`OpenRouter (${candidateModel}): ${err.message}`);
    }
  }
  throw lastErr || new Error('OpenRouter request failed');
}

/**
 * Resolves a messy Send-to-Kindle filename into a clean { title, author, isbn }
 * using free book catalog search + an OpenRouter model (default: openrouter/free).
 */
export async function resolveBookWithAI({ rawTitle, title, author, isbn }) {
  const { apiKey, model, webSearch } = getOpenRouterConfig();
  if (!apiKey) {
    throw new Error('OpenRouter API key is not configured.');
  }

  const catalogCandidates = await searchPublicBookCatalogs(rawTitle || title);

  const systemPrompt = `You identify books from messy ebook filenames (like "_OceanofPDF.com_...", "Author_-_Series_-_Title", or inverted articles like "Court_of_Splintered_Harmony_A").
Return ONLY valid JSON with keys:
- "title": canonical English book title (string, no series number unless part of official title)
- "author": canonical author full name (string)
- "isbn": ISBN-13 if known from the candidates or web search, otherwise null
- "confidence": "high" | "medium" | "low"
Do not wrap in markdown fences or add extra text.`;

  const userPrompt = JSON.stringify({
    raw_filename: rawTitle,
    current_title: title,
    current_author: author,
    current_isbn: isbn || null,
    catalog_candidates: catalogCandidates,
  });

  const { content, modelUsed } = await callOpenRouter(
    apiKey,
    model,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    { maxTokens: 2048, webSearch }
  );

  const jsonMatch = content.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(`OpenRouter returned non-JSON response: ${content.slice(0, 200)}`);
  }

  const parsed = JSON.parse(jsonMatch[0]);
  const cleanIsbn = parsed.isbn ? String(parsed.isbn).replace(/[^0-9Xx]/g, '') : null;

  return {
    title: parsed.title ? String(parsed.title).trim() : title,
    author: parsed.author ? String(parsed.author).trim() : author,
    isbn: cleanIsbn && (cleanIsbn.length === 10 || cleanIsbn.length === 13) ? cleanIsbn : isbn || null,
    confidence: parsed.confidence || 'medium',
    modelUsed,
    candidatesChecked: catalogCandidates.length,
  };
}

/**
 * Batch-resolves multiple messy ebook filenames in a SINGLE OpenRouter LLM call
 * (grounded with free Open Library + Google Books candidates).
 */
export async function resolveBooksBatchWithAI(books) {
  const { apiKey, model, webSearch } = getOpenRouterConfig();
  if (!apiKey) {
    throw new Error('OpenRouter API key is not configured.');
  }
  if (!books.length) return [];

  const enriched = await Promise.all(
    books.map(async (b) => {
      const candidates = await searchPublicBookCatalogs(b.raw_title || b.title).catch(() => []);
      return {
        asin: b.asin,
        raw_filename: b.raw_title,
        current_title: b.title,
        current_author: b.author,
        current_isbn: b.isbn || null,
        catalog_candidates: candidates.slice(0, 3),
      };
    })
  );

  const systemPrompt = `You identify books from messy ebook filenames (like "_OceanofPDF.com_...", "Author_-_Series_-_Title", or inverted articles like "Court_of_Splintered_Harmony_A").
Return ONLY a valid JSON array where each element has:
- "asin": exact asin string from the input
- "title": canonical English book title
- "author": canonical author full name
- "isbn": ISBN-13 if known from the candidates or web search, otherwise null
Do not wrap in markdown fences or add extra text.`;

  const { content, modelUsed } = await callOpenRouter(
    apiKey,
    model,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: JSON.stringify(enriched) },
    ],
    // Skip :online on batch calls (already grounded with Open Library + Google Books) so it stays fast
    { maxTokens: 3000, webSearch: false, timeoutMs: 40000 }
  );

  const arrMatch = content.match(/\[[\s\S]*\]/);
  if (!arrMatch) {
    throw new Error(`OpenRouter batch returned non-JSON array: ${content.slice(0, 200)}`);
  }

  const parsed = JSON.parse(arrMatch[0]);
  return parsed.map((item) => {
    const cleanIsbn = item.isbn ? String(item.isbn).replace(/[^0-9Xx]/g, '') : null;
    return {
      asin: String(item.asin),
      title: item.title ? String(item.title).trim() : '',
      author: item.author ? String(item.author).trim() : '',
      isbn: cleanIsbn && (cleanIsbn.length === 10 || cleanIsbn.length === 13) ? cleanIsbn : null,
      modelUsed,
    };
  });
}

export async function testOpenRouter() {
  const { apiKey, model } = getOpenRouterConfig();
  if (!apiKey) return { ok: false, error: 'Not configured' };
  try {
    const res = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://github.com/pedrocolon93/kindle-progress-sync',
        'X-Title': 'Kindle Progress Sync',
      },
      body: JSON.stringify({
        model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply with OK' }],
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return { ok: false, error: data?.error?.message || `HTTP ${res.status}` };
    }
    return { ok: true, model: data?.model || model };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
