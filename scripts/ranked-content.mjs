import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertTestDatabaseTarget } from './bootstrap-test-database.mjs';
import db from '../src/database.js';
import format from '../src/services/unityReplayFormat.js';
import bundles from '../src/config/rankedBundles.js';

export function assertLocalRankedDatabase() {
  const url = new URL(assertTestDatabaseTarget(process.env));
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search || url.hash)
    throw new Error('Use an explicit loopback test database without connection options');
}

export async function publish(file, approvedHash, verifierHash) {
  assertLocalRankedDatabase();
  const bytes = await readFile(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== approvedHash || !/^[a-f0-9]{64}$/.test(verifierHash)) throw new Error('Approval digest mismatch');
  const doc = JSON.parse(bytes);
  if (doc.format !== 'ranked-content-v1' || !Array.isArray(doc.entries) || doc.entries.length !== 140)
    throw new Error('Expected all 35 stages and 4 tiers');
  bundles.requireApproval(doc.entries[0]?.buildVersion, digest, verifierHash);
  const seen = new Set();
  const rows = doc.entries.map(entry => {
    const { map, config, ...settings } = entry;
    format.validateSessionInput({ ...settings, mode: 'single', tickRate: 60 });
    format.validateJsonTree({ map, config });
    format.validateMap(map);
    format.validateConfig(config);
    const key = entry.levelNumber + '/' + config.playerTier;
    if (seen.has(key) || entry.buildVersion !== doc.entries[0].buildVersion || config.campaignStart !== undefined)
      throw new Error('Duplicate or incompatible ranked content');
    seen.add(key);
    return [format.payloadHash(entry), entry.simulationVersion, entry.buildVersion, entry.levelNumber, config.playerTier,
      entry.levelHash, entry.configHash, format.payloadHash(map), format.payloadHash(config), map, config];
  });
  await db.assertMigrationsApplied();
  return db.withTransaction(async () => {
    for (const row of rows) {
      const [id] = row;
      const { rowCount } = await db.getPool().query(`INSERT INTO battlecity_ranked_content
        (id,simulation,build,stage,tier,level_hash,config_hash,map_digest,config_digest,enabled)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true) ON CONFLICT (id) DO NOTHING`, row.slice(0, 9));
      if (rowCount) {
        await db.getPool().query(`INSERT INTO battlecity_ranked_assets
          (content_id,map_json,config_json,manifest_sha256,verifier_sha256) VALUES ($1,$2,$3,$4,$5)`,
          [id, row[9], row[10], digest, verifierHash]);
      } else {
        const previous = await db.getPool().query(`SELECT 1 FROM battlecity_ranked_assets a
          JOIN battlecity_ranked_content c ON c.id=a.content_id WHERE c.id=$1 AND c.enabled
          AND a.manifest_sha256=$2 AND a.verifier_sha256=$3 AND a.map_json=$4 AND a.config_json=$5`,
          [id, digest, verifierHash, row[9], row[10]]);
        if (!previous.rowCount) throw new Error('Conflicting or revoked content. Publish a new build.');
      }
    }
    return rows.length;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log('Approved ranked entries', await publish(...process.argv.slice(2)));
  } finally { await db.closePool(); }
}
