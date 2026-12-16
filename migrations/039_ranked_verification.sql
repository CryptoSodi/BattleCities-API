-- Approved source material is installed out of band. No historical replay
-- becomes ranked or eligible for a draw when this migration runs.
CREATE TABLE battlecity_ranked_assets (
  content_id text PRIMARY KEY REFERENCES battlecity_ranked_content(id) ON DELETE CASCADE,
  map_json jsonb NOT NULL,
  config_json jsonb NOT NULL,
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  verifier_sha256 text NOT NULL CHECK (verifier_sha256 ~ '^[0-9a-f]{64}$'),
  published_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE battlecity_ranked_starts ADD COLUMN drops_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE battlecity_drop_events ADD COLUMN verified_tick integer
  CHECK (verified_tick IS NULL OR (verified_tick BETWEEN 1 AND 108000 AND collected_at IS NOT NULL));

CREATE TABLE battlecity_ranked_jobs (
  session_id text PRIMARY KEY REFERENCES battlecity_ranked_starts(session_id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','running','verified','review')),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease uuid,
  attempts integer NOT NULL DEFAULT 0,
  reason text,
  CHECK ((state='running') = (lease IS NOT NULL))
);
CREATE INDEX battlecity_ranked_queue ON battlecity_ranked_jobs (available_at)
  WHERE state IN ('waiting','running');
