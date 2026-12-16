import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { assertTestDatabaseTarget } from './bootstrap-test-database.mjs';

const { Client } = createRequire(import.meta.url)('pg');
const url = new URL(assertTestDatabaseTarget({
  NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.BATTLECITY_TEST_DATABASE_URL,
}));
if (url.search || url.hash) throw new Error('Use an explicit loopback clone URL without connection options.');
const files = ['038_gameplay_authority.sql', '039_ranked_verification.sql', '040_ranked_campaign.sql'];
const migrations = await Promise.all(files.map(async file =>
  (await readFile(new URL('../migrations/' + file, import.meta.url), 'utf8')).replaceAll('\r\n', '\n')));
const client = new Client({ connectionString: url.toString(), ssl: false });
const checksums = migrations.map(sql => createHash('sha256').update(sql).digest('hex'));

async function fingerprint(table) {
  if (!/^battlecity_[a-z0-9_]+$/.test(table)) throw new Error('Unexpected table name');
  // Compare every original column. The one added column must be null on old rows.
  const projection = table === 'battlecity_ranking_periods' ? "to_jsonb(t) - 'standings_version'" : 'to_jsonb(t)';
  const result = await client.query(`SELECT count(*) AS n,
    sum(hashtextextended((${projection})::text, 0)::numeric) AS a,
    sum(hashtextextended((${projection})::text, 1)::numeric) AS b
    FROM public."${table}" t`);
  return JSON.stringify(result.rows[0]);
}

try {
  await client.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    await client.query("SET LOCAL lock_timeout='3s'");
    await client.query("SET LOCAL statement_timeout='120s'");
    const state = (await client.query(`SELECT current_database() AS db,
      (SELECT version FROM battlecity_schema_migrations ORDER BY version DESC LIMIT 1) AS version`)).rows[0];
    if (state.db !== url.pathname.slice(1) || state.version !== '037_shop_purchase_recovery') {
      throw new Error('Use an isolated local copy at migration 037.');
    }
    const { rows } = await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'battlecity_%'");
    const snapshots = new Map();
    for (const { tablename } of rows) snapshots.set(tablename, await fingerprint(tablename));
    for (const sql of migrations) await client.query(sql);
    for (const [table, expected] of snapshots) {
      if (await fingerprint(table) !== expected) throw new Error('Unexpected row changes in ' + table);
    }
    for (const source of ['battlecity_ranked_matches', 'battlecity_verified_matches', 'battlecity_ranked_assets', 'battlecity_ranked_jobs', 'battlecity_ranked_inventory', 'battlecity_campaign_wins',
      'battlecity_ranking_periods WHERE standings_version IS NOT NULL']) {
      if ((await client.query('SELECT 1 FROM ' + source + ' LIMIT 1')).rowCount) throw new Error('Unexpected historical eligibility');
    }
    console.log('Compared original columns across %d tables.', snapshots.size);
    files.forEach((file,i) => console.log(file, checksums[i]));
  } finally {
    await client.query('ROLLBACK');
    console.log('Rehearsal rolled back.');
  }
} catch (error) {
  console.error('Migration rehearsal failed. Check the isolated restore, version and permissions.', error.code || 'validation');
  process.exitCode = 1;
} finally { await client.end(); }
