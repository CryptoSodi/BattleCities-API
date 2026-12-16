// Standalone local integration runner. Requires a fresh test database and
// a closed Unity project. Only this process replaces monetary delivery.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash,randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Keypair } from '@solana/web3.js';
import { createRequire } from 'node:module';
import { publish,assertLocalRankedDatabase } from '../../scripts/ranked-content.mjs';
import { runOne } from '../../scripts/ranked-worker.mjs';
import sourceDb from '../../src/database.js';

assertLocalRankedDatabase();
const require = createRequire(import.meta.url);
const { BC_TEST_DLL:dll, BC_TEST_MANIFEST:file, BC_EDITOR_BIN:editor, BC_EDITOR_PROJECT:project, BC_EDITOR_LOG:log } = process.env;
assert.ok(dll && file && editor && project && log);
const sha = async f => createHash('sha256').update(await readFile(f)).digest('hex');
Object.assign(process.env, { BATTLECITY_STORAGE_MODE:'postgres', BATTLECITY_UNITY_REPLAY_VERIFIER:dll,
  BATTLECITY_RANKED_VERIFIER_SHA256:await sha(dll), BATTLECITY_RANKED_STARTS_ENABLED:'1',
  BATTLECITY_DROP_REWARDS_ENABLED:'1', BATTLECITY_VERIFIED_DROPS_ENABLED:'1' });
const db = require('../../dist/src/database');
const sessions = require('../../dist/src/stores/sessionStore');
const players = require('../../dist/src/stores/playerStore');
const economy = require('../../dist/src/stores/economyStore');
const drops = require('../../dist/src/stores/batcPowerupDropStore');
const rewards = require('../../dist/src/services/batcPowerupDrops');
const query = (sql, args) => db.getPool().query(sql,args);
await db.assertMigrationsApplied();
assert.equal((await query('SELECT 1 FROM battlecity_players LIMIT 1')).rowCount,0,'Use a fresh disposable database');
await publish(file,await sha(file),process.env.BATTLECITY_RANKED_VERIFIER_SHA256);
const wallet = Keypair.generate().publicKey.toBase58();
const owner = await players.findOrCreateWalletPlayer(wallet);
// The public admin fixture from competition-routes.test.mjs. No private key.
const adminSession = await sessions.createWalletSession('9YpW9nYJaUVhRwqWaJBBh9wkjCYh5RLr6krYvfr7GGKo');
const session = await sessions.createWalletSession(wallet);
await economy.ensureAccountForPlayer(owner);
await query('UPDATE battlecity_economy_accounts SET inventory_json=$1,loadout_json=$2 WHERE player_id=$3',
  [{ wipeout:200,upgrade:2,'extra-life':2,'rapid-shooter-long':2 },
    { 'active-one':'wipeout','active-two':'upgrade','active-three':'extra-life','active-four':'rapid-shooter-long' },owner.id]);

// Force a winning draw for actual collected tickets. No RPC, keys or signing.
rewards.roll = async (player,requestId,levelNumber) => {
  assert.equal(player.id,owner.id);
  const reward=await drops.issueRoll({id:'drop-'+randomUUID(),requestId,playerId:player.id,walletAddress:wallet,
    levelNumber,amount:100,maxRollsPerDay:100,maxPlayerBatcPerDay:10000,maxGlobalBatcPerDay:10000,
    expiresAt:new Date(Date.now()+600000).toISOString()});
  assert.ok(reward);
  return {reward,dropType:'batc100'};
};
rewards.claim = async (player,id) => {
  assert.equal(player.id,owner.id);
  assert.ok(await drops.collected(id));
  const row=await drops.prepareDelivery(id,{signature:'inert-'+randomUUID(),rawTransaction:'inert',blockhash:'inert',lastValidBlockHeight:1});
  return drops.markDelivered(id,row.deliverySignature);
};
const app=require('../../dist/src/app').default;
const cookie='battlecity_session='+session.id;
let base;
const interrupted=new Map();
let recovered=0;
const server=createServer(async(req,res)=>{
  try {
    if(req.headers.cookie!==cookie){res.writeHead(401);res.end();return;}
    const chunks=[];
    for await(const part of req)chunks.push(part);
    const body=chunks.length?Buffer.concat(chunks):undefined;
    const url=new URL(req.url,base);
    assert.equal(url.origin,base);
    const response=await app.fetch(new Request(url,{method:req.method,headers:req.headers,body}));
    const bytes=Buffer.from(await response.arrayBuffer());
    if(response.ok && url.pathname==='/api/economy/powerups/consume') {
      const result=JSON.parse(bytes);
      const stage=result.rankedUse.sessionId;
      if(!interrupted.has(stage)) {
        interrupted.set(stage,result.requestId);
        res.writeHead(503,{'content-type':'application/json'});
        res.end('{"ok":false}');
        return;
      }
      if(result.requestId===interrupted.get(stage) && result.idempotent)recovered++;
    }
    if(response.status>=400)console.log('HTTP',response.status,url.pathname,JSON.parse(bytes).statusText||JSON.parse(bytes).error);
    res.writeHead(response.status,{'content-type':'application/json'});
    res.end(bytes);
  } catch {res.writeHead(500);res.end();console.error('Local API error');}
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
base='http://127.0.0.1:'+server.address().port;
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(PG|BC_|BATTLECITY_|DATABASE_URL|NODE_OPTIONS|SOLANA_|POSTGRES)/i.test(k)));
env.BC_EDITOR_API=base;
env.BC_EDITOR_COOKIE=cookie;
env.UPM_OFFLINE='true';
const child=spawn(editor,['-batchmode','-nographics','-projectPath',project,'-logFile',log,
  '-executeMethod','BattleCities.Tests.RankedLocalChecks.Run'],{env,windowsHide:true,stdio:'ignore'});
let checking=false,workerError;
async function step(){
  if(checking||workerError)return;
  checking=true;
  try{
    const state=await runOne();
    if(state!=='idle')console.log('Worker',state);
    if(state==='verified'){
      const {rows}=await query("SELECT id FROM battlecity_verified_runs WHERE player_id=$1 AND review_ready AND NOT accepted",[owner.id]);
      for(const row of rows) {
        const approve = sessionId => app.fetch(new Request(base+'/api/admin/match-reviews', {
          method:'POST', headers:{cookie:'battlecity_session='+sessionId,'content-type':'application/json'},
          body:JSON.stringify({resultId:row.id,decision:'accepted',reason:'Local synthetic approval'})
        }));
        assert.equal((await approve(session.id)).status,403);
        assert.equal((await approve(adminSession.id)).status,200);
        const audit = await query('SELECT reviewer_id,decision FROM battlecity_match_prize_reviews WHERE result_id=$1',[row.id]);
        assert.deepEqual(audit.rows,[{reviewer_id:adminSession.playerId,decision:'accepted'}]);
        console.log('Admin approval recorded, player denied');
      }
    }
  }catch(error){workerError=error;console.log('Local worker failed',error.code||'unknown');}
  finally{checking=false;}
}
const timer=setInterval(step,400);
try {
  const [code]=await once(child,'exit');
  console.log('Unity Editor exit',code);
  if(workerError)throw workerError;
  const {rows}=await query(`SELECT v.level_number AS stage,v.won,v.accepted,v.score,
    (SELECT count(*)::int FROM battlecity_ranked_inventory i WHERE i.session_id=v.session_id) AS uses,
    (SELECT count(*)::int FROM battlecity_drop_events e WHERE e.session_id=v.session_id) AS tickets
    FROM battlecity_verified_runs v ORDER BY v.level_number`);
  console.log('Campaign',JSON.stringify(rows));
  assert.equal(code,0);
  assert.ok((await readFile(log,'utf8')).includes('RANKED-LOCAL PASS'));
  assert.deepEqual(rows.map(x=>[x.stage,x.won,x.accepted]),[[1,true,true],[2,true,true]]);
  const {rows:[totals]}=await query(`SELECT
    (SELECT count(*)::int FROM battlecity_ledger_entries WHERE source_type='fuel-consumption') AS fuel,
    (SELECT count(*)::int FROM battlecity_ledger_entries WHERE source_type='powerup-consumption') AS debits,
    (SELECT count(*)::int FROM battlecity_ranked_matches) AS ranked,
    (SELECT count(*)::int FROM battlecity_batc_powerup_drops WHERE status='delivered') AS simulated`);
  console.log('Totals',JSON.stringify(totals));
  assert.equal(interrupted.size,2);
  assert.equal(recovered,2);
  console.log('Recovered two interrupted inventory debits without double spending');
  assert.equal(totals.fuel,1);assert.equal(totals.ranked,2);
  assert.equal(totals.debits,rows.reduce((sum,r)=>sum+r.uses,0));
  assert.equal(totals.simulated,rows.reduce((sum,r)=>sum+r.tickets,0));
  const {rows:[link]}=await query(`SELECT b.session_id,b.previous_session_id,s.settings_json
    FROM battlecity_ranked_starts b JOIN battlecity_unity_replay_sessions s ON s.id=b.session_id
    WHERE b.previous_session_id IS NOT NULL`);
  const {magicBlock,rankedStart,...settings}=link.settings_json;
  const resume=async extra=>app.fetch(new Request(base+'/api/replay-sessions',{method:'POST',
    headers:{cookie,'content-type':'application/json'},body:JSON.stringify({...settings,...extra})}));
  const duplicate=await resume({});
  assert.equal(duplicate.status,201);
  assert.equal((await duplicate.json()).session.id,link.session_id);
  assert.equal((await resume({levelNumber:3})).status,409);
  assert.equal((await resume({configHash:'0'.repeat(64)})).status,409);
  // Removing the root from eligibility must also remove its descendants.
  await query('UPDATE battlecity_ranked_content SET enabled=false WHERE stage=1');
  assert.equal((await query('SELECT 1 FROM battlecity_ranked_matches')).rowCount,0);
  assert.equal((await resume({})).status,409);
  console.log('Verified continuation retry, invalid carry, stage skip and ancestor revocation');
} finally {
  clearInterval(timer);server.close();await db.closePool();await sourceDb.closePool();
}
