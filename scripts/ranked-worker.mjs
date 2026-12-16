import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { assertLocalRankedDatabase } from './ranked-content.mjs';
import db from '../src/database.js';
import economy from '../src/stores/economyStore.js';
import starts from '../src/stores/rankedStartStore.js';
import format from '../src/services/unityReplayFormat.js';
import runner from '../src/services/unityReplayVerifier.js';
import bundles from '../src/config/rankedBundles.js';

const query = (sql, args) => db.getPool().query(sql, args);
const hash = format.payloadHash;
class Hold extends Error {}
function check(value) { if (!value) throw new Hold(); }

async function evidence(id, lock = false) {
  const { rows: [row] } = await query(`SELECT s.id,s.seed,s.settings_json AS settings,s.record_json AS record,
      s.player_id,s.replay_id,s.match_result_id,r.replay_json AS replay,b.drops_enabled,b.previous_session_id,b.wallet_address,
      c.id AS content_id,c.build,c.stage,c.tier,c.level_hash,c.config_hash,c.simulation,c.map_digest,c.config_digest,
      a.map_json,a.config_json,a.manifest_sha256,a.verifier_sha256
    FROM battlecity_unity_replay_sessions s
    JOIN battlecity_ranked_starts b ON b.session_id=s.id
    JOIN battlecity_ranked_content c ON c.id=b.content_id AND c.enabled
      AND b.map_digest=c.map_digest AND b.config_digest=c.config_digest
    JOIN battlecity_ranked_assets a ON a.content_id=c.id
    JOIN battlecity_replays r ON r.id=s.replay_id AND r.player_id=s.player_id
    JOIN battlecity_match_results m ON m.id=s.match_result_id AND m.replay_id=r.id AND m.player_id=s.player_id
    WHERE s.id=$1 AND r.validation_status <> 'rejected' AND m.validation_status='pending'
      AND r.created_at < s.expires_at AND m.created_at < s.expires_at
      AND r.duration_ticks <= floor(extract(epoch FROM r.created_at-s.issued_at)*60)+2
      ${lock ? 'FOR UPDATE OF s FOR SHARE OF r,m,c,a,b' : ''}`, [id]);
  check(row);
  bundles.requireApproval(row.build, row.manifest_sha256, row.verifier_sha256);
  const { record, replay, settings } = row;
  check(record?.id === row.replay_id && record.sessionId === id && record.playerId === row.player_id &&
    record.rewardCandidate === true && record.rankedStart === true && settings.rankedStart === true &&
    settings.magicBlock === false && record.validationStatus !== 'rejected' && record.verification?.reproducibilityStatus !== 'diverged');
  format.validateReplay(replay);
  const content = { simulationVersion: row.simulation, buildVersion: row.build, levelNumber: row.stage,
    levelHash: row.level_hash, configHash: row.config_hash, map: row.map_json, config: row.config_json };
  check(hash(content) === row.content_id && content.config.playerTier === row.tier &&
    hash(content.map) === row.map_digest && hash(content.config) === row.config_digest);
  check((settings.previousSessionId ?? null) === row.previous_session_id);
  const { campaignStart, ...base } = replay.config;
  if (row.previous_session_id) {
    const { rows: [win] } = await query(`SELECT carry_json,next_config_hash FROM battlecity_campaign_wins WHERE session_id=$1`, [row.previous_session_id]);
    check(win && campaignStart && starts.carryHash(campaignStart) === starts.carryHash(win.carry_json));
    content.config = { ...content.config, campaignStart: win.carry_json };
    content.configHash = win.next_config_hash;
  } else check(!campaignStart);
  const { rows: entries } = await query(`SELECT i.tick,i.slot,l.id,l.currency,l.event_id,
      (l.player_id=s.player_id AND l.wallet_address=$2 AND l.amount=-1
       AND l.source_type='powerup-consumption' AND l.reason='powerup-consumed'
       AND l.created_at BETWEEN s.issued_at AND r.created_at
       AND i.tick<=floor(extract(epoch FROM l.created_at-s.issued_at)*60)+2) AS valid
    FROM battlecity_ranked_inventory i JOIN battlecity_ledger_entries l ON l.id=i.entry_id
    JOIN battlecity_unity_replay_sessions s ON s.id=i.session_id JOIN battlecity_replays r ON r.id=s.replay_id
    WHERE i.session_id=$1 ORDER BY i.tick`, [id,row.wallet_address]);
  const inventory = entries.map(entry => {
    check(entry.valid && entry.currency.startsWith('item:') &&
      entry.event_id === economy.rankedEventId(id, entry.tick, entry.slot));
    const item = entry.currency.slice(5);
    check(Object.hasOwn(economy.ACTIVE_POWERUP_TYPES, item));
    return { tick: entry.tick, type: economy.ACTIVE_POWERUP_TYPES[item] };
  });
  check(inventory.length === replay.events.filter(e => e.kind === 'powerup').length);
  for (const key of ['simulationVersion','buildVersion','levelNumber','levelHash','configHash'])
    check(settings[key] === content[key] && replay[key] === content[key]);
  check(settings.mode === 'single' && settings.tickRate === 60 && replay.mode === 'single' &&
    replay.seed === Number(row.seed) && replay.completion === 'completed' && !replay.debugUsed &&
    hash(replay.map) === row.map_digest && hash(base) === row.config_digest &&
    hash(replay) === record.payloadHash && hash(record.claimedResult) === hash(replay.claimedResult));
  return { packet: { seed: Number(row.seed), content, replay, inventory }, entries, digest: row.verifier_sha256,
    payload: record.payloadHash, match: row.match_result_id, drops: row.drops_enabled };
}

// No API accepts a verdict, a collection, or a client-provided ticket.
async function attest(id, source, report) {
  check(report.reproduced === true && report.verifier === 'ranked-v2' && report.inventoryUses === source.packet.inventory.length &&
    report.simulationVersion === source.packet.content.simulationVersion &&
    hash(report.result) === hash(source.packet.replay.claimedResult) && Array.isArray(report.collections));
  format.validateClaim(report.result);
  const verification = { method: 'ranked-v2', reproducibilityStatus: 'matched', checkedAt: new Date().toISOString(), reason: null };
  await query(`UPDATE battlecity_unity_replay_sessions SET record_json=record_json || $2::jsonb WHERE id=$1`,
    [id, { verification, verificationStatus: 'verified' }]);
  await query(`INSERT INTO battlecity_gameplay_verdicts
    (session_id,payload_hash,verifier_version,reason,score,won,events_verified)
    VALUES ($1,$2,$3,'Approved solo simulation and derived pickups',$4,$5,true)`,
    [id, source.payload, 'ranked-v2/' + source.digest, report.result.score, report.result.won]);
  if (report.result.won && source.packet.content.levelNumber < 35) {
    check(/^[0-9a-f]{64}$/.test(report.nextConfigHash) && report.carry?.length === 1 && report.carry[0].slot === -1);
    format.validateConfig({ ...source.packet.content.config, campaignStart: report.carry });
    await query(`INSERT INTO battlecity_campaign_wins(session_id,next_config_hash,carry_json)
      VALUES ($1,$2,$3::jsonb)`, [id,report.nextConfigHash,JSON.stringify(report.carry)]);
  }
  // The view rechecks fuel, wallet, timing, replay and submitted score in the same transaction.
  check((await query('SELECT 1 FROM battlecity_verified_matches WHERE id=$1', [source.match])).rowCount === 1);
  let last = -1;
  for (const { index, tick } of report.collections) {
    const event = source.packet.replay.events[index];
    check(Number.isInteger(index) && index > last && event?.kind === 'pickup' && Number.isInteger(tick) &&
      tick >= event.tick && tick <= source.packet.replay.durationTicks);
    last = index;
    if (source.drops) await query(`INSERT INTO battlecity_drop_events
      (id,session_id,event_index,verified_tick,collected_at,expires_at)
      VALUES ($1,$2,$3,$4,now(),now()+interval '30 days')`, [randomUUID(), id, index, tick]);
  }
}

export async function runOne() {
  assertLocalRankedDatabase();
  await db.assertMigrationsApplied();
  const lease = randomUUID();
  const { rows: [job] } = await query(`UPDATE battlecity_ranked_jobs SET
    state='running', available_at=now()+interval '90 seconds', lease=$1, attempts=attempts+1
    WHERE session_id=(SELECT session_id FROM battlecity_ranked_jobs
      WHERE state IN ('waiting','running') AND available_at<=now()
      ORDER BY available_at, session_id FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING session_id,attempts`, [lease]);
  if (!job) return 'idle';
  const id = job.session_id;
  try {
    const source = await evidence(id);
    const report = await runner.runRanked(source.packet, source.digest);
    return await db.withTransaction(async () => {
      const owned = await query(`SELECT 1 FROM battlecity_ranked_jobs WHERE session_id=$1 AND lease=$2
        AND available_at>now() FOR UPDATE`, [id, lease]);
      if (!owned.rowCount) return 'stale';
      check(hash(source) === hash(await evidence(id, true)));
      await attest(id, source, report);
      await query("UPDATE battlecity_ranked_jobs SET state='verified',lease=NULL,reason=NULL WHERE session_id=$1", [id]);
      return 'verified';
    });
  } catch (error) {
    const invalid = error instanceof Hold || error instanceof format.ReplayError;
    const state = invalid || job.attempts >= 4 ? 'review' : 'waiting';
    const updated = await query(`UPDATE battlecity_ranked_jobs SET state=$3,lease=NULL,reason=$4,
      available_at=now()+interval '30 seconds'*attempts WHERE session_id=$1 AND lease=$2 AND available_at>now()`,
      [id, lease, state, invalid ? 'evidence_mismatch' : 'service_error']);
    return updated.rowCount ? state : 'stale';
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let stop = false;
  process.once('SIGTERM', () => { stop = true; });
  process.once('SIGINT', () => { stop = true; });
  try {
    do {
      const state = await runOne();
      if (state !== 'idle') console.log('Ranked job', state);
      if (process.argv.includes('--once')) break;
      if (state === 'idle') await delay(2000);
    } while (!stop);
  } finally { await db.closePool(); }
}
