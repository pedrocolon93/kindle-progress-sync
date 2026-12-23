import { getSetting, setSetting } from './db.mjs';

/**
 * Sleeps for a randomized duration between minMs and maxMs (human-like jitter).
 */
export function sleepJitter(minMs, maxMs) {
  const ms = Math.floor(minMs + Math.random() * Math.max(0, maxMs - minMs));
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isRateLimitOrBlockError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('403') ||
    msg.includes('429') ||
    msg.includes('cloudflare') ||
    msg.includes('waf') ||
    msg.includes('captcha') ||
    msg.includes('too many requests') ||
    msg.includes('session expired')
  );
}

/**
 * Circuit breaker persisted in SQLite settings so a server restart won't resume hammering a provider.
 */
export function getProviderCooldown(provider) {
  const raw = getSetting(`cooldown_${provider}`, '');
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (Date.now() < data.until) {
      return data;
    }
  } catch {
    // ignore malformed
  }
  return null;
}

export function tripProviderCooldown(provider, reason, minutes = 360) {
  const until = Date.now() + minutes * 60 * 1000;
  const payload = {
    provider,
    reason: String(reason).slice(0, 200),
    until,
    untilIso: new Date(until).toISOString(),
  };
  setSetting(`cooldown_${provider}`, JSON.stringify(payload));
  return payload;
}

export function clearProviderCooldown(provider) {
  setSetting(`cooldown_${provider}`, '');
}
