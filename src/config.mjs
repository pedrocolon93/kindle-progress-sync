import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadDotEnv();

const DATA_DIR = path.join(ROOT_DIR, 'data');
const ROOT_DEVICE = path.join(ROOT_DIR, 'device.json');
const DATA_DEVICE = path.join(DATA_DIR, 'device.json');

export const config = {
  rootDir: ROOT_DIR,
  dataDir: DATA_DIR,
  dbPath: path.join(DATA_DIR, 'sync.db'),
  // Prefer data/device.json for clean Docker volume mounts, falling back to ./device.json if already present locally
  deviceFile: fs.existsSync(DATA_DEVICE) || !fs.existsSync(ROOT_DEVICE) ? DATA_DEVICE : ROOT_DEVICE,
  port: Number(process.env.PORT || 8787),
  host: process.env.HOST || '127.0.0.1',
  dashboardPassword: process.env.DASHBOARD_PASSWORD || '',
  pollIntervalMinutes: Number(process.env.POLL_INTERVAL_MINUTES ?? 30),
  includeEbok: process.env.INCLUDE_EBOK === 'true',
  maxBooksPerPoll: Number(process.env.MAX_BOOKS_PER_POLL || 40),
  finishedThreshold: Number(process.env.FINISHED_THRESHOLD || 98),
  goodreadsCookie: process.env.GOODREADS_COOKIE || '',
  storygraphCookie: process.env.STORYGRAPH_COOKIE || '',
  openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
  openrouterModel: process.env.OPENROUTER_MODEL || 'nvidia/nemotron-3.5-lightning:free',
  openrouterWebSearch: process.env.OPENROUTER_WEB_SEARCH === 'true',
};
