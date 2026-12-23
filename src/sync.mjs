import { getOpenRouterConfig, resolveBooksBatchWithAI, resolveBookWithAI } from './ai/resolver.mjs';
import { config } from './config.mjs';
import {
  getBook,
  listBooks,
  logSync,
  markProviderSynced,
  updateBookHeader,
  updateBookMapping,
  updateBookProgress,
  upsertBookMetadata,
} from './db.mjs';
import { hasDevice } from './kindle/auth.mjs';
import { KindleClient } from './kindle/client.mjs';
import { computeProgressPercent } from './kindle/header.mjs';
import { GoodreadsClient } from './providers/goodreads.mjs';
import { StoryGraphClient } from './providers/storygraph.mjs';
import {
  getProviderCooldown,
  isRateLimitOrBlockError,
  sleepJitter,
  tripProviderCooldown,
} from './rate-limit.mjs';

let syncInProgress = false;
let matchAllInProgress = false;
let syncState = { text: '', current: 0, total: 0, startedAt: null, lastSummary: '' };
let matchState = { text: '', current: 0, total: 0, startedAt: null, lastSummary: '' };

export function isSyncing() {
  return syncInProgress;
}

export function isMatchingAll() {
  return matchAllInProgress;
}

export function getLiveStatus() {
  return {
    sync: { active: syncInProgress, ...syncState },
    match: { active: matchAllInProgress, ...matchState },
  };
}

/**
 * Uses OpenRouter (free model + free Open Library / Google Books catalog lookup,
 * plus optional OpenRouter :online web search) to resolve a messy filename into
 * canonical title/author/ISBN, then attempts to link Goodreads & StoryGraph IDs.
 */
export async function aiResolveAndMatchBook(asin) {
  const book = getBook(asin);
  if (!book) throw new Error(`Book not found: ${asin}`);

  const resolved = await resolveBookWithAI({
    rawTitle: book.raw_title,
    title: book.title,
    author: book.author,
    isbn: book.isbn,
  });

  updateBookHeader(asin, {
    isbn: resolved.isbn,
    title: resolved.title,
    author: resolved.author,
  });
  logSync(
    asin,
    'openrouter',
    'resolve',
    'ok',
    `"${resolved.title}" by ${resolved.author}${resolved.isbn ? ` (ISBN ${resolved.isbn})` : ''} [${resolved.modelUsed}]`
  );

  const goodreads = new GoodreadsClient();
  const storygraph = new StoryGraphClient();
  let goodreadsBookId = book.goodreads_book_id || null;
  let storygraphBookId = book.storygraph_book_id || null;

  if (goodreads.isConfigured() && !goodreadsBookId) {
    try {
      const found = await goodreads.findBook(resolved);
      if (found?.bookId) {
        goodreadsBookId = found.bookId;
        updateBookMapping(asin, { goodreadsBookId });
        logSync(asin, 'goodreads', 'match', 'ok', `Matched book ${goodreadsBookId} via ${found.matchedBy}`);
      }
    } catch (err) {
      logSync(asin, 'goodreads', 'match', 'error', err.message);
    }
  }

  if (storygraph.isConfigured() && !storygraphBookId) {
    try {
      const found = await storygraph.findBook(resolved);
      if (found?.bookId) {
        storygraphBookId = found.bookId;
        updateBookMapping(asin, { storygraphBookId });
        logSync(asin, 'storygraph', 'match', 'ok', `Matched book ${storygraphBookId} via ${found.matchedBy}`);
      }
    } catch (err) {
      logSync(asin, 'storygraph', 'match', 'error', err.message);
    }
  }

  return { resolved, goodreadsBookId, storygraphBookId };
}

/**
 * Batch-resolves all active unmatched books in a single OpenRouter LLM call (in chunks of 15),
 * then gently links Goodreads & StoryGraph with polite jitter.
 */
export async function aiMatchAllUnmatched({ includeUnopened = false } = {}) {
  if (matchAllInProgress) {
    return { skipped: true, reason: 'AI Match All is already running' };
  }
  if (!getOpenRouterConfig().apiKey) {
    return { skipped: true, reason: 'OpenRouter API key is not configured' };
  }

  matchAllInProgress = true;
  const startedAt = new Date().toISOString();
  matchState = { ...matchState, text: 'Finding unmatched books...', current: 0, total: 0, startedAt };
  const goodreads = new GoodreadsClient();
  const storygraph = new StoryGraphClient();
  const grEnabled = goodreads.isConfigured();
  const sgEnabled = storygraph.isConfigured();

  const summary = { checked: 0, resolved: 0, matchedGr: 0, matchedSg: 0, errors: [] };

  try {
    const books = listBooks({ limit: 200, onlyActive: !includeUnopened }).filter((b) => !b.ignored);
    const looksMessy = (b) =>
      b.title.includes(' - ') ||
      b.title.includes('_') ||
      (b.author && b.title.toLowerCase().includes(b.author.toLowerCase())) ||
      !b.author;
    const unmatched = books.filter((b) => {
      const needsGr = grEnabled && !b.goodreads_book_id;
      const needsSg = sgEnabled && !b.storygraph_book_id;
      return needsGr || needsSg || looksMessy(b);
    });

    matchState = { ...matchState, current: 0, total: unmatched.length };

    // Batch into chunks of 5 per OpenRouter call so free models stay fast & update progress frequently
    for (let offset = 0; offset < unmatched.length; offset += 5) {
      const batch = unmatched.slice(offset, offset + 5);
      matchState = {
        ...matchState,
        text: `AI batch resolving ${batch.length} book(s) (${offset + 1}-${offset + batch.length} of ${unmatched.length})...`,
        current: offset,
        total: unmatched.length,
      };
      let results = [];
      try {
        results = await resolveBooksBatchWithAI(batch);
      } catch (err) {
        summary.errors.push(`OpenRouter batch: ${err.message}`);
        logSync(null, 'openrouter', 'match_all', 'error', err.message);
        continue;
      }

      const byAsin = new Map(results.map((r) => [r.asin, r]));
      for (const book of batch) {
        summary.checked++;
        matchState = { ...matchState, current: summary.checked, total: unmatched.length };
        const resolved = byAsin.get(book.asin);
        if (resolved && resolved.title) {
          updateBookHeader(book.asin, {
            isbn: resolved.isbn || book.isbn,
            title: resolved.title,
            author: resolved.author || book.author,
          });
          summary.resolved++;
          logSync(book.asin, 'openrouter', 'resolve', 'ok', `"${resolved.title}" by ${resolved.author}`);
        }

        const updated = getBook(book.asin);
        if (grEnabled && !updated.goodreads_book_id && !getProviderCooldown('goodreads')) {
          matchState = { ...matchState, text: `Matching Goodreads (${summary.checked}/${unmatched.length}): ${updated.title}` };
          await sleepJitter(3500, 7000);
          try {
            const found = await goodreads.findBook({ isbn: updated.isbn, title: updated.title, author: updated.author });
            if (found?.bookId) {
              updateBookMapping(book.asin, { goodreadsBookId: found.bookId });
              logSync(book.asin, 'goodreads', 'match', 'ok', `Matched book ${found.bookId} via ${found.matchedBy}`);
              summary.matchedGr++;
            }
          } catch (err) {
            if (isRateLimitOrBlockError(err)) tripProviderCooldown('goodreads', err.message, 360);
            logSync(book.asin, 'goodreads', 'match', 'error', err.message);
            summary.errors.push(`Goodreads (${updated.title}): ${err.message}`);
          }
        }

        if (sgEnabled && !updated.storygraph_book_id && !getProviderCooldown('storygraph')) {
          matchState = { ...matchState, text: `Matching StoryGraph (${summary.checked}/${unmatched.length}): ${updated.title}` };
          await sleepJitter(3500, 7000);
          try {
            const found = await storygraph.findBook({ isbn: updated.isbn, title: updated.title, author: updated.author });
            if (found?.bookId) {
              updateBookMapping(book.asin, { storygraphBookId: found.bookId });
              logSync(book.asin, 'storygraph', 'match', 'ok', `Matched book ${found.bookId} via ${found.matchedBy}`);
              summary.matchedSg++;
            }
          } catch (err) {
            if (isRateLimitOrBlockError(err)) tripProviderCooldown('storygraph', err.message, 360);
            logSync(book.asin, 'storygraph', 'match', 'error', err.message);
            summary.errors.push(`StoryGraph (${updated.title}): ${err.message}`);
          }
        }
      }
    }

    const detail = `checked=${summary.checked} resolved=${summary.resolved} gr=${summary.matchedGr} sg=${summary.matchedSg}`;
    logSync(null, 'openrouter', 'match_all', summary.errors.length ? 'partial' : 'ok', detail);
    matchState = { ...matchState, lastSummary: `AI Match finished (${new Date().toLocaleTimeString()}): ${detail}` };
    return summary;
  } finally {
    matchAllInProgress = false;
    matchState = { ...matchState, text: '', current: 0, total: 0, startedAt: null };
  }
}

export async function runSync({ dryRun = false, maxBooks = config.maxBooksPerPoll } = {}) {
  if (syncInProgress) {
    return { skipped: true, reason: 'Sync already in progress' };
  }
  if (!hasDevice()) {
    return { skipped: true, reason: 'Kindle device not registered (run: npm run register)' };
  }

  syncInProgress = true;
  const summary = {
    startedAt: new Date().toISOString(),
    libraryCount: 0,
    polledCount: 0,
    updatedKindle: 0,
    syncedGoodreads: 0,
    syncedStoryGraph: 0,
    errors: [],
  };
  syncState = { ...syncState, text: 'Fetching Kindle library metadata...', current: 0, total: 0, startedAt: summary.startedAt };

  try {
    const kindle = new KindleClient();
    const goodreads = new GoodreadsClient();
    const storygraph = new StoryGraphClient();

    const items = await kindle.fetchLibrary({ includeEbok: config.includeEbok });
    summary.libraryCount = items.length;

    for (const item of items) {
      upsertBookMetadata(item);
    }

    const toPoll = items.slice(0, maxBooks);
    const maxProviderWritesPerCycle = config.maxUpdatesPerCycle || 5;
    let grWritesThisCycle = 0;
    let sgWritesThisCycle = 0;
    let aiResolvesThisCycle = 0;

    for (let idx = 0; idx < toPoll.length; idx++) {
      const item = toPoll[idx];
      try {
        const existing = getBook(item.asin);
        if (existing?.ignored) continue;

        syncState = {
          ...syncState,
          text: `Syncing ${idx + 1}/${toPoll.length}: ${existing?.title || item.title}`,
          current: idx + 1,
          total: toPoll.length,
        };

        // Polite jitter between Kindle sidecar requests (1.2s - 2.8s) to avoid triggering Amazon rate limits
        if (idx > 0) await sleepJitter(1200, 2800);

        summary.polledCount++;
        let sidecar = await kindle.fetchSidecar(item.asin, item.contentType, existing?.kfx_guid || null);
        if (!sidecar) continue;

        let activeLocation = sidecar.mrrLocation > 0 ? sidecar.mrrLocation : sidecar.lprLocation;

        // Once per active book, fetch KFX exact maxPid/kfxGuid + 16KB MOBI header (for ISBN-13 & fallback)
        if (activeLocation > 0 && !existing?.header_checked) {
          await sleepJitter(800, 1800);
          const kfx = await kindle.fetchKfxMetrics(item.asin, item.contentType).catch(() => null);
          await sleepJitter(500, 1200);
          const header = await kindle.fetchBookHeader(item.asin, item.contentType).catch(() => null);
          const resolvedGuid = kfx?.kfxGuid || header?.azw3Guid || null;
          updateBookHeader(item.asin, {
            isbn: header?.isbn || null,
            textLength: header?.textLength || 0,
            kfxGuid: resolvedGuid,
            maxPid: kfx?.maxPid || 0,
            title: header?.title || null,
            author: header?.author || null,
          });
          // Re-query sidecar in the exact KFX/AZW3 coordinate space so numerator & denominator match
          if (resolvedGuid) {
            await sleepJitter(600, 1400);
            const aligned = await kindle.fetchSidecar(item.asin, item.contentType, resolvedGuid).catch(() => null);
            if (aligned) {
              sidecar = aligned;
              activeLocation = sidecar.mrrLocation > 0 ? sidecar.mrrLocation : sidecar.lprLocation;
            }
          }
        }

        const book = getBook(item.asin);
        const percent = computeProgressPercent(activeLocation, {
          maxPid: book.max_pid,
          textLength: book.text_length,
          contentSize: book.content_size,
        });

        if (
          book.mrr_location !== sidecar.mrrLocation ||
          book.lpr_location !== sidecar.lprLocation ||
          book.progress_percent !== percent
        ) {
          updateBookProgress(item.asin, {
            mrrLocation: sidecar.mrrLocation,
            lprLocation: sidecar.lprLocation,
            progressPercent: percent,
            lastKindleActivity: sidecar.lastActivity,
          });
          summary.updatedKindle++;
        }

        if (dryRun || percent <= 0) continue;

        let refreshed = getBook(item.asin);
        const targetStatus = percent >= config.finishedThreshold ? 'read' : 'currently-reading';
        const effectivePercent = targetStatus === 'read' ? 100 : percent;
        let aiTriedForBook = false;

        async function tryAiFallback() {
          if (aiTriedForBook || aiResolvesThisCycle >= 3 || !getOpenRouterConfig().apiKey) return null;
          aiTriedForBook = true;
          aiResolvesThisCycle++;
          try {
            await sleepJitter(1500, 3000);
            const resolved = await resolveBookWithAI({
              rawTitle: refreshed.raw_title,
              title: refreshed.title,
              author: refreshed.author,
              isbn: refreshed.isbn,
            });
            updateBookHeader(item.asin, {
              isbn: resolved.isbn,
              title: resolved.title,
              author: resolved.author,
            });
            refreshed = getBook(item.asin);
            logSync(item.asin, 'openrouter', 'resolve', 'ok', `"${resolved.title}" by ${resolved.author}`);
            return resolved;
          } catch (err) {
            logSync(item.asin, 'openrouter', 'resolve', 'error', err.message);
            return null;
          }
        }

        // Push to Goodreads if configured, not cooling down, under per-cycle cap, & changed
        if (
          goodreads.isConfigured() &&
          !getProviderCooldown('goodreads') &&
          grWritesThisCycle < maxProviderWritesPerCycle &&
          (refreshed.goodreads_synced_percent !== effectivePercent || refreshed.goodreads_status !== targetStatus)
        ) {
          try {
            await sleepJitter(4500, 9500);
            let bookId = refreshed.goodreads_book_id;
            if (!bookId) {
              let found = await goodreads.findBook({
                isbn: refreshed.isbn,
                title: refreshed.title,
                author: refreshed.author,
              });
              if (!found) {
                const aiRes = await tryAiFallback();
                if (aiRes) {
                  await sleepJitter(3500, 7000);
                  found = await goodreads.findBook(aiRes);
                }
              }
              bookId = found?.bookId || null;
              if (!bookId) {
                logSync(item.asin, 'goodreads', 'match', 'not_found', `No match for "${refreshed.title}"`);
              }
            }
            if (bookId) {
              if (refreshed.goodreads_status !== targetStatus) {
                await sleepJitter(2000, 4500);
                await goodreads.setShelf(bookId, targetStatus);
              }
              if (targetStatus === 'currently-reading') {
                await sleepJitter(2000, 4500);
                await goodreads.updateProgress(bookId, effectivePercent);
              }
              markProviderSynced(item.asin, 'goodreads', { bookId, percent: effectivePercent, status: targetStatus });
              logSync(item.asin, 'goodreads', 'sync', 'ok', `${targetStatus} (${effectivePercent}%) -> book ${bookId}`);
              summary.syncedGoodreads++;
              grWritesThisCycle++;
            }
          } catch (err) {
            if (isRateLimitOrBlockError(err)) {
              tripProviderCooldown('goodreads', err.message, 360);
              logSync(item.asin, 'goodreads', 'cooldown', 'paused', `Paused 6h due to block/limit: ${err.message}`);
            } else {
              logSync(item.asin, 'goodreads', 'sync', 'error', err.message);
            }
            summary.errors.push(`Goodreads (${refreshed.title}): ${err.message}`);
          }
        }

        // Push to StoryGraph if configured, not cooling down, under per-cycle cap, & changed
        if (
          storygraph.isConfigured() &&
          !getProviderCooldown('storygraph') &&
          sgWritesThisCycle < maxProviderWritesPerCycle &&
          (refreshed.storygraph_synced_percent !== effectivePercent || refreshed.storygraph_status !== targetStatus)
        ) {
          try {
            await sleepJitter(4500, 9500);
            let bookId = refreshed.storygraph_book_id;
            if (!bookId) {
              let found = await storygraph.findBook({
                isbn: refreshed.isbn,
                title: refreshed.title,
                author: refreshed.author,
              });
              if (!found) {
                const aiRes = await tryAiFallback();
                if (aiRes) {
                  await sleepJitter(3500, 7000);
                  found = await storygraph.findBook(aiRes);
                }
              }
              bookId = found?.bookId || null;
              if (!bookId) {
                logSync(item.asin, 'storygraph', 'match', 'not_found', `No match for "${refreshed.title}"`);
              }
            }
            if (bookId) {
              if (refreshed.storygraph_status !== targetStatus) {
                await sleepJitter(2000, 4500);
                await storygraph.setStatus(bookId, targetStatus);
              }
              if (targetStatus === 'currently-reading') {
                await sleepJitter(2000, 4500);
                await storygraph.updateProgress(bookId, effectivePercent);
              }
              markProviderSynced(item.asin, 'storygraph', { bookId, percent: effectivePercent, status: targetStatus });
              logSync(item.asin, 'storygraph', 'sync', 'ok', `${targetStatus} (${effectivePercent}%) -> book ${bookId}`);
              summary.syncedStoryGraph++;
              sgWritesThisCycle++;
            }
          } catch (err) {
            if (isRateLimitOrBlockError(err)) {
              tripProviderCooldown('storygraph', err.message, 360);
              logSync(item.asin, 'storygraph', 'cooldown', 'paused', `Paused 6h due to block/limit: ${err.message}`);
            } else {
              logSync(item.asin, 'storygraph', 'sync', 'error', err.message);
            }
            summary.errors.push(`StoryGraph (${refreshed.title}): ${err.message}`);
          }
        }
      } catch (err) {
        summary.errors.push(`Kindle (${item.asin}): ${err.message}`);
      }
    }

    summary.finishedAt = new Date().toISOString();
    const detail = `polled=${summary.polledCount} kindleUpdated=${summary.updatedKindle} gr=${summary.syncedGoodreads} sg=${summary.syncedStoryGraph}`;
    logSync(null, 'system', 'poll', summary.errors.length ? 'partial' : 'ok', detail);
    syncState = { ...syncState, lastSummary: `Sync finished (${new Date().toLocaleTimeString()}): ${detail}` };
    return summary;
  } finally {
    syncInProgress = false;
    syncState = { ...syncState, text: '', current: 0, total: 0, startedAt: null };
  }
}
