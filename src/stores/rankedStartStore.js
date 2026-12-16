const database = require('../database');
const { ReplayError, payloadHash } = require('../services/unityReplayFormat');

// Called in the session INSERT transaction. There is no second fuel debit.
async function bindStart(session, requestId, wallet) {
  if (process.env.BATTLECITY_RANKED_STARTS_ENABLED !== '1') throw new ReplayError(503, 'Ranked starts unavailable');
  if (!wallet || session.magicBlock || session.mode !== 'single' || typeof requestId !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId)) {
    throw new ReplayError(400, 'Invalid ranked start');
  }
  if (session.levelNumber !== 1) throw new ReplayError(409, 'Start a ranked campaign at stage one');
  const db = database.getPool();
  const args = [session.playerId, requestId.toLowerCase(), wallet, session.id, session.simulationVersion,
    session.buildVersion, session.levelNumber, session.levelHash, session.configHash, dropsEnabled()];
  const result = await db.query(`INSERT INTO battlecity_ranked_starts
    (session_id, fuel_entry_id, content_id, wallet_address, drops_enabled)
    SELECT s.id, l.id, c.id, l.wallet_address, $10 FROM battlecity_ledger_entries l
    JOIN battlecity_unity_replay_sessions s ON s.player_id=l.player_id AND s.id=$4
    JOIN battlecity_ranked_content c ON c.enabled AND c.tier+1=-l.amount
      AND c.simulation=$5 AND c.build=$6 AND c.stage=$7 AND c.level_hash=$8 AND c.config_hash=$9
    JOIN battlecity_ranked_assets a ON a.content_id=c.id
    WHERE l.player_id=$1 AND l.source_type='fuel-consumption' AND l.source_id=$2
      AND l.wallet_address=$3 AND l.currency='fuel' AND l.reason='match-started'
      AND l.created_at BETWEEN s.issued_at - interval '5 minutes' AND s.issued_at
    ON CONFLICT (fuel_entry_id) DO NOTHING RETURNING session_id`, args);
  if (result.rowCount === 1) return;
  // A lost response must return the original seed, never issue another start.
  const prior = await db.query(`SELECT s.* FROM battlecity_ranked_starts b
    JOIN battlecity_ledger_entries l ON l.id=b.fuel_entry_id
    JOIN battlecity_unity_replay_sessions s ON s.id=b.session_id AND s.player_id=l.player_id
    WHERE s.player_id=$1 AND l.source_type='fuel-consumption' AND l.source_id=$2 AND b.wallet_address=$3`, args.slice(0, 3));
  const row = prior.rows[0];
  if (row && Date.parse(row.expires_at) <= Date.now()) throw new ReplayError(410, 'Ranked start expired');
  if (!row || ['simulationVersion', 'buildVersion', 'levelNumber', 'levelHash', 'configHash', 'tickRate', 'mode']
    .some(key => row.settings_json[key] !== session[key])) throw new ReplayError(409, 'Start requires fresh fuel and approved content');
  await db.query('DELETE FROM battlecity_unity_replay_sessions WHERE id=$1 AND replay_id IS NULL', [session.id]);
  return row;
}

async function continueRun(session, wallet) {
  if (process.env.BATTLECITY_RANKED_STARTS_ENABLED !== '1') throw new ReplayError(503, 'Ranked starts unavailable');
  if (!wallet || session.magicBlock || session.mode !== 'single') throw new ReplayError(400, 'Invalid campaign');
  const db = database.getPool();
  const { rows: [parent] } = await db.query(`SELECT s.settings_json,s.expires_at,s.record_json,
      j.state,m.validation_status,b.drops_enabled,c.tier,c.config_hash,c.enabled,
      v.won,v.next_config_hash
    FROM battlecity_ranked_starts b JOIN battlecity_unity_replay_sessions s ON s.id=b.session_id
    JOIN battlecity_ranked_content c ON c.id=b.content_id
    LEFT JOIN battlecity_match_results m ON m.id=s.match_result_id
    LEFT JOIN battlecity_ranked_jobs j ON j.session_id=s.id
    LEFT JOIN battlecity_verified_runs v ON v.session_id=s.id
    WHERE s.id=$1 AND s.player_id=$2 AND b.wallet_address=$3 FOR UPDATE OF b`,
    [session.previousSessionId, session.playerId, wallet]);
  if (!parent || !parent.enabled || parent.settings_json.levelNumber + 1 !== session.levelNumber ||
      parent.settings_json.buildVersion !== session.buildVersion || parent.settings_json.simulationVersion !== session.simulationVersion ||
      parent.validation_status === 'rejected' || parent.state === 'review' || parent.record_json?.validationStatus === 'rejected' ||
      (parent.record_json && !parent.record_json.claimedResult.won))
    throw new ReplayError(409, 'Campaign cannot advance');
  const { rows: [prior] } = await db.query(`SELECT s.* FROM battlecity_ranked_starts b
    JOIN battlecity_unity_replay_sessions s ON s.id=b.session_id WHERE b.previous_session_id=$1`, [session.previousSessionId]);
  if (prior) {
    if (!parent.won || Date.parse(prior.expires_at) <= Date.now() || prior.settings_json.levelHash !== session.levelHash ||
        prior.settings_json.configHash !== session.configHash) throw new ReplayError(409, 'Different or expired continuation');
    await db.query('DELETE FROM battlecity_unity_replay_sessions WHERE id=$1', [session.id]);
    return prior;
  }
  if (Date.parse(parent.expires_at) <= Date.now()) throw new ReplayError(410, 'Campaign expired');
  if (parent.state !== 'verified') throw new ReplayError(425, 'Waiting for previous stage verification');
  if (!parent.won || parent.next_config_hash !== session.configHash) throw new ReplayError(409, 'Campaign state mismatch');
  const created = await db.query(`INSERT INTO battlecity_ranked_starts
      (session_id,previous_session_id,wallet_address,content_id,drops_enabled)
    SELECT $1,$2,$3,c.id,$4 FROM battlecity_ranked_content c JOIN battlecity_ranked_assets a ON a.content_id=c.id
    WHERE c.enabled AND c.simulation=$5 AND c.build=$6 AND c.stage=$7 AND c.level_hash=$8
      AND c.config_hash=$9 AND c.tier=$10`,
    [session.id, session.previousSessionId, wallet, parent.drops_enabled && dropsEnabled(), session.simulationVersion,
      session.buildVersion, session.levelNumber, session.levelHash, parent.config_hash, parent.tier]);
  if (created.rowCount !== 1) throw new ReplayError(409, 'Unapproved campaign stage');
}

// Mono and .NET can emit different decimal representations of the same timer.
function carryHash(carry) {
  return payloadHash(carry?.map(tank => ({ ...tank, speedBoost: Math.fround(tank.speedBoost), rapidFire: Math.fround(tank.rapidFire) })) ?? null);
}

async function checkContent(db, session, replay) {
  const { campaignStart, ...base } = replay.config;
  if (session.previousSessionId) {
    const { rows: [win] } = await db.query('SELECT carry_json FROM battlecity_campaign_wins WHERE session_id=$1', [session.previousSessionId]);
    if (!win || !campaignStart || carryHash(win.carry_json) !== carryHash(campaignStart))
      throw new ReplayError(409, 'Unverified campaign state');
  } else if (campaignStart) throw new ReplayError(409, 'Unexpected campaign state');
  const result = await db.query(`UPDATE battlecity_ranked_starts b SET map_digest=$2, config_digest=$3
    FROM battlecity_ranked_content c WHERE b.session_id=$1 AND c.id=b.content_id AND c.enabled
      AND c.map_digest=$2 AND c.config_digest=$3`, [session.id, payloadHash(replay.map), payloadHash(base)]);
  if (!result.rowCount) throw new ReplayError(409, 'Recording does not match approved content');
}
function dropsEnabled() {
  return process.env.BATTLECITY_DROP_REWARDS_ENABLED === '1' && process.env.BATTLECITY_VERIFIED_DROPS_ENABLED === '1';
}

async function offer(player, body) {
  if (process.env.BATTLECITY_RANKED_STARTS_ENABLED !== '1' || player.provider !== 'wallet' ||
      !player.walletAddress || !require('../config/storageConfig').hasDatabaseConfig() ||
      body.rankedStage !== 1 || !Number.isInteger(body.tankTier) ||
      typeof body.rankedBuild !== 'string' || body.rankedBuild.length > 64) return false;
  const result = await database.getPool().query(`SELECT 1 FROM battlecity_ranked_content c
    JOIN battlecity_ranked_assets a ON a.content_id=c.id
    WHERE c.enabled AND c.build=$1 AND c.stage=$2 AND c.tier=$3 LIMIT 1`,
    [body.rankedBuild, body.rankedStage, body.tankTier]);
  return result.rowCount === 1;
}
module.exports = { continueRun, carryHash, bindStart, checkContent, offer, dropsEnabled };
