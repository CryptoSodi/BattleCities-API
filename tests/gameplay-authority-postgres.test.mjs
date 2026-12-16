import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { assertTestDatabaseTarget } from '../scripts/bootstrap-test-database.mjs';

const require = createRequire(import.meta.url);
const target = process.env.BATTLECITY_TEST_DATABASE_URL;
// The Oracle restore gate compares every row. Its live-sized daily budget
// must never be used for a synthetic cap test. Exercise the views read-only.
const restored = target && /^\/bc_api_check_[0-9a-f]{12}_\d+$/.test(new URL(target).pathname);
test('restored clone has no unreviewed ranked matches', { skip: !target }, async () => {
  const url = new URL(target);
  if (!restored) assertTestDatabaseTarget({ NODE_ENV: 'test', DATABASE_URL: target });
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
  const client = new (require('pg').Client)({ connectionString: target, ssl: false });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const result = await client.query(`SELECT 1 FROM battlecity_ranked_matches m
      LEFT JOIN battlecity_match_prize_reviews r ON r.result_id=m.id
      WHERE m.validation_status <> 'accepted' OR r.decision IS DISTINCT FROM 'accepted'
        OR m.level_number NOT BETWEEN 1 AND 35 LIMIT 1`);
    assert.equal(result.rowCount, 0);
  } finally { await client.end(); }
});

test('ranked starts, approval, shared budgets and concurrent settlement on PostgreSQL', { skip: !target || restored }, async t => {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = assertTestDatabaseTarget({ NODE_ENV: 'test', DATABASE_URL: target });
  process.env.BATTLECITY_STORAGE_MODE = 'postgres';
  process.env.BATTLECITY_RANKED_STARTS_ENABLED = '1';
  const db = require('../dist/src/database');
  const pool = db.getPool();
  const players = require('../dist/src/stores/playerStore');
  const economy = require('../dist/src/stores/economyStore');
  const sessions = require('../dist/src/stores/unityReplayStore');
  const format = require('../dist/src/services/unityReplayFormat');
  const matches = require('../dist/src/stores/matchResultStore');
  const reviews = require('../dist/src/stores/matchPrizeReviewStore');
  const drops = require('../dist/src/stores/batcPowerupDropStore');
  const service = require('../dist/src/services/batcPowerupDrops');
  const limits = require('../dist/src/services/rateLimiter');
  const shop = require('../dist/src/stores/shopPaymentStore');
  const referrals = require('../dist/src/stores/referralStore');
  const { Keypair } = require('@solana/web3.js');
  const fixture = structuredClone(require('./fixtures/unity-input-v1.json'));
  const contentId = randomUUID();
  fixture.buildVersion = contentId;
  const settings = Object.fromEntries(['levelNumber','levelHash','configHash','simulationVersion','buildVersion','tickRate','mode']
    .map(k => [k, fixture[k]]));
  const owners = [];
  const starts = [];
  const query = (sql, args) => pool.query(sql, args);
  await db.assertStartupReady();
  try {
    await query(`INSERT INTO battlecity_ranked_content
      (id,simulation,build,stage,tier,level_hash,config_hash,map_digest,config_digest,enabled)
      VALUES ($1,$2,$1,$3,0,$4,$5,$6,$7,true)`, [contentId, settings.simulationVersion, settings.levelNumber,
      settings.levelHash, settings.configHash, format.payloadHash(fixture.map), format.payloadHash(fixture.config)]);
    await query(`INSERT INTO battlecity_ranked_assets (content_id,map_json,config_json,manifest_sha256,verifier_sha256)
      VALUES ($1,$2,$3,$4,$4)`, [contentId, fixture.map, fixture.config, '0'.repeat(64)]);
    for (let i = 0; i < 4; i++) {
      const player = await players.findOrCreateWalletPlayer(Keypair.generate().publicKey.toBase58());
      owners.push(player);
      const fuelRequestId = randomUUID();
      const start = (p, extra = {}) => sessions.createSession(p.id, { ...settings, fuelRequestId, ...extra }, false, p.walletAddress);
      await assert.rejects(start(player), { status: 409 });
      assert.equal((await economy.consumeFuelForPlayer(player, fuelRequestId, 0)).fuelConsumed, 1);
      if (i) await assert.rejects(start(owners[0]), { status: 409 });
      const batch = await Promise.all([start(player), start(player), start(player)]);
      assert.equal(new Set(batch.map(b => b.id)).size, 1);
      assert.equal(batch[0].rankedStart, true);
      starts.push(batch[0]);
      await assert.rejects(start(player, { levelNumber: 2 }), { status: 409 });
    }

    const season = await require('../dist/src/stores/seasonStore').getCurrentSeason();
    const legacy = await sessions.createSession(owners[0].id, settings);
    assert.equal(legacy.rankedStart, false);
    const unranked = await matches.submitResult(owners[0], season,
      { mode: 'single', score: 1000000, levelNumber: 35, won: true });
    assert.equal(unranked.gamePoints, 0);
    await assert.rejects(reviews.review(unranked.id, 'accepted', 'No session authority', owners[2].id), /Independent/);
    assert.equal((await matches.getPlayerStats(owners[0].id)).highscore, 0);

    const rolls = [];
    for (const [i, owner] of owners.entries()) {
      const requestId = randomUUID();
      await query(`INSERT INTO battlecity_drop_events (id,session_id,event_index,expires_at)
        VALUES ($1,$2,1,now()+interval '10 minutes')`, [requestId, starts[i].id]);
      rolls.push({ id: 'drop-' + randomUUID(), requestId, playerId: owner.id, walletAddress: owner.walletAddress,
        levelNumber: settings.levelNumber, amount: 100, expiresAt: new Date(Date.now()+600000).toISOString(),
        maxRollsPerDay: 5, maxPlayerBatcPerDay: 100, maxGlobalBatcPerDay: 200 });
    }
    assert.equal(await drops.issueRoll({ ...rolls[0], requestId: randomUUID() }), null);
    assert.equal(await drops.issueRoll({ ...rolls[0], requestId: rolls[1].requestId }), null);
    assert.equal(await drops.issueRoll({ ...rolls[0], levelNumber: 2 }), null);
    const rewards = await Promise.all(rolls.map(roll => drops.issueRoll(roll)));
    assert.equal(rewards.reduce((sum, r) => sum + r.amount, 0), 200);
    const winner = rewards.findIndex(r => r.amount > 0);
    const reward = rewards[winner];
    const retry = await drops.issueRoll({ ...rolls[winner], id: 'drop-' + randomUUID() });
    assert.equal(retry.id, reward.id);
    const second = randomUUID();
    await query(`INSERT INTO battlecity_drop_events (id,session_id,event_index,expires_at)
      VALUES ($1,$2,2,now()+interval '10 minutes')`, [second, starts[winner].id]);
    assert.equal((await drops.issueRoll({ ...rolls[winner], requestId: second, id: 'drop-' + randomUUID(),
      maxGlobalBatcPerDay: 500 })).amount, 0);
    await assert.rejects(service.claim(owners[(winner+1)%owners.length], reward.id), /not found/);
    process.env.BATTLECITY_DROP_REWARDS_ENABLED = '1';
    process.env.BATTLECITY_VERIFIED_DROPS_ENABLED = '1';
    assert.equal((await service.claim(owners[winner], reward.id)).status, 'review');
    assert.equal(await drops.collected(reward.id), false);
    await query('UPDATE battlecity_drop_events SET collected_at=now() WHERE drop_id=$1', [reward.id]);
    assert.equal(await drops.collected(reward.id), true);
    process.env.BATTLECITY_DROP_REWARDS_ENABLED = '0';
    const prepared = await Promise.all([1,2].map(i => drops.prepareDelivery(reward.id, {
      signature: 'synthetic-' + i, rawTransaction: 'inert', blockhash: 'inert', lastValidBlockHeight: 1 })));
    assert.equal(new Set(prepared.map(p => p.deliverySignature)).size, 1);
    assert.equal((await service.claim(owners[winner], reward.id)).status, 'review');
    assert.equal((await drops.findById(reward.id)).status, 'delivering');

    const player = owners[0], start = starts[0];
    fixture.seed = start.seed;
    const clock = Date.now() + 60000;
    t.mock.method(Date, 'now', () => clock);
    const altered = structuredClone(fixture);
    altered.map.field.widthTiles += 1;
    await assert.rejects(sessions.submitReplay(player.id, start.id, altered), { status: 409 });
    const alteredConfig = structuredClone(fixture);
    alteredConfig.config.playerTier = alteredConfig.config.playerTier === 0 ? 1 : 0;
    await assert.rejects(sessions.submitReplay(player.id, start.id, alteredConfig), { status: 409 });
    const { item } = await sessions.submitReplay(player.id, start.id, fixture);
    const facts = { levelNumber: fixture.levelNumber, score: fixture.claimedResult.score,
      won: fixture.claimedResult.won, replayId: item.id };
    await assert.rejects(sessions.submitBoundMatch({ ...player, walletAddress: owners[1].walletAddress }, season, facts), { status: 409 });
    const result = await sessions.submitBoundMatch(player, season, facts);
    assert.equal(result.gamePoints, 0);
    assert.equal(await matches.getPlayerRank(player.id, null), null);
    const review = () => reviews.review(result.id, 'accepted', 'Synthetic independent review', owners[2].id);
    await sessions.recordReproduction(item.id, { status: 'matched', payloadHash: item.payloadHash,
      simulationVersion: fixture.simulationVersion, result: fixture.claimedResult });
    await assert.rejects(review(), /Independent/);
    await query(`INSERT INTO battlecity_gameplay_verdicts
      (session_id,payload_hash,verifier_version,reason,score,won)
      VALUES ($1,$2,'test','fixture only',$3,$4)`, [start.id, item.payloadHash, facts.score, facts.won]);
    await assert.rejects(review(), /Independent/);
    await query('UPDATE battlecity_gameplay_verdicts SET events_verified=true WHERE session_id=$1', [start.id]);
    assert.equal(await matches.getPlayerRank(player.id, null), null);
    await Promise.all([review(), review()]);
    assert.equal((await matches.getPlayerRank(player.id, null)).totalPoints, matches.computeGamePoints(facts));
    assert.equal((await matches.getPlayerStats(player.id)).highscore, facts.score);
    assert.equal((await matches.getPlayerResults(player.id)).find(r => r.id === result.id).competitiveStatus, 'ranked');
    assert.ok((await matches.getLeaderboard(null)).some(r => r.playerId === player.id));
    await query('UPDATE battlecity_ranked_content SET enabled=false WHERE id=$1', [contentId]);
    assert.equal((await matches.getPlayerStats(player.id)).highscore, 0);
    assert.equal(await matches.getPlayerRank(player.id, null), null);

    const accepted = await Promise.all(Array.from({ length: 38 }, () => limits.allow('shop-purchase-track', player.id)));
    assert.equal(accepted.filter(Boolean).length, 30);
    assert.equal(await require('../src/services/rateLimiter').allow('shop-purchase-track', player.id), false);
    await require('../src/database').closePool();
    assert.equal(await limits.allow('shop-purchase-track', owners[1].id), true);

    const referrer = await referrals.ensureProfile(owners[1]);
    await referrals.applyCode(player, referrer.code);
    const payment = { playerId: player.id, walletAddress: player.walletAddress, signature: randomUUID(),
      quoteId: randomUUID(), itemId: 'fuel-one', currency: 'sol', amountAtomic: '10000000',
      confirmedAt: new Date(Date.now()+1000).toISOString() };
    let grants = 0;
    const grant = async inserted => {
      if (inserted) {
        grants++;
        await referrals.accruePayment({ ...payment, network: 'mainnet-beta', mint: null, tokenProgram: null, decimals: 9 });
        await economy.creditFuel(player, 1);
      }
    };
    const before = (await economy.readAccount(player.id)).fuelBalance;
    await assert.rejects(shop.consumePayment(payment, async () => { throw new Error('abort grant'); }), /abort grant/);
    const results = await Promise.all(Array.from({ length: 6 }, () => shop.consumePayment(payment, grant)));
    assert.equal(results.filter(r => r.inserted).length, 1);
    assert.equal((await economy.readAccount(player.id)).fuelBalance, before+1);
    assert.equal((await referrals.ensureProfile(owners[1])).rewards[0].amountAtomic, '100000');
    for (const change of [{ signature: randomUUID() }, { quoteId: randomUUID() }, { playerId: owners[1].id }]) {
      await assert.rejects(shop.consumePayment({ ...payment, ...change }, grant), /already been used/);
    }
    assert.equal(grants, 1);
  } finally {
    const ids = owners.map(p => p.id);
    for (const table of ['drop_events','gameplay_verdicts','ranked_starts']) {
      await query('DELETE FROM battlecity_' + table + ' WHERE session_id IN (SELECT id FROM battlecity_unity_replay_sessions WHERE player_id=ANY($1))', [ids]);
    }
    for (const table of ['unity_replay_sessions','match_results','replays','ledger_entries','economy_accounts']) {
      await query('DELETE FROM battlecity_' + table + ' WHERE player_id=ANY($1)', [ids]);
    }
    await query('DELETE FROM battlecity_ranked_content WHERE id=$1', [contentId]);
    await query('DELETE FROM battlecity_referral_rewards WHERE referred_player_id=ANY($1)', [ids]);
    await query('DELETE FROM battlecity_referrals WHERE referred_player_id=ANY($1)', [ids]);
    await query('DELETE FROM battlecity_players WHERE id=ANY($1)', [ids]);
    await require('../src/database').closePool();
    await db.closePool();
  }
});
