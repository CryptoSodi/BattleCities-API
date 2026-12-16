const db = require('../database');
const { dropsEnabled } = require('./rankedStartStore');

async function readStatus(player, replayId) {
  if (player.provider !== 'wallet' || !player.walletAddress) return null;
  const result = await db.getPool().query(`SELECT s.match_result_id, m.validation_status, j.state,
      ranked.id AS accepted, c.enabled, verified.id AS verified, e.id AS ticket, e.expires_at > now() AS active,
      d.id AS claim, d.status, d.amount, d.expires_at > now() AS claim_active, d.delivery_signature IS NOT NULL AS prepared
    FROM battlecity_unity_replay_sessions s
    JOIN battlecity_ranked_starts b ON b.session_id=s.id
    JOIN battlecity_ranked_content c ON c.id=b.content_id
    LEFT JOIN battlecity_ranked_jobs j ON j.session_id=s.id
    LEFT JOIN battlecity_match_results m ON m.id=s.match_result_id
    LEFT JOIN battlecity_verified_matches verified ON verified.id=m.id
    LEFT JOIN battlecity_ranked_matches ranked ON ranked.id=m.id
    LEFT JOIN battlecity_drop_events e ON e.session_id=s.id AND e.verified_tick IS NOT NULL
      AND b.drops_enabled AND ranked.id IS NOT NULL AND e.collected_at <= now()
    LEFT JOIN battlecity_batc_powerup_drops d ON d.id=e.drop_id AND d.player_id=s.player_id AND d.wallet_address=b.wallet_address
    WHERE s.replay_id=$1 AND s.player_id=$2 AND b.wallet_address=$3 ORDER BY e.event_index`,
  [replayId, player.id, player.walletAddress]);
  const first = result.rows[0];
  if (!first) return null;
  const competitiveStatus = first.validation_status === 'rejected' ? 'rejected' :
    first.accepted ? 'accepted' : !first.enabled || first.state === 'review' || (first.state === 'verified' && !first.verified) ? 'held' :
      first.state === 'verified' ? 'awaiting_review' : 'pending';
  const earnedDrops = [];
  let deliveredBatc = 0, expiredDrops = 0, dropsPaused = false;
  for (const row of result.rows) {
    if (!row.ticket || row.status === 'none') continue;
    if (row.status === 'delivered') { deliveredBatc += Number(row.amount); continue; }
    if (row.claim ? !row.claim_active && !row.prepared : !row.active) { expiredDrops++; continue; }
    if (!dropsEnabled()) { dropsPaused = true; continue; }
    earnedDrops.push({ requestId: row.ticket, claimId: row.claim });
  }
  return { matchId: first.match_result_id, competitiveStatus, earnedDrops, deliveredBatc, expiredDrops, dropsPaused };
}
module.exports = { readStatus };
