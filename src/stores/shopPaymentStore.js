const fs = require('fs').promises;
const path = require('path');
const database = require('../database');
const storageConfig = require('../config/storageConfig');

const TABLE_NAME = 'battlecity_shop_payments';
let fileOperation = Promise.resolve();

function getDataFile() {
  return process.env.BATTLECITY_SHOP_PAYMENTS_FILE
    || path.join(process.cwd(), 'server-data', 'economy', 'shop-payments.json');
}

async function consumePayment(record, grant) {
  if (storageConfig.hasDatabaseConfig()) {
    await database.assertMigrationsApplied();
    return database.withTransaction(async () => {
      const pool = database.getPool();
      const inserted = await pool.query(
        `INSERT INTO ${TABLE_NAME}
          (signature, quote_id, player_id, wallet_address, item_id, currency,
           amount_atomic, confirmed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
        [record.signature, record.quoteId, record.playerId, record.walletAddress,
          record.itemId, record.currency, record.amountAtomic, record.confirmedAt],
      );
      if (inserted.rowCount === 1) return { inserted: true, account: await grant(true) };
      // Use a fresh READ COMMITTED snapshot after waiting for a concurrent grant.
      const existing = await pool.query(`SELECT 1 FROM ${TABLE_NAME}
        WHERE signature=$1 AND quote_id=$2 AND player_id=$3 AND wallet_address=$4
          AND item_id=$5 AND currency=$6 AND amount_atomic=$7`,
      [record.signature, record.quoteId, record.playerId, record.walletAddress,
        record.itemId, record.currency, record.amountAtomic]);
      if (!existing.rowCount) throw new Error('This payment or quote has already been used.');
      return { inserted: false, account: await grant(false) };
    });
  }

  return withFileLock(async () => {
    const records = await readRecords();
    const existing = records.find((item) => (
      item.signature === record.signature || item.quoteId === record.quoteId
    ));
    if (existing) {
      if (existing.playerId !== record.playerId
        || existing.quoteId !== record.quoteId
        || existing.signature !== record.signature
        || existing.walletAddress !== record.walletAddress || existing.itemId !== record.itemId
        || existing.currency !== record.currency || String(existing.amountAtomic) !== String(record.amountAtomic)) {
        throw new Error('This payment or quote has already been used.');
      }
      return { inserted: false, account: await grant(false) };
    }
    const account = await grant(true);
    records.push(record);
    await writeRecords(records);
    return { inserted: true, account };
  });
}

async function readRecords() {
  try {
    const parsed = JSON.parse(await fs.readFile(getDataFile(), 'utf8'));
    return Array.isArray(parsed.records) ? parsed.records : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function writeRecords(records) {
  const filePath = getDataFile();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify({ version: 1, records }, null, 2));
  await fs.rename(temporary, filePath);
}

function withFileLock(operation) {
  const next = fileOperation.then(operation, operation);
  fileOperation = next.then(() => undefined, () => undefined);
  return next;
}

async function readPayment(quoteId) {
  if (storageConfig.hasDatabaseConfig()) {
    await database.assertMigrationsApplied();
    const result = await database.getPool().query(`SELECT * FROM ${TABLE_NAME} WHERE quote_id = $1`, [quoteId]);
    const r = result.rows[0];
    return r ? { signature: r.signature, quoteId: r.quote_id, playerId: r.player_id } : null;
  }
  return (await readRecords()).find((r) => r.quoteId === quoteId) || null;
}
module.exports = { consumePayment, readPayment };
