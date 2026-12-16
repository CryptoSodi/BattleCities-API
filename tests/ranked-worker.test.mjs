import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Connection, Keypair } from '@solana/web3.js';
import rewards from '../src/services/batcPowerupDrops.js';
import { assertTestDatabaseTarget } from '../scripts/bootstrap-test-database.mjs';
import { publish } from '../scripts/ranked-content.mjs';
import { runOne } from '../scripts/ranked-worker.mjs';
import db from '../src/database.js';
import sessions from '../src/stores/unityReplayStore.js';
import players from '../src/stores/playerStore.js';
import economy from '../src/stores/economyStore.js';
import seasons from '../src/stores/seasonStore.js';
import reviews from '../src/stores/matchPrizeReviewStore.js';
import starts from '../src/stores/rankedStartStore.js';
import status from '../src/stores/rankedStatusStore.js';
import drops from '../src/stores/batcPowerupDropStore.js';
import runner from '../src/services/unityReplayVerifier.js';
import bundles from '../src/config/rankedBundles.js';

const { BC_TEST_DLL: dll, BC_TEST_MANIFEST: manifest, BATTLECITY_TEST_DATABASE_URL: target } = process.env;
const sha = async file => createHash('sha256').update(await readFile(file)).digest('hex');

test('ranked commands refuse non-test database names', async () => {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgresql://127.0.0.1/example';
  await assert.rejects(runOne(), /local test database/);
  await assert.rejects(publish('unused'), /local test database/);
  process.env.DATABASE_URL = 'postgresql://localhost/example_test?application_name=example';
  await assert.rejects(runOne(), /without connection options/);
});

test('approved content, real simulation, review and idempotent collected tickets', {
  skip: !dll || !manifest || !target, timeout: 120000,
}, async t => {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = assertTestDatabaseTarget({ NODE_ENV: 'test', DATABASE_URL: target });
  process.env.BATTLECITY_STORAGE_MODE = 'postgres';
  process.env.BATTLECITY_UNITY_REPLAY_VERIFIER = dll;
  const pin = process.env.BATTLECITY_RANKED_VERIFIER_SHA256 = await sha(dll);
  const approved = await sha(manifest);
  const dir = await mkdtemp(join(tmpdir(), 'ranked-test-'));
  const query = (sql, args) => db.getPool().query(sql, args);
  const owners = [];
  let installed = false;
  try {
    await db.assertMigrationsApplied();
    assert.equal((await query('SELECT 1 FROM battlecity_ranked_assets LIMIT 1')).rowCount, 0, 'Use an empty disposable database');
    await assert.rejects(publish(manifest, '0'.repeat(64), pin), /digest mismatch/);
    await assert.rejects(publish(manifest, approved, '0'.repeat(64)), /pin mismatch/);
    assert.equal((await query('SELECT 1 FROM battlecity_ranked_assets')).rowCount, 0);
    assert.equal(await publish(manifest, approved, pin), 140);
    installed = true;
    assert.equal(await publish(manifest, approved, pin), 140);
    const fixture = join(dir, 'fixture.json');
    execFileSync('dotnet', [dll, '--ranked-fixture', manifest, '1', fixture]);
    const replay = JSON.parse(await readFile(fixture));
    const content = JSON.parse(await readFile(manifest)).entries[0];
    const packet = { replay, seed: replay.seed, content };
    const privateDll = join(dir, 'ReplayVerifier.dll');
    await copyFile(dll, privateDll);
    await writeFile(join(dir,'ReplayVerifier.deps.json'),'{}');
    await assert.rejects(bundles.verifyFiles(privateDll, content.buildVersion, pin),/pin mismatch for ReplayVerifier.deps.json/);
    assert.throws(()=>bundles.requireApproval(content.buildVersion,'0'.repeat(64),pin),/Unapproved/);
    assert.throws(()=>bundles.requireApproval('unapproved',approved,pin),/Unapproved/);
    await assert.rejects(runner.runRanked(packet, '0'.repeat(64)), /pin mismatch/);
    const report = await runner.runRanked(packet, pin);
    assert.equal(report.reproduced, true);
    assert.deepEqual(report.collections, [{ index: 0, tick: 1017 }]);
    for (const change of [
      p => p.inventory = [{ tick: 1, type: 'upgrade' }],
      p => p.replay.events.unshift({tick:1,kind:'powerup',slot:0,value:'shield',connected:false}),
      p => p.seed++, p => p.replay.inputs[0].secondaries[0] = 4, p => p.replay.inputs[0].enemyFire = false,
      p => p.replay.events.pop(), p => p.replay.events[0].value = 'shield',
      p => p.replay.events[0].tick++, p => p.replay.claimedResult.score++,
      p => p.replay.checkpoints[1].stateHash = '0'.repeat(64), p => p.content.config.normalReload = 0.2,
    ]) {
      const altered = structuredClone(packet);
      change(altered);
      assert.equal((await runner.runRanked(altered, pin)).reproduced, false);
    }

    for (let i = 0; i < 2; i++) owners.push(await players.findOrCreateWalletPlayer(Keypair.generate().publicKey.toBase58()));
    const [owner, reviewer] = owners;
    const request = { rankedStage: 1, rankedBuild: content.buildVersion, tankTier: 0 };
    process.env.BATTLECITY_RANKED_STARTS_ENABLED = '1';
    assert.equal(await starts.offer(owner, request), true);
    assert.equal(await starts.offer(owner, { ...request, rankedBuild: 'unknown' }), false);
    process.env.BATTLECITY_DROP_REWARDS_ENABLED = '1';
    process.env.BATTLECITY_VERIFIED_DROPS_ENABLED = '1';
    const season = await seasons.getCurrentSeason();
    const { map, config, ...settings } = content;
    async function submit(recording) {
      const fuelRequestId = randomUUID();
      assert.equal((await economy.consumeFuelForPlayer(owner, fuelRequestId, 0)).ok, true);
      const start = await sessions.createSession(owner.id, { ...settings, tickRate: 60, mode: 'single', fuelRequestId }, false, owner.walletAddress);
      // Install the fixture's seed and timestamps in synthetic rows only.
      await query('UPDATE battlecity_unity_replay_sessions SET seed=$2 WHERE id=$1', [start.id, recording.seed]);
      await assert.rejects(sessions.submitReplay(owner.id, start.id, recording), /duration exceeds/);
      await query("UPDATE battlecity_ledger_entries SET created_at=created_at-interval '2 minutes' WHERE player_id=$1 AND source_id=$2", [owner.id, fuelRequestId]);
      await query("UPDATE battlecity_unity_replay_sessions SET issued_at=issued_at-interval '1 minute' WHERE id=$1", [start.id]);
      const { item } = await sessions.submitReplay(owner.id, start.id, recording);
      const facts = { levelNumber: 1, score: recording.claimedResult.score, won: recording.claimedResult.won, replayId: item.id };
      const match = await sessions.submitBoundMatch(owner, season, facts);
      assert.equal((await sessions.submitBoundMatch(owner, season, facts)).id, match.id);
      return { start, match, item };
    }
    const { start, match, item } = await submit(replay);
    const read = () => status.readStatus(owner, item.id);
    const approve = () => reviews.review(match.id, 'accepted', 'Isolated test review', reviewer.id);
    await assert.rejects(approve(), /Independent/);
    assert.deepEqual((await Promise.all([runOne(), runOne()])).sort(), ['idle', 'verified']);
    assert.equal((await read()).competitiveStatus, 'awaiting_review');
    assert.deepEqual((await read()).earnedDrops, []);
    const ticket = (await query('SELECT * FROM battlecity_drop_events WHERE session_id=$1', [start.id])).rows[0];
    assert.equal(ticket.verified_tick, 1017);
    const roll = { id: 'drop-' + randomUUID(), requestId: ticket.id, levelNumber: 1, playerId: owner.id,
      walletAddress: owner.walletAddress, amount: 100, expiresAt: new Date(Date.now()+600000).toISOString(),
      maxRollsPerDay: 5, maxPlayerBatcPerDay: 100, maxGlobalBatcPerDay: 10000 };
    assert.equal(await drops.issueRoll(roll), null);
    await approve();
    assert.equal(await status.readStatus(reviewer, item.id), null);
    assert.equal(await status.readStatus({ ...owner, walletAddress: reviewer.walletAddress }, item.id), null);
    assert.equal((await read()).earnedDrops[0].requestId, ticket.id);
    const pair = await Promise.all([drops.issueRoll(roll), drops.issueRoll({ ...roll, id: 'drop-' + randomUUID() })]);
    assert.equal(pair[0].id, pair[1].id);
    assert.equal(await drops.collected(pair[0].id), true);
    assert.equal((await read()).earnedDrops[0].claimId, pair[0].id);
    process.env.BATTLECITY_VERIFIED_DROPS_ENABLED = '0';
    assert.equal((await read()).dropsPaused, true);
    assert.deepEqual((await read()).earnedDrops, []);
    process.env.BATTLECITY_VERIFIED_DROPS_ENABLED = '1';
    const prepared = await drops.prepareDelivery(pair[0].id, { signature: 'test-only', rawTransaction: 'inert',
      blockhash: 'inert', lastValidBlockHeight: 1 });
    assert.equal(prepared.status, 'delivering');
    // The provider may have processed a persisted transaction even when its
    // confirmation was lost. Reconcile it by signature without signing another.
    Object.assign(process.env,{
      BATTLECITY_DROP_REWARD_SOURCE_ADDRESS:Keypair.generate().publicKey.toBase58(),
      BATTLECITY_DROP_REWARD_AUTHORITY_ADDRESS:Keypair.generate().publicKey.toBase58(),
      BATTLECITY_DROP_REWARD_AUTHORITY_KEYPAIR_PATH:join(dir,'no-signing-key'),
      BATTLECITY_DROP_REWARD_SOLANA_RPC_URL:'http://127.0.0.1:1'
    });
    let final=false;
    const history=t.mock.method(Connection.prototype,'getSignatureStatuses',async (ids,options)=>{
      assert.deepEqual(ids,['test-only']);
      assert.equal(options.searchTransactionHistory,true);
      return {value:[{err:null,confirmationStatus:final?'finalized':'processed'}]};
    });
    const broadcast=t.mock.method(Connection.prototype,'sendRawTransaction',async()=>assert.fail('Unexpected broadcast'));
    assert.equal((await rewards.claim(owner,prepared.id)).status,'review');
    assert.equal((await drops.findById(prepared.id)).deliverySignature,'test-only');
    assert.equal((await read()).deliveredBatc,0);
    final=true;
    const settle=()=>rewards.claim(owner,prepared.id);
    const claims=await Promise.all([settle(),settle()]);
    assert.ok(claims.every(r=>r.status==='delivered' && r.deliverySignature==='test-only'));
    const reads=history.mock.callCount();
    assert.ok(reads>=2);
    assert.equal((await settle()).status,'delivered');
    assert.equal(history.mock.callCount(),reads);
    assert.equal(broadcast.mock.callCount(),0);
    assert.equal((await query("SELECT 1 FROM battlecity_batc_powerup_drops WHERE player_id=$1 AND status='delivered'",[owner.id])).rowCount,1);
    assert.equal((await read()).deliveredBatc, 100);
    assert.deepEqual((await read()).earnedDrops, []);
    const next = JSON.parse(await readFile(manifest)).entries[4];
    const advance = (previousSessionId, extra = {}) => sessions.createSession(owner.id, {
      ...settings, levelNumber: 2, levelHash: next.levelHash, tickRate: 60, mode: 'single', previousSessionId, ...extra
    }, false, owner.walletAddress);
    await assert.rejects(advance(start.id), {status:409}); // A verified loss does not unlock the next stage.
    await assert.rejects(advance(start.id,{fuelRequestId:randomUUID()}), {status:400});
    const fresh = async (extra = {}) => {
      const fuelRequestId=randomUUID();
      assert.equal((await economy.consumeFuelForPlayer(reviewer, fuelRequestId, 0)).ok, true);
      return sessions.createSession(reviewer.id,{ ...settings, mode:'single', tickRate:60, fuelRequestId,...extra },false,reviewer.walletAddress);
    };
    const active=await fresh();
    assert.equal(await starts.offer(owner,{...request,rankedStage:2}),false);
    const use={sessionId:active.id,slot:0,tick:1};
    await query('UPDATE battlecity_economy_accounts SET inventory_json=$1,loadout_json=$2 WHERE player_id=$3',
      [{upgrade:3},{'active-one':'upgrade'},reviewer.id]);
    const spend=(id,request=use,actor=reviewer)=>economy.consumePowerupForPlayer(actor,'upgrade','upgrade',id,null,request);
    const beforeOther = await economy.readAccount(owner.id);
    assert.equal((await spend(randomUUID(),use,owner)).ok,false);
    assert.deepEqual((await economy.readAccount(owner.id)).inventory,beforeOther.inventory);
    assert.equal((await economy.readAccount(reviewer.id)).inventory.upgrade,3);
    assert.equal((await query('SELECT 1 FROM battlecity_ranked_inventory WHERE session_id=$1',[active.id])).rowCount,0);
    assert.equal((await spend(randomUUID(),{...use,slot:1})).ok,false);
    assert.equal((await spend(randomUUID(),{...use,tick:108000})).ok,false);
    assert.equal((await spend(randomUUID(),{...use,sessionId:start.id},owner)).ok,false);
    const receipt=randomUUID();
    const pairUses=await Promise.all([spend(receipt),spend(receipt)]);
    assert.ok(pairUses.every(x=>x.ok));
    assert.equal(pairUses.filter(x=>x.idempotent).length,1);
    assert.equal((await spend(randomUUID())).ok,false);
    assert.equal((await spend(receipt,{...use,tick:2})).ok,false);
    assert.equal((await economy.readAccount(reviewer.id)).inventory.upgrade,2);
    assert.equal((await economy.refundMultiplayerPowerup(reviewer,'upgrade',receipt,'another-match')).ok,false);
    assert.equal((await query('SELECT 1 FROM battlecity_ranked_inventory WHERE session_id=$1',[active.id])).rowCount,1);

    const forged = structuredClone(replay);
    forged.claimedResult.score++;
    const bad = await submit(forged);
    // A lost lease is recoverable, and transient verifier failures do not earn a verdict.
    await query("UPDATE battlecity_ranked_jobs SET state='running',lease=$2,available_at=now()-interval '1 second' WHERE session_id=$1", [bad.start.id, randomUUID()]);
    process.env.BATTLECITY_RANKED_VERIFIER_SHA256 = '0'.repeat(64);
    assert.equal(await runOne(), 'waiting');
    assert.equal(await runOne(), 'idle');
    process.env.BATTLECITY_RANKED_VERIFIER_SHA256 = pin;
    await query('UPDATE battlecity_ranked_jobs SET available_at=now() WHERE session_id=$1', [bad.start.id]);
    assert.equal(await runOne(), 'review');
    assert.equal((await status.readStatus(owner, bad.item.id)).competitiveStatus, 'held');
    assert.equal((await query('SELECT 1 FROM battlecity_gameplay_verdicts WHERE session_id=$1', [bad.start.id])).rowCount, 0);
    assert.equal((await query('SELECT 1 FROM battlecity_drop_events WHERE session_id=$1', [bad.start.id])).rowCount, 0);
    await assert.rejects(reviews.review(bad.match.id, 'accepted', 'Test invalid evidence', reviewer.id), /Independent/);
  } finally {
    try {
      const ids = owners.map(x => x.id);
      for (const table of ['drop_events','ranked_inventory','gameplay_verdicts','ranked_starts'])
        await query('DELETE FROM battlecity_' + table + ' WHERE session_id IN (SELECT id FROM battlecity_unity_replay_sessions WHERE player_id=ANY($1))', [ids]);
      for (const table of ['batc_powerup_drops','unity_replay_sessions','match_results','replays','ledger_entries','economy_accounts'])
        await query('DELETE FROM battlecity_' + table + ' WHERE player_id=ANY($1)', [ids]);
      await query('DELETE FROM battlecity_players WHERE id=ANY($1)', [ids]);
      if (installed) await query('DELETE FROM battlecity_ranked_content WHERE id IN (SELECT content_id FROM battlecity_ranked_assets WHERE manifest_sha256=$1)', [approved]);
    } finally {
      await db.closePool();
      await rm(dir, { recursive: true, force: true });
    }
  }
});
