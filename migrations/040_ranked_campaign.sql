-- A root consumes one unique fuel receipt. Only verified wins can have a child.
ALTER TABLE battlecity_ranked_starts ALTER COLUMN fuel_entry_id DROP NOT NULL;
ALTER TABLE battlecity_ranked_starts ADD COLUMN previous_session_id text UNIQUE
  REFERENCES battlecity_ranked_starts(session_id);
ALTER TABLE battlecity_ranked_starts ADD CONSTRAINT ranked_start_source
  CHECK (num_nonnulls(fuel_entry_id,previous_session_id)=1 AND previous_session_id IS DISTINCT FROM session_id);

CREATE TABLE battlecity_campaign_wins (
  session_id text PRIMARY KEY REFERENCES battlecity_gameplay_verdicts(session_id) ON DELETE CASCADE,
  next_config_hash text NOT NULL CHECK (next_config_hash ~ '^[a-f0-9]{64}$'),
  carry_json jsonb NOT NULL CHECK (jsonb_typeof(carry_json)='array' AND jsonb_array_length(carry_json)=1)
);

CREATE TABLE battlecity_ranked_inventory (
  session_id text NOT NULL REFERENCES battlecity_ranked_starts(session_id),
  tick integer NOT NULL CHECK (tick BETWEEN 1 AND 108000),
  slot integer NOT NULL CHECK (slot BETWEEN 0 AND 3),
  entry_id text NOT NULL UNIQUE REFERENCES battlecity_ledger_entries(id),
  PRIMARY KEY(session_id,tick)
);

-- Every stage must have valid evidence. A rejected or disabled ancestor
-- removes the whole suffix from competition. Reviews must proceed in order.
CREATE VIEW battlecity_verified_runs AS
WITH RECURSIVE candidates AS (
  SELECT m.id,m.player_id,m.wallet_address,m.level_number,v.score,v.won,
    LEAST(2000,v.score / 10 + (c.stage-1)*100 + CASE WHEN v.won THEN 500 ELSE 0 END) AS points,
    s.id AS session_id,s.issued_at,s.expires_at,s.settings_json->>'configHash' AS declared_hash,
    c.build,c.simulation,c.tier,c.config_hash,b.previous_session_id,b.fuel_entry_id,
    v.verified_at,m.validation_status='accepted' AND a.decision IS NOT DISTINCT FROM 'accepted' AS accepted,
    m.game_points,w.next_config_hash
  FROM battlecity_match_results m
  JOIN battlecity_unity_replay_sessions s ON s.match_result_id=m.id AND s.replay_id=m.replay_id AND s.player_id=m.player_id
  JOIN battlecity_replays r ON r.id=s.replay_id AND r.player_id=s.player_id
  JOIN battlecity_ranked_starts b ON b.session_id=s.id AND b.wallet_address=m.wallet_address
  JOIN battlecity_ranked_content c ON c.id=b.content_id AND c.enabled AND c.stage=m.level_number
    AND c.map_digest=b.map_digest AND c.config_digest=b.config_digest
  JOIN battlecity_gameplay_verdicts v ON v.session_id=s.id AND v.payload_hash=s.record_json->>'payloadHash' AND v.events_verified
  LEFT JOIN battlecity_campaign_wins w ON w.session_id=s.id
  LEFT JOIN battlecity_match_prize_reviews a ON a.result_id=m.id
  WHERE m.provider='wallet' AND m.mode='single' AND m.validation_status <> 'rejected'
    AND r.validation_status <> 'rejected' AND r.level_number=c.stage AND m.score=v.score AND m.won=v.won
    AND s.settings_json->>'simulationVersion'=c.simulation AND s.settings_json->>'buildVersion'=c.build
    AND s.settings_json->>'levelHash'=c.level_hash AND s.record_json->>'rewardCandidate'='true'
    AND s.record_json->'verification'->>'reproducibilityStatus'='matched'
    AND r.created_at >= s.issued_at AND r.created_at < s.expires_at
    AND m.created_at >= r.created_at AND m.created_at < s.expires_at
), chain AS (
  SELECT x.*, true AS review_ready FROM candidates x
  JOIN battlecity_ledger_entries l ON l.id=x.fuel_entry_id AND l.player_id=x.player_id
    AND l.source_type='fuel-consumption' AND l.reason='match-started' AND l.currency='fuel'
    AND l.amount=-(x.tier+1) AND l.wallet_address=x.wallet_address
    AND l.created_at BETWEEN x.issued_at - interval '5 minutes' AND x.issued_at
  WHERE x.declared_hash=x.config_hash
  UNION ALL
  SELECT x.*, p.review_ready AND p.accepted AND p.game_points=p.points FROM chain p
  JOIN candidates x ON p.session_id=x.previous_session_id AND p.won
    AND x.level_number=p.level_number+1 AND x.player_id=p.player_id AND x.wallet_address=p.wallet_address
    AND x.build=p.build AND x.simulation=p.simulation AND x.tier=p.tier AND x.config_hash=p.config_hash
    AND x.declared_hash=p.next_config_hash AND x.issued_at>=p.verified_at AND x.issued_at<p.expires_at
)
SELECT * FROM chain;

CREATE OR REPLACE VIEW battlecity_verified_matches AS
  SELECT id,player_id,wallet_address,level_number,score,won,points FROM battlecity_verified_runs;
CREATE OR REPLACE VIEW battlecity_ranked_matches AS
  SELECT m.* FROM battlecity_match_results m JOIN battlecity_verified_runs v ON v.id=m.id
  WHERE v.review_ready AND v.accepted AND v.points=m.game_points;
