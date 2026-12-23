import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.mjs';

let dbInstance = null;

export function getDb() {
  if (dbInstance) return dbInstance;
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  const db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS books (
      asin TEXT PRIMARY KEY,
      content_type TEXT NOT NULL DEFAULT 'PDOC',
      raw_title TEXT NOT NULL,
      title TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT '',
      isbn TEXT,
      publication_date TEXT,
      content_size INTEGER DEFAULT 0,
      text_length INTEGER DEFAULT 0,
      kfx_guid TEXT,
      max_pid INTEGER DEFAULT 0,
      header_checked INTEGER DEFAULT 0,
      mrr_location INTEGER DEFAULT 0,
      lpr_location INTEGER DEFAULT 0,
      progress_percent INTEGER DEFAULT 0,
      last_kindle_activity TEXT,
      goodreads_book_id TEXT,
      goodreads_synced_percent INTEGER,
      goodreads_status TEXT,
      goodreads_synced_at TEXT,
      storygraph_book_id TEXT,
      storygraph_synced_percent INTEGER,
      storygraph_status TEXT,
      storygraph_synced_at TEXT,
      ignored INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sync_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asin TEXT,
      provider TEXT NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  dbInstance = db;
  // Safe additive migrations for existing databases
  const cols = new Set(db.prepare('PRAGMA table_info(books)').all().map((c) => c.name));
  if (!cols.has('kfx_guid')) db.exec('ALTER TABLE books ADD COLUMN kfx_guid TEXT;');
  if (!cols.has('max_pid')) db.exec('ALTER TABLE books ADD COLUMN max_pid INTEGER DEFAULT 0;');
  return db;
}

export function getSetting(key, fallback = '') {
  const db = getDb();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  const db = getDb();
  db.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, String(value));
}

export function logSync(asin, provider, action, status, detail = '') {
  const db = getDb();
  db.prepare(`
    INSERT INTO sync_log (asin, provider, action, status, detail)
    VALUES (?, ?, ?, ?, ?)
  `).run(asin || null, provider, action, status, detail ? String(detail).slice(0, 500) : '');
}

export function listBooks({ limit = 100, onlyActive = false } = {}) {
  const db = getDb();
  const where = onlyActive ? 'WHERE ignored = 0 AND (mrr_location > 0 OR lpr_location > 0)' : '';
  return db.prepare(`
    SELECT * FROM books
    ${where}
    ORDER BY
      CASE WHEN last_kindle_activity IS NOT NULL THEN 0 ELSE 1 END,
      last_kindle_activity DESC,
      publication_date DESC
    LIMIT ?
  `).all(limit);
}

export function getBook(asin) {
  return getDb().prepare('SELECT * FROM books WHERE asin = ?').get(asin);
}

export function upsertBookMetadata(book) {
  const db = getDb();
  db.prepare(`
    INSERT INTO books (asin, content_type, raw_title, title, author, publication_date, content_size, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(asin) DO UPDATE SET
      content_type = excluded.content_type,
      raw_title = excluded.raw_title,
      publication_date = COALESCE(excluded.publication_date, books.publication_date),
      content_size = CASE WHEN excluded.content_size > 0 THEN excluded.content_size ELSE books.content_size END,
      updated_at = datetime('now')
  `).run(
    book.asin,
    book.contentType,
    book.rawTitle,
    book.title,
    book.author || '',
    book.publicationDate || null,
    book.contentSize || 0
  );
}

export function updateBookHeader(asin, { isbn, textLength, kfxGuid, maxPid, title, author }) {
  const db = getDb();
  db.prepare(`
    UPDATE books SET
      isbn = COALESCE(?, isbn),
      text_length = CASE WHEN ? > 0 THEN ? ELSE text_length END,
      kfx_guid = COALESCE(?, kfx_guid),
      max_pid = CASE WHEN ? > 0 THEN ? ELSE max_pid END,
      title = CASE WHEN ? IS NOT NULL AND ? != '' THEN ? ELSE title END,
      author = CASE WHEN ? IS NOT NULL AND ? != '' THEN ? ELSE author END,
      header_checked = 1,
      updated_at = datetime('now')
    WHERE asin = ?
  `).run(
    isbn || null,
    textLength || 0,
    textLength || 0,
    kfxGuid || null,
    maxPid || 0,
    maxPid || 0,
    title || null,
    title || '',
    title || '',
    author || null,
    author || '',
    author || '',
    asin
  );
}

export function updateBookProgress(asin, { mrrLocation, lprLocation, progressPercent, lastKindleActivity }) {
  const db = getDb();
  db.prepare(`
    UPDATE books SET
      mrr_location = ?,
      lpr_location = ?,
      progress_percent = ?,
      last_kindle_activity = COALESCE(?, last_kindle_activity),
      updated_at = datetime('now')
    WHERE asin = ?
  `).run(mrrLocation || 0, lprLocation || 0, progressPercent || 0, lastKindleActivity || null, asin);
}

export function updateBookMapping(asin, { title, author, isbn, goodreadsBookId, storygraphBookId, ignored }) {
  const db = getDb();
  if (title !== undefined && String(title).trim() !== '') {
    db.prepare(`UPDATE books SET title = ?, updated_at = datetime('now') WHERE asin = ?`)
      .run(String(title).trim(), asin);
  }
  if (author !== undefined) {
    db.prepare(`UPDATE books SET author = ?, updated_at = datetime('now') WHERE asin = ?`)
      .run(String(author).trim(), asin);
  }
  if (isbn !== undefined) {
    const clean = String(isbn).replace(/[^0-9Xx]/g, '');
    db.prepare(`UPDATE books SET isbn = ?, updated_at = datetime('now') WHERE asin = ?`)
      .run(clean || null, asin);
  }
  if (goodreadsBookId !== undefined) {
    db.prepare(`UPDATE books SET goodreads_book_id = ?, updated_at = datetime('now') WHERE asin = ?`)
      .run(goodreadsBookId || null, asin);
  }
  if (storygraphBookId !== undefined) {
    db.prepare(`UPDATE books SET storygraph_book_id = ?, updated_at = datetime('now') WHERE asin = ?`)
      .run(storygraphBookId || null, asin);
  }
  if (ignored !== undefined) {
    db.prepare(`UPDATE books SET ignored = ?, updated_at = datetime('now') WHERE asin = ?`)
      .run(ignored ? 1 : 0, asin);
  }
}

export function markProviderSynced(asin, provider, { bookId, percent, status }) {
  const db = getDb();
  if (provider === 'goodreads') {
    db.prepare(`
      UPDATE books SET
        goodreads_book_id = COALESCE(?, goodreads_book_id),
        goodreads_synced_percent = ?,
        goodreads_status = ?,
        goodreads_synced_at = datetime('now'),
        updated_at = datetime('now')
      WHERE asin = ?
    `).run(bookId || null, percent, status, asin);
  } else if (provider === 'storygraph') {
    db.prepare(`
      UPDATE books SET
        storygraph_book_id = COALESCE(?, storygraph_book_id),
        storygraph_synced_percent = ?,
        storygraph_status = ?,
        storygraph_synced_at = datetime('now'),
        updated_at = datetime('now')
      WHERE asin = ?
    `).run(bookId || null, percent, status, asin);
  }
}

export function getRecentLogs(limit = 50) {
  return getDb().prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT ?').all(limit);
}
