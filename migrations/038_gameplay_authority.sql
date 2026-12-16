-- Empty by design. Only the content publisher, independent adjudicator and
-- gameplay authority may populate their respective tables. No historic grants.
CREATE TABLE battlecity_ranked_content (
  id text PRIMARY KEY,
  simulation text NOT NULL CHECK (simulation = 'unity-sim-v1'),
  build text NOT NULL,
  stage integer NOT NULL CHECK (stage BETWEEN 1 AND 35),
  tier integer NOT NULL CHECK (tier BETWEEN 0 AND 3),
  level_hash text NOT NULL,
  config_hash text NOT NULL,
  map_digest text NOT NULL CHECK (map_digest ~ '^[0-9a-f]{64}$'),
  config_digest text NOT NULL CHECK (config_digest ~ '^[0-9a-f]{64}$'),
  enabled boolean NOT NULL DEFAULT false,
  UNIQUE (simulation, build, stage, tier, level_hash, config_hash)
);

CREATE TABLE battlecity_ranked_starts (
  session_id text PRIMARY KEY REFERENCES battlecity_unity_replay_sessions(id),
  fuel_entry_id text NOT NULL UNIQUE REFERENCES battlecity_ledger_entries(id),
  content_id text NOT NULL REFERENCES battlecity_ranked_content(id),
  wallet_address text NOT NULL,
  map_digest text,
  config_digest text
);

-- An independent verdict covers the complete recording including event authority.
-- Neither the API nor the replay reproduction command issues these verdicts.
CREATE TABLE battlecity_gameplay_verdicts (
  session_id text PRIMARY KEY REFERENCES battlecity_ranked_starts(session_id),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  verifier_version text NOT NULL CHECK (length(verifier_version) > 0),
  reason text NOT NULL CHECK (length(reason) > 0),
  score integer NOT NULL CHECK (score BETWEEN 0 AND 1000000),
  won boolean NOT NULL,
  events_verified boolean NOT NULL DEFAULT false,
  verified_at timestamptz NOT NULL DEFAULT now()
);

CREATE VIEW battlecity_verified_matches AS
SELECT m.id, m.player_id, m.wallet_address, m.level_number, v.score, v.won,
       LEAST(2000, v.score / 10 + (c.stage - 1) * 100 + CASE WHEN v.won THEN 500 ELSE 0 END) AS points
FROM battlecity_match_results m
JOIN battlecity_unity_replay_sessions s ON s.match_result_id=m.id
  AND s.replay_id=m.replay_id AND s.player_id=m.player_id
JOIN battlecity_replays r ON r.id=s.replay_id AND r.player_id=s.player_id
JOIN battlecity_ranked_starts b ON b.session_id=s.id AND b.wallet_address=m.wallet_address
JOIN battlecity_ranked_content c ON c.id=b.content_id AND c.enabled AND c.stage=m.level_number
  AND c.map_digest=b.map_digest AND c.config_digest=b.config_digest
JOIN battlecity_ledger_entries l ON l.id=b.fuel_entry_id AND l.player_id=m.player_id
  AND l.source_type='fuel-consumption' AND l.reason='match-started' AND l.currency='fuel'
  AND l.amount=-(c.tier+1) AND l.wallet_address=m.wallet_address
JOIN battlecity_gameplay_verdicts v ON v.session_id=s.id
  AND v.payload_hash=s.record_json->>'payloadHash' AND v.events_verified
WHERE m.provider='wallet' AND m.mode='single' AND m.validation_status <> 'rejected'
  AND r.validation_status <> 'rejected' AND r.level_number=c.stage
  AND m.score=v.score AND m.won=v.won
  AND s.settings_json->>'simulationVersion'=c.simulation AND s.settings_json->>'buildVersion'=c.build
  AND s.settings_json->>'levelHash'=c.level_hash AND s.settings_json->>'configHash'=c.config_hash
  AND s.record_json->>'rewardCandidate'='true'
  AND s.record_json->'verification'->>'reproducibilityStatus'='matched'
  AND l.created_at BETWEEN s.issued_at - interval '5 minutes' AND s.issued_at
  AND r.created_at >= s.issued_at AND r.created_at < s.expires_at
  AND m.created_at >= r.created_at AND m.created_at < s.expires_at;

CREATE VIEW battlecity_ranked_matches AS
SELECT m.* FROM battlecity_match_results m
JOIN battlecity_verified_matches v ON v.id=m.id AND v.points=m.game_points
JOIN battlecity_match_prize_reviews a ON a.result_id=m.id AND a.decision='accepted'
WHERE m.validation_status='accepted';

-- A trusted gameplay service mints one opaque request id per actual event.
-- Collection must be attested independently before signing a transfer.
CREATE TABLE battlecity_drop_events (
  id uuid PRIMARY KEY,
  session_id text NOT NULL REFERENCES battlecity_ranked_starts(session_id),
  event_index integer NOT NULL CHECK (event_index >= 0),
  expires_at timestamptz NOT NULL,
  collected_at timestamptz,
  drop_id text UNIQUE REFERENCES battlecity_batc_powerup_drops(id),
  UNIQUE (session_id, event_index)
);

ALTER TABLE battlecity_ranking_periods ADD COLUMN standings_version integer;

CREATE TABLE battlecity_rate_windows (
  key_hash text PRIMARY KEY,
  hits timestamptz[] NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX battlecity_rate_windows_expiry ON battlecity_rate_windows (expires_at);

CREATE FUNCTION battlecity_recent_hits(hits timestamptz[], cutoff timestamptz)
RETURNS timestamptz[] LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT ARRAY(SELECT hit FROM unnest(hits) hit WHERE hit > cutoff)
$$;
