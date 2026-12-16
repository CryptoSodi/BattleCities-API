const crypto = require('crypto');
const fs = require('fs').promises;
const bs58Module = require('bs58');
const bs58 = bs58Module.default || bs58Module;
const { Connection, Keypair, PublicKey, Transaction } = require('@solana/web3.js');
const {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} = require('@solana/spl-token');
const storageConfig = require('../config/storageConfig');
const dropStore = require('../stores/batcPowerupDropStore');

const MAINNET_BATC_MINT = 'Hxs5gXuPHv3Jhm7PYQv9iFMQp5ZYL2Fk6bgWdvQz15bz';
const REGULAR_DROP_TYPES = Object.freeze([
  'defence',
  'freeze',
  'life',
  'shield',
  'speed',
  'upgrade',
  'zoomout',
  'wipeout',
  'healmax', 'heal2', 'rapid', 'rapidlong',
]);
const CONFIRMED_STATUSES = new Set(['confirmed', 'finalized']);
let cachedKeypair = null;
let cachedKeypairPath = null;

async function roll(player, requestId, levelNumber, powerupRosterVersion = 0) {
  const config = readConfig();
  const regularType = randomRegularDropType(powerupRosterVersion);
  if (!config.enabled || !storageConfig.hasDatabaseConfig()) {
    return { dropType: regularType, reward: null };
  }
  if (player?.provider !== 'wallet' || !player.walletAddress) {
    return { dropType: regularType, reward: null };
  }
  if (process.env.BATTLECITY_VERIFIED_DROPS_ENABLED !== '1' ||
      typeof requestId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(requestId) ||
      !Number.isInteger(levelNumber) || levelNumber < 1 || levelNumber > 35) {
    return { dropType: regularType, reward: null };
  }
  assertConfigured(config);

  const rollValue = crypto.randomInt(10000);
  let amount = 0;
  if (rollValue < config.chance200Bps) amount = 200;
  else if (rollValue < config.chance200Bps + config.chance100Bps) amount = 100;

  const reward = await dropStore.issueRoll({
    id: `drop-${crypto.randomUUID()}`,
    requestId,
    playerId: player.id,
    walletAddress: player.walletAddress,
    levelNumber,
    amount,
    expiresAt: new Date(Date.now() + config.claimTtlMinutes * 60 * 1000).toISOString(),
    maxRollsPerDay: config.maxRollsPerDay,
    maxPlayerBatcPerDay: config.maxPlayerBatcPerDay,
    maxGlobalBatcPerDay: config.maxGlobalBatcPerDay,
  });
  return {
    dropType: reward?.amount === 200
      ? 'batc200'
      : reward?.amount === 100
        ? 'batc100'
        : regularType,
    reward: reward?.amount > 0 ? reward : null,
  };
}

async function claim(player, claimId) {
  const config = readConfig();
  if (!storageConfig.hasDatabaseConfig()) throw new Error('PostgreSQL required');
  const reward = await dropStore.findById(claimId);
  if (!reward || reward.playerId !== player?.id || reward.walletAddress !== player?.walletAddress) {
    throw new Error('BATC drop claim was not found.');
  }
  if (reward.amount !== 100 && reward.amount !== 200) {
    throw new Error('This drop has no BATC reward.');
  }
  if (reward.status === 'delivered') return reward;
  if (!config.enabled || process.env.BATTLECITY_VERIFIED_DROPS_ENABLED !== '1' ||
      !await dropStore.collected(reward.id)) return { status: 'review', amount: reward.amount };
  assertConfigured(config);

  const connection = new Connection(config.rpcUrl, 'confirmed');
  if (reward.deliverySignature) {
    const existing = await resolveExistingDelivery(connection, reward);
    if (existing === 'delivered') return dropStore.markDelivered(reward.id, reward.deliverySignature);
    if (existing === 'retry') return broadcastPrepared(connection, reward);
    return { status: 'review', amount: reward.amount };
  }
  if (reward.claimedAt || reward.deliveryRawTransaction || Date.parse(reward.expiresAt) <= Date.now()) {
    return { status: 'review', amount: reward.amount };
  }
  const prepared = await createPreparedDelivery(connection, reward, config);
  const current = await dropStore.prepareDelivery(reward.id, prepared);
  if (current.status === 'delivered') return current;
  if (current.deliverySignature !== prepared.signature) return { status: 'review', amount: reward.amount };
  return broadcastPrepared(connection, current);
}

// Never sign a replacement for an ambiguous transfer. Only retry persisted bytes.
async function resolveExistingDelivery(connection, reward) {
  const response = await connection.getSignatureStatuses([reward.deliverySignature], { searchTransactionHistory: true });
  const status = response.value[0];
  if (status && !status.err && CONFIRMED_STATUSES.has(status.confirmationStatus)) return 'delivered';
  if (status || !reward.deliveryRawTransaction || !reward.deliveryBlockhash) return 'review';
  return await connection.getBlockHeight('finalized') <= Number(reward.deliveryLastValidBlockHeight) ? 'retry' : 'review';
}

async function createPreparedDelivery(connection, reward, config) {
  const authority = await loadRewardAuthorityKeypair(config);
  const owner = new PublicKey(reward.walletAddress);
  const source = getAssociatedTokenAddressSync(
    config.tokenMint,
    config.sourceAddress,
    false,
    TOKEN_2022_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  const destination = getAssociatedTokenAddressSync(
    config.tokenMint,
    owner,
    false,
    TOKEN_2022_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  const sourceAccount = await getAccount(
    connection,
    source,
    'confirmed',
    TOKEN_2022_PROGRAM_ID,
  );
  const amountAtomic = BigInt(reward.amount) * 1000000n;
  if (!sourceAccount.owner.equals(config.sourceAddress) ||
      !sourceAccount.mint.equals(config.tokenMint)) {
    throw new Error('BATC reward source account does not match the treasury and mint.');
  }
  if (sourceAccount.amount < amountAtomic) {
    throw new Error('BATC treasury has insufficient tokens.');
  }
  const authorityOwnsSource = sourceAccount.owner.equals(authority.publicKey);
  const authorityIsDelegate = sourceAccount.delegate?.equals(authority.publicKey) === true;
  if (!authorityOwnsSource && !authorityIsDelegate) {
    throw new Error('BATC reward authority is not approved as the treasury token-account delegate.');
  }
  if (authorityIsDelegate && sourceAccount.delegatedAmount < amountAtomic) {
    throw new Error('BATC reward delegate allowance is insufficient.');
  }

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  const transaction = new Transaction({
    feePayer: authority.publicKey,
    recentBlockhash: blockhash,
  });
  transaction.add(createAssociatedTokenAccountIdempotentInstruction(
    authority.publicKey,
    destination,
    owner,
    config.tokenMint,
    TOKEN_2022_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  ));
  transaction.add(createTransferCheckedInstruction(
    source,
    config.tokenMint,
    destination,
    authority.publicKey,
    amountAtomic,
    6,
    [],
    TOKEN_2022_PROGRAM_ID,
  ));
  transaction.sign(authority);
  return {
    signature: bs58.encode(transaction.signature),
    rawTransaction: transaction.serialize().toString('base64'),
    blockhash,
    lastValidBlockHeight,
  };
}

async function broadcastPrepared(connection, reward) {
  try {
    const signature = await connection.sendRawTransaction(
      Buffer.from(reward.deliveryRawTransaction, 'base64'),
      { maxRetries: 3, skipPreflight: false },
    );
    if (signature !== reward.deliverySignature) {
      throw new Error('RPC returned an unexpected BATC reward signature.');
    }
    const confirmation = await connection.confirmTransaction({
      signature,
      blockhash: reward.deliveryBlockhash,
      lastValidBlockHeight: Number(reward.deliveryLastValidBlockHeight),
    }, 'confirmed');
    if (confirmation.value.err) {
      throw new Error(`BATC reward transfer failed: ${JSON.stringify(confirmation.value.err)}`);
    }
    return dropStore.markDelivered(reward.id, signature);
  } catch (error) {
    const status = await connection.getSignatureStatuses(
      [reward.deliverySignature],
      { searchTransactionHistory: true },
    );
    const value = status.value[0];
    if (value && !value.err && CONFIRMED_STATUSES.has(value.confirmationStatus)) {
      return dropStore.markDelivered(reward.id, reward.deliverySignature);
    }
    await dropStore.markFailed(
      reward.id,
      reward.deliverySignature,
      'Unconfirmed transfer. Reconcile the saved transaction.',
    );
    throw error;
  }
}

async function loadRewardAuthorityKeypair(config) {
  if (cachedKeypair && cachedKeypairPath === config.authorityKeypairPath) {
    return cachedKeypair;
  }
  const stat = await fs.stat(config.authorityKeypairPath);
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new Error('BATC reward keypair permissions must be 600 or stricter.');
  }
  const bytes = JSON.parse(await fs.readFile(config.authorityKeypairPath, 'utf8'));
  if (!Array.isArray(bytes) || bytes.length !== 64) {
    throw new Error('BATC reward keypair file is invalid.');
  }
  const keypair = Keypair.fromSecretKey(Uint8Array.from(bytes));
  if (!keypair.publicKey.equals(config.authorityAddress)) {
    throw new Error('BATC reward authority keypair does not match its configured address.');
  }
  cachedKeypair = keypair;
  cachedKeypairPath = config.authorityKeypairPath;
  return keypair;
}

function readConfig() {
  const mintText = String(process.env.BATTLECITY_DROP_REWARD_TOKEN_MINT || MAINNET_BATC_MINT).trim();
  const sourceText = String(process.env.BATTLECITY_DROP_REWARD_SOURCE_ADDRESS || '').trim();
  const authorityText = String(process.env.BATTLECITY_DROP_REWARD_AUTHORITY_ADDRESS || '').trim();
  return {
    enabled: process.env.BATTLECITY_DROP_REWARDS_ENABLED === '1',
    network: String(process.env.BATTLECITY_DROP_REWARD_NETWORK || 'mainnet-beta').trim(),
    tokenMint: safePublicKey(mintText),
    sourceAddress: safePublicKey(sourceText),
    authorityAddress: safePublicKey(authorityText),
    authorityKeypairPath: String(process.env.BATTLECITY_DROP_REWARD_AUTHORITY_KEYPAIR_PATH || '').trim(),
    rpcUrl: String(process.env.BATTLECITY_DROP_REWARD_SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com').trim(),
    chance100Bps: boundedInteger(process.env.BATTLECITY_DROP_REWARD_100_BPS, 200, 0, 10000),
    chance200Bps: boundedInteger(process.env.BATTLECITY_DROP_REWARD_200_BPS, 100, 0, 10000),
    claimTtlMinutes: boundedInteger(process.env.BATTLECITY_DROP_REWARD_CLAIM_TTL_MINUTES, 30, 5, 1440),
    maxRollsPerDay: boundedInteger(process.env.BATTLECITY_DROP_REWARD_MAX_ROLLS_PER_DAY, 100, 1, 10000),
    maxPlayerBatcPerDay: boundedInteger(process.env.BATTLECITY_DROP_REWARD_MAX_PLAYER_BATC_PER_DAY, 400, 100, 1000000),
    maxGlobalBatcPerDay: boundedInteger(process.env.BATTLECITY_DROP_REWARD_MAX_GLOBAL_BATC_PER_DAY, 10000, 100, 100000000),
  };
}

function assertConfigured(config) {
  if (!config.enabled) throw new Error('BATC drops are disabled.');
  if (!storageConfig.hasDatabaseConfig()) throw new Error('BATC drops require PostgreSQL.');
  if (config.network !== 'mainnet-beta') {
    throw new Error('BATC wallet drops must use Solana mainnet-beta.');
  }
  if (!config.tokenMint || config.tokenMint.toBase58() !== MAINNET_BATC_MINT) {
    throw new Error('BATC drop mint must be the production Token-2022 mint.');
  }
  if (!config.sourceAddress) {
    throw new Error('BATC reward source wallet is not configured.');
  }
  if (!config.authorityAddress || !config.authorityKeypairPath) {
    throw new Error('BATC reward delegate authority is not configured.');
  }
  if (config.chance100Bps + config.chance200Bps > 10000) {
    throw new Error('BATC drop odds exceed 100%.');
  }
}

function randomRegularDropType(powerupRosterVersion) {
  return REGULAR_DROP_TYPES[crypto.randomInt(powerupRosterVersion === 1 ? REGULAR_DROP_TYPES.length : 8)];
}

function safePublicKey(value) {
  try { return value ? new PublicKey(value) : null; } catch { return null; }
}

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

module.exports = { resolveExistingDelivery, claim, readConfig, roll };
