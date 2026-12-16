const storage = require('../config/storageConfig');
const database = require('../database');
const crypto = require('node:crypto');
const buckets = new Map();

const LIMITS = {
  'shop-purchase-track': { max: 30, windowMs: 60000 },
  'cherry-session': { max: 20, windowMs: 60000 },
  'referrals': { max: 10, windowMs: 60000 },
  'drop-claim': { max: 20, windowMs: 60000 },
  'drop-roll': { max: 90, windowMs: 60000 },
  'social-check': { max: 10, windowMs: 60000 },
  'magic-session': { max: 6, windowMs: 60000 },
  'magic-drop': { max: 90, windowMs: 60000 },
  'session-create': { max: 20, windowMs: 60 * 1000 },
  'cherry-chat-token': { max: 20, windowMs: 60 * 1000 },
  'wallet-challenge': { max: 20, windowMs: 60 * 1000 },
  'matches-submit': { max: 10, windowMs: 60 * 1000 },
  'replay-session-create': { max: 20, windowMs: 60 * 1000 },
  'replay-submit': { max: 10, windowMs: 60 * 1000 },
  'replay-read': { max: 60, windowMs: 60 * 1000 },
  'swap-verify': { max: 20, windowMs: 60 * 1000 },
  'discord-verification-code': { max: 5, windowMs: 60 * 1000 },
  'presence-heartbeat': { max: 120, windowMs: 60 * 1000 },
  'shop-purchase-quote': { max: 20, windowMs: 60 * 1000 },
  'shop-purchase-verify': { max: 20, windowMs: 60 * 1000 },
  'shop-purchase-submit': { max: 10, windowMs: 60 * 1000 },
  'x-oauth-start': { max: 10, windowMs: 60 * 1000 },
  'native-oauth-start': { max: 10, windowMs: 60 * 1000 },
  'skr-swap-quote': { max: 20, windowMs: 60 * 1000 },
  'skr-swap-execute': { max: 20, windowMs: 60 * 1000 },
  'x-oauth-callback': { max: 10, windowMs: 60 * 1000 },
  // A user-resource lookup costs X API credits. It is only reachable through
  // an explicit OAuth refresh, and this cap prevents repeated clicks from
  // becoming an unexpected spend.
  'x-follow-check': { max: 3, windowMs: 24 * 60 * 60 * 1000 },
};

let cleanupAt = 0;

async function allow(bucketName, key) {
  if (!Object.hasOwn(LIMITS, bucketName)) return false;
  const { max, windowMs } = LIMITS[bucketName];
  const hash = crypto.createHash('sha256').update(bucketName + ':' + key).digest('hex');
  const now = Date.now();
  if (storage.hasDatabaseConfig()) {
    await database.assertMigrationsApplied();
    const pool = database.getPool();
    if (now >= cleanupAt) {
      cleanupAt = now + 10000;
      await pool.query(`DELETE FROM battlecity_rate_windows WHERE key_hash IN (
        SELECT key_hash FROM battlecity_rate_windows WHERE expires_at <= now()
        ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
    }
    const result = await pool.query(`INSERT INTO battlecity_rate_windows AS w (key_hash,hits,expires_at)
      VALUES ($1, ARRAY[now()], now() + $2 * interval '1 millisecond')
      ON CONFLICT (key_hash) DO UPDATE SET
        hits = array_append(battlecity_recent_hits(w.hits, now() - $2 * interval '1 millisecond'), now()),
        expires_at = GREATEST(w.expires_at, excluded.expires_at)
      WHERE cardinality(battlecity_recent_hits(w.hits, now() - $2 * interval '1 millisecond')) < $3`,
    [hash, windowMs, max]);
    return result.rowCount === 1;
  }

  // Development only. Never clear active limits to make room for new keys.
  if (now >= cleanupAt) {
    cleanupAt = now + 10000;
    for (const [id, entry] of buckets) if (entry.expiresAt <= now) buckets.delete(id);
  }
  if (!buckets.has(hash) && buckets.size >= 10000) return false;
  const hits = (buckets.get(hash)?.hits || []).filter(time => now - time < windowMs);
  if (hits.length >= max) return false;
  buckets.set(hash, { hits: [...hits, now], expiresAt: now + windowMs });
  return true;
}

module.exports = { allow };
