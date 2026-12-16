// Explicitly invoked with node --test on a disposable local PostgreSQL database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID,randomBytes } from 'node:crypto';
import { Connection, Keypair } from '@solana/web3.js';
import { assertLocalRankedDatabase } from '../../scripts/ranked-content.mjs';
import db from '../../src/database.js';
import players from '../../src/stores/playerStore.js';
import economy from '../../src/stores/economyStore.js';
import ledgerStore from '../../src/stores/ledgerStore.js';
import rpc from '../../src/services/solanaRpc.js';
import shop from '../../src/services/shopPaymentService.js';

const wallet = () => Keypair.generate().publicKey.toBase58();
const query = (sql,args) => db.getPool().query(sql,args);
const many = fn => Promise.all(Array.from({length:6},fn));
test('two wallet accounts reconcile shop, inventory and fuel receipts independently', async t => {
  process.env.DATABASE_URL = process.env.BATTLECITY_TEST_DATABASE_URL;
  assertLocalRankedDatabase();
  process.env.BATTLECITY_STORAGE_MODE = 'postgres';
  process.env.BATTLECITY_SHOP_QUOTE_SECRET = randomBytes(32).toString('hex');
  const ids = [];
  try {
    await db.assertMigrationsApplied();
    const make = async () => {
      const player = await players.findOrCreateWalletPlayer(wallet());
      ids.push(player.id);
      await economy.ensureAccountForPlayer(player);
      return player;
    };
    const buyer = await make(), other = await make();
    const balance = async player => {
      const {fuelBalance, inventory} = await economy.readAccount(player.id);
      return [fuelBalance,inventory.shield || 0];
    };
    assert.deepEqual(await balance(buyer),[5,0]);
    assert.deepEqual(await balance(other),[5,0]);

    // Use normal server-issued quotes. Only the chain's responses are simulated.
    t.mock.method(Connection.prototype,'getLatestBlockhash',async () => ({blockhash:wallet(),lastValidBlockHeight:75}));
    t.mock.method(Connection.prototype,'simulateTransaction',async () => ({value:{err:null}}));
    const receipts = new Map();
    t.mock.method(rpc,'getTransaction',async signature => receipts.get(signature) ?? null);
    async function purchase(itemId, signature) {
      const {quoteToken} = await shop.createQuote(buyer,{walletAddress:buyer.walletAddress,itemId,currency:'sol'});
      const quote = JSON.parse(Buffer.from(quoteToken.split('.')[0],'base64url').toString());
      const input = {quoteToken,signature};
      const before = await balance(buyer);
      await assert.rejects(shop.verifyPurchase(buyer,input),/not confirmed/);
      assert.deepEqual(await balance(buyer),before);
      receipts.set(signature,{blockTime:Math.floor(Date.now()/1000),meta:{err:null},transaction:{message:{
        accountKeys:[{pubkey:buyer.walletAddress,signer:true}],instructions:[
          {program:'system',parsed:{type:'transfer',info:{source:buyer.walletAddress,destination:quote.treasury,lamports:Number(quote.amountAtomic)}}},
          {program:'spl-memo',parsed:'BATC-SHOP-V1:'+quote.id}
        ]}}});
      // A failed receipt write must roll back the debit, grant and payment row.
      const interrupted=t.mock.method(ledgerStore,'appendEntries',async()=>{throw new Error('Fixture ledger interruption');});
      try {await assert.rejects(shop.verifyPurchase(buyer,input),/Fixture ledger interruption/);}
      finally {interrupted.mock.restore();}
      assert.deepEqual(await balance(buyer),before);
      assert.equal((await query('SELECT 1 FROM battlecity_shop_payments WHERE quote_id=$1',[quote.id])).rowCount,0);
      const results = await many(() => shop.verifyPurchase(buyer,input));
      assert.ok(results.every(x=>x.ok));
      assert.equal((await shop.recoverPurchase(buyer,input)).ok,true);
      await assert.rejects(shop.verifyPurchase(other,input));
      assert.equal((await query('SELECT 1 FROM battlecity_shop_payments WHERE quote_id=$1 AND player_id=$2',[quote.id,buyer.id])).rowCount,1);
      const ledger = await query("SELECT currency, amount::float8 AS amount FROM battlecity_ledger_entries WHERE source_type='shop-item' AND source_id=$1 AND player_id=$2 ORDER BY amount",[itemId+':'+signature,buyer.id]);
      assert.deepEqual(ledger.rows,[{currency:'sol',amount:-Number(quote.amountAtomic)/1e9},
        {currency:itemId==='shield'?'item:shield':'fuel',amount:1}]);
    }
    await purchase('shield','4'.repeat(88));
    assert.deepEqual(await balance(buyer),[5,1]);
    const spend = (player,id) => economy.consumePowerupForPlayer(player,'shield','shield',id);
    assert.equal((await spend(other,randomUUID())).ok,false);
    assert.deepEqual(await balance(buyer),[5,1]);
    const spends = await many(() => spend(buyer,randomUUID()));
    assert.equal(spends.filter(x=>x.ok).length,1);
    assert.deepEqual(await balance(buyer),[5,0]);

    await purchase('fuel-one','5'.repeat(88));
    assert.deepEqual(await balance(buyer),[6,0]);
    const id=randomUUID();
    const repeats=await many(() => economy.consumeFuelForPlayer(buyer,id,3));
    assert.ok(repeats.every(x=>x.ok));
    assert.equal(repeats.filter(x=>!x.idempotent).length,1);
    assert.deepEqual(await balance(buyer),[2,0]);
    const starts=await many(()=>economy.consumeFuelForPlayer(buyer,randomUUID(),1));
    assert.equal(starts.filter(x=>x.ok).length,1);
    assert.deepEqual(await balance(buyer),[0,0]);
    assert.deepEqual(await balance(other),[5,0]);
    assert.equal((await query('SELECT 1 FROM battlecity_ledger_entries WHERE player_id=$1',[other.id])).rowCount,0);
    const sums=await query("SELECT currency, count(*)::int AS n, sum(amount)::int AS net FROM battlecity_ledger_entries WHERE player_id=$1 AND currency IN ('item:shield','fuel') GROUP BY currency ORDER BY currency",[buyer.id]);
    assert.deepEqual(sums.rows,[{currency:'fuel',n:3,net:-5},{currency:'item:shield',n:2,net:0}]);
  } finally {
    try {
      for(const table of ['shop_payments','ledger_entries','economy_accounts'])
        await query('DELETE FROM battlecity_'+table+' WHERE player_id=ANY($1)',[ids]);
      await query('DELETE FROM battlecity_players WHERE id=ANY($1)',[ids]);
    } finally { await db.closePool(); }
  }
});
