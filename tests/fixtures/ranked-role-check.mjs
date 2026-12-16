// Isolated privilege contract. All roles, grants and synthetic identities roll
// back together. This does not look up, provision or change deployment roles.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { Keypair } from '@solana/web3.js';
import { assertLocalRankedDatabase } from '../../scripts/ranked-content.mjs';

assertLocalRankedDatabase();
process.env.BATTLECITY_STORAGE_MODE='postgres';
const require=createRequire(import.meta.url);
const app=require('../../dist/src/app').default;
const db=require('../../dist/src/database');
const sessions=require('../../dist/src/stores/sessionStore');
const players=require('../../dist/src/stores/playerStore');
const matches=require('../../dist/src/stores/matchResultStore');
const seasons=require('../../dist/src/stores/seasonStore');
const q=(sql,args)=>db.getPool().query(sql,args);
const prefix='bc_check_'+randomBytes(6).toString('hex')+'_';
const roles=['web','publisher','worker','admin'];
const protectedWrites=[
  ['publisher','ranked_content','INSERT','id'],
  ['publisher','ranked_assets','INSERT','content_id'],
  ['web','ranked_jobs','INSERT','session_id'],
  ['web','ranked_inventory','INSERT','entry_id'],
  ['worker','ranked_jobs','UPDATE','state'],
  ['worker','gameplay_verdicts','INSERT','session_id'],
  ['worker','campaign_wins','INSERT','session_id'],
  ['worker','drop_events','INSERT','session_id'],
  ['admin','match_prize_reviews','INSERT','result_id'],
  ['admin','match_results','UPDATE','validation_status'],
  ['admin','match_results','UPDATE','game_points'],
];
const done=new Error('rollback test role fixture');
let allowed=0,denied=0;
async function asRole(role,action) {
  assert.ok(roles.includes(role));
  await q('SET LOCAL ROLE '+prefix+role);
  assert.equal((await q('SELECT current_user AS name')).rows[0].name,prefix+role);
  await action();
  await q('RESET ROLE');
}
async function expectGrant(sql,ok) {
  await q('SAVEPOINT privilege_op');
  try {
    await q(sql);
    assert.ok(ok,'unexpected write permission: '+sql);
    allowed++;
  } catch(err) {
    if(ok || err.code!=='42501')throw err;
    denied++;
  } finally {await q('ROLLBACK TO privilege_op');await q('RELEASE privilege_op');}
}
async function exercise() {
  assert.equal((await q('SELECT 1 FROM battlecity_players LIMIT 1')).rowCount,0,'Use an empty database');
  const player=await sessions.createWalletSession(Keypair.generate().publicKey.toBase58());
  const admin=await sessions.createWalletSession('9YpW9nYJaUVhRwqWaJBBh9wkjCYh5RLr6krYvfr7GGKo');
  const owner=await players.readPlayer(player.playerId);
  const match=await matches.submitResult(owner,await seasons.getCurrentSeason(),{mode:'single',score:100,levelNumber:1,won:true});
  for(const role of roles){
    const name=prefix+role;
    await q('CREATE ROLE '+name+' NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS');
    await q('GRANT USAGE ON SCHEMA public TO '+name);
    await q('GRANT SELECT ON battlecity_schema_migrations TO '+name);
  }
  await q('GRANT SELECT,INSERT ON battlecity_ranked_content,battlecity_ranked_assets TO '+prefix+'publisher');
  await q('GRANT SELECT ON battlecity_ranked_jobs,battlecity_ranked_content,battlecity_ranked_inventory,battlecity_ranked_matches TO '+prefix+'web');
  await q('GRANT INSERT(session_id) ON battlecity_ranked_jobs TO '+prefix+'web');
  await q('GRANT INSERT ON battlecity_ranked_inventory TO '+prefix+'web');
  await q('GRANT SELECT,UPDATE ON battlecity_ranked_jobs TO '+prefix+'worker');
  await q('GRANT SELECT,INSERT ON battlecity_gameplay_verdicts,battlecity_campaign_wins,battlecity_drop_events TO '+prefix+'worker');
  await q('GRANT SELECT ON battlecity_verified_runs,battlecity_match_results,battlecity_match_prize_reviews,battlecity_sessions,battlecity_players TO '+prefix+'admin');
  await q('GRANT UPDATE(last_seen_at) ON battlecity_sessions TO '+prefix+'admin');
  await q('GRANT INSERT ON battlecity_match_prize_reviews TO '+prefix+'admin');
  await q('GRANT UPDATE(validation_status,game_points) ON battlecity_match_results TO '+prefix+'admin');

  // Zero affected rows. PostgreSQL still enforces the real table/column grants.
  for(const role of roles)await asRole(role,async()=>{
    for(const [writer,resource,action,column] of protectedWrites) {
      const table='battlecity_'+resource;
      const sql=action==='INSERT'?'INSERT INTO '+table+' ('+column+') SELECT NULL WHERE false':
        'UPDATE '+table+' SET '+column+'=DEFAULT WHERE false';
      await expectGrant(sql,role===writer);
    }
    await expectGrant('UPDATE battlecity_match_prize_reviews SET reason=DEFAULT WHERE false',false);
    await expectGrant('DELETE FROM battlecity_match_prize_reviews WHERE false',false);
    await expectGrant('UPDATE battlecity_gameplay_verdicts SET score=DEFAULT WHERE false',false);
    await expectGrant('UPDATE battlecity_ranked_assets SET verifier_sha256=DEFAULT WHERE false',false);
    await expectGrant('UPDATE battlecity_match_results SET score=DEFAULT WHERE false',false);
    await expectGrant('INSERT INTO battlecity_ranked_jobs (state) SELECT NULL WHERE false',false);
  });
  console.log('Role checks passed: '+allowed+' allowed, '+denied+' denied');

  const review=(session,decision)=>app.fetch(new Request('http://127.0.0.1/api/admin/match-reviews',{
    method:'POST',headers:{'content-type':'application/json',...(session?{cookie:'battlecity_session='+session.id}:{})},
    body:JSON.stringify({resultId:match.id,decision,reason:'Local decision check'})
  }));
  await asRole('admin',async()=>{
    assert.equal((await review(null,'accepted')).status,401);
    assert.equal((await review(player,'accepted')).status,403);
    assert.equal((await review(player,'rejected')).status,403);
    const approval=await review(admin,'accepted');
    assert.equal(approval.status,400);
    assert.match((await approval.json()).error,/Independent gameplay verification required/);
    assert.equal((await q('SELECT 1 FROM battlecity_match_prize_reviews')).rowCount,0);
    assert.equal((await review(admin,'rejected')).status,200);
    assert.equal((await review(admin,'rejected')).status,200);
    assert.equal((await review(admin,'accepted')).status,400);
    const history=await q('SELECT reviewer_id, decision, reason, reviewed_at IS NOT NULL AS dated FROM battlecity_match_prize_reviews WHERE result_id=$1',[match.id]);
    assert.deepEqual(history.rows,[{reviewer_id:admin.playerId,decision:'rejected',reason:'Local decision check',dated:true}]);
  });
  console.log('Admin-only decision check passed. Unverified approval denied, rejection final and recorded once.');
  throw done;
}
try {
  await db.assertMigrationsApplied();
  try { await db.withTransaction(exercise);assert.fail('Expected rollback'); }
  catch(err){if(err!==done)throw err;}
  assert.equal((await q('SELECT 1 FROM pg_roles WHERE rolname=ANY($1)',[roles.map(r=>prefix+r)])).rowCount,0);
  assert.equal((await q('SELECT 1 FROM battlecity_players LIMIT 1')).rowCount,0);
  console.log('Rolled back fixture roles and synthetic players.');
} finally {await db.closePool();}
