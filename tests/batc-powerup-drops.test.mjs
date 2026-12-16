import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const drops = require('../src/services/batcPowerupDrops');

test('BATC drops are safely disabled by default and locked to mainnet BATC', () => {
  const config = drops.readConfig();
  assert.equal(config.enabled, false);
  assert.equal(config.network, 'mainnet-beta');
  assert.equal(
    config.tokenMint.toBase58(),
    'Hxs5gXuPHv3Jhm7PYQv9iFMQp5ZYL2Fk6bgWdvQz15bz',
  );
  assert.equal(config.chance100Bps, 200);
  assert.equal(config.chance200Bps, 100);
  assert.equal(config.sourceAddress, null);
});

test('disabled BATC drops do not require a database or issue a claim', async () => {
  const result = await drops.roll({
    id: 'ply-test',
    provider: 'wallet',
    walletAddress: '7P5t1uh64Kxh524jz1EMDhQNsnd7DxZju5gfjRtqxYUM',
  }, '0123456789abcdef', 1);
  assert.equal(typeof result.dropType, 'string');
  assert.ok([
    'defence', 'freeze', 'life', 'shield',
    'speed', 'upgrade', 'zoomout', 'wipeout', 'healmax', 'heal2', 'rapid', 'rapidlong',
  ].includes(result.dropType));
  assert.equal(result.reward, null);
});

test('BATC drop migration enforces one request and fixed reward amounts', async () => {
  const sql = await fs.readFile(
    new URL('../migrations/029_batc_powerup_drops.sql', import.meta.url),
    'utf8',
  );
  assert.match(sql, /UNIQUE \(player_id, request_id\)/);
  assert.match(sql, /amount IN \(0, 100, 200\)/);
  assert.match(sql, /delivery_raw_transaction/);
});

test('unknown, failed and expired transfers stay on hold without creating replacement payments', async () => {
  const receipt = { deliverySignature: 'synthetic', deliveryBlockhash: 'mock', deliveryRawTransaction: 'inert', deliveryLastValidBlockHeight: 99 };
  for (const [status, height, expected] of [
    [null, 98, 'retry'], [null, 100, 'review'], [{ err: true, confirmationStatus: 'finalized' }, 100, 'review'],
    [{ err: null, confirmationStatus: 'processed' }, 98, 'review'],
    [{ err: null, confirmationStatus: 'finalized' }, 100, 'delivered'],
  ]) {
    const rpc = { getSignatureStatuses: async () => ({ value: [status] }), getBlockHeight: async () => height };
    assert.equal(await drops.resolveExistingDelivery(rpc, receipt), expected);
  }
});
