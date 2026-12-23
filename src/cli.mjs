#!/usr/bin/env node
import { config } from './config.mjs';
import { listBooks } from './db.mjs';
import { deregisterKindleDevice, registerKindleDevice } from './kindle/auth.mjs';
import { GoodreadsClient } from './providers/goodreads.mjs';
import { StoryGraphClient } from './providers/storygraph.mjs';
import { startServer } from './server.mjs';
import { runSync } from './sync.mjs';

const [cmd, ...args] = process.argv.slice(2);

function hasFlag(name) {
  return args.includes(`--${name}`);
}

function getFlag(name, fallback = '') {
  const idx = args.indexOf(`--${name}`);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--')) {
    return args[idx + 1];
  }
  const prefixed = args.find((a) => a.startsWith(`--${name}=`));
  return prefixed ? prefixed.slice(name.length + 3) : fallback;
}

switch (cmd) {
  case 'register': {
    const dev = await registerKindleDevice({
      domain: getFlag('domain', 'com'),
      openBrowser: hasFlag('open'),
    });
    console.log(`Registered "${dev.userDeviceName}"`);
    break;
  }

  case 'deregister': {
    const res = await deregisterKindleDevice();
    console.log(`Deregister HTTP ${res.status}: ${res.text}`);
    break;
  }

  case 'sync': {
    const dryRun = hasFlag('dry-run');
    const maxBooks = Number(getFlag('max', '0')) || undefined;
    const summary = await runSync({ dryRun, ...(maxBooks ? { maxBooks } : {}) });
    console.log(JSON.stringify(summary, null, 2));
    break;
  }

  case 'books': {
    const onlyActive = !hasFlag('all');
    const books = listBooks({ limit: 100, onlyActive });
    if (books.length === 0) {
      console.log('No books cached yet. Run: npm run sync -- --dry-run');
      break;
    }
    for (const b of books) {
      const done = b.progress_percent >= config.finishedThreshold ? ' [Done]' : '';
      const isbn = b.isbn ? ` [ISBN ${b.isbn}]` : '';
      const gr = b.goodreads_synced_percent != null ? ` GR:${b.goodreads_synced_status || b.goodreads_status}(${b.goodreads_synced_percent}%)` : '';
      const sg = b.storygraph_synced_percent != null ? ` SG:${b.storygraph_status}(${b.storygraph_synced_percent}%)` : '';
      console.log(`${String(b.progress_percent).padStart(3)}%${done.padEnd(7)}  ${b.title}${isbn}${gr}${sg}`);
    }
    break;
  }

  case 'set-cookie': {
    const [provider, ...rest] = args;
    const cookie = rest.join(' ').trim();
    if (!cookie || (provider !== 'goodreads' && provider !== 'storygraph')) {
      console.error('Usage: node src/cli.mjs set-cookie <goodreads|storygraph> "<cookie>"');
      process.exit(1);
    }
    if (provider === 'goodreads') new GoodreadsClient().setCookie(cookie);
    else new StoryGraphClient().setCookie(cookie);
    console.log(`Saved ${provider} cookie.`);
    break;
  }

  case 'test-auth': {
    const gr = await new GoodreadsClient().testConnection();
    const sg = await new StoryGraphClient().testConnection();
    console.log('Goodreads:', gr);
    console.log('StoryGraph:', sg);
    break;
  }

  case 'serve': {
    const port = Number(getFlag('port', '0')) || undefined;
    startServer({ ...(port ? { port } : {}) });
    break;
  }

  default:
    console.log(`Kindle Progress Sync CLI

Usage:
  node src/cli.mjs serve [--port 8787]         Start web dashboard & background poller
  node src/cli.mjs sync [--dry-run] [--max N]  Run one sync pass now
  node src/cli.mjs books [--all]               Show tracked books from SQLite
  node src/cli.mjs register [--open]           Register virtual Kindle device
  node src/cli.mjs deregister                  Remove virtual Kindle device
  node src/cli.mjs set-cookie <goodreads|storygraph> "<cookie>"
  node src/cli.mjs test-auth                   Verify Goodreads & StoryGraph cookies`);
    process.exit(cmd ? 1 : 0);
}
