const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const storageConfig = require('../config/storageConfig');
const database = require('../database');

const TABLE_NAME = 'battlecity_players';
const localPlayerMutations = new Map();

function withLocalPlayerMutation(id, operation) {
  const previous = localPlayerMutations.get(id) || Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  localPlayerMutations.set(id, next);
  return next.finally(() => { if (localPlayerMutations.get(id) === next) localPlayerMutations.delete(id); });
}

function getDataDir() {
  return (
    process.env.BATTLECITY_PLAYER_DIR ||
    path.join(process.cwd(), 'server-data', 'players')
  );
}

function hasPersistentConfig() {
  return storageConfig.hasDatabaseConfig();
}

function getPgPool() {
  return database.getPool();
}

async function ensureSchema() {
  await database.assertMigrationsApplied();
}

async function ensureDataDir() {
  await fs.mkdir(getDataDir(), { recursive: true });
}

function getPlayerPath(id) {
  return path.join(getDataDir(), `${id}.json`);
}

async function findOrCreateWalletPlayer(walletAddress) {
  if (!isValidWalletAddress(walletAddress)) {
    throw new Error('Invalid wallet address');
  }

  const existing = await findByIdentity('walletAddress', walletAddress);
  if (existing !== null) {
    await touchPlayer(existing.id);
    return existing;
  }

  return createPlayer({
    provider: 'wallet',
    displayName: shortenWallet(walletAddress),
    walletAddress,
  });
}

// Cherry identities are stable across payment-wallet changes. Do not infer a
// link to an existing wallet player: that could silently merge two accounts.
// The payment wallet belongs to a verified launch/session, not this record.
async function findOrCreateCherryPlayer(cherryId, displayName) {
  if (typeof cherryId !== 'string' || !cherryId.trim() || cherryId.length > 256) {
    throw new Error('Invalid Cherry identity');
  }
  const id = `ply-cherry-${crypto.createHash('sha256').update('battlecities:cherry:v1:').update(cherryId, 'utf8').digest('hex')}`;
  const name = typeof displayName === 'string'
    ? displayName.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 32)
    : '';
  const now = new Date().toISOString();
  const player = { id, provider: 'wallet', displayName: name || 'CHERRY PLAYER',
    createdAt: now, updatedAt: now, lastSeenAt: now, walletAddress: null,
    highscorePrimary: 0, highscoreSecondary: 0 };

  if (hasPersistentConfig()) {
    await ensureSchema();
    const result = await getPgPool().query(
      `INSERT INTO ${TABLE_NAME} (id, provider, display_name, created_at, updated_at, last_seen_at, wallet_address)
       VALUES ($1, $2, $3, $4, $4, $4, NULL)
       ON CONFLICT (id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at
       RETURNING *`,
      [id, player.provider, player.displayName, now],
    );
    return fromRow(result.rows[0]);
  }

  return withLocalPlayerMutation(id, async () => {
    await ensureDataDir();
    try { await fs.writeFile(getPlayerPath(id), JSON.stringify(player), { encoding: 'utf8', flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const result = await readPlayer(id);
    if (!result) throw new Error('Could not load Cherry player');
    return result;
  });
}

async function createGuestPlayer() {
  return createPlayer({ provider: 'guest', displayName: `Guest-${crypto.randomBytes(3).toString('hex').toUpperCase()}` });
}

async function readPlayer(id) {
  if (!isValidPlayerId(id)) {
    return null;
  }

  if (hasPersistentConfig()) {
    await ensureSchema();
    const result = await getPgPool().query(
      `
        SELECT id, provider, display_name, created_at, updated_at,
          last_seen_at, wallet_address, highscore_primary, highscore_secondary
        FROM ${TABLE_NAME}
        WHERE id = $1
        LIMIT 1
      `,
      [id],
    );

    if (result.rowCount === 0) {
      return null;
    }

    const player = fromRow(result.rows[0]);
    return isValidPlayer(player) ? player : null;
  }

  try {
    const raw = await fs.readFile(getPlayerPath(id), 'utf8');
    const player = JSON.parse(raw);
    return isValidPlayer(player) ? normalizePlayer(player) : null;
  } catch {
    return null;
  }
}

// The wallet on a Cherry launch can change without changing the player ID.
// Resolve it from the verified server-side session, never from request data.
async function readPlayerForSession(session) {
  if (!session || typeof session.playerId !== 'string') return null;
  const player = await module.exports.readPlayer(session.playerId);
  if (player && session.provider === 'cherry') {
    if (!isValidWalletAddress(session.walletAddress)) return null;
    return { ...player, walletAddress: session.walletAddress, cherryIdentity: true };
  }
  return player;
}

async function createPlayer(input) {
  const now = new Date().toISOString();
  const player = {
    id: createPlayerId(),
    provider: input.provider,
    displayName: input.displayName,
    createdAt: now,
    updatedAt: now,
    lastSeenAt: now,
    walletAddress: input.walletAddress || null,
    highscorePrimary: 0,
    highscoreSecondary: 0,
  };

  if (hasPersistentConfig()) {
    await ensureSchema();
    const inserted = await getPgPool().query(
      `
        INSERT INTO ${TABLE_NAME}
          (
            id,
            provider,
            display_name,
            created_at,
            updated_at,
            last_seen_at,
            wallet_address
          )
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (wallet_address) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at
        RETURNING *
      `,
      [
        player.id,
        player.provider,
        player.displayName,
        player.createdAt,
        player.updatedAt,
        player.lastSeenAt,
        player.walletAddress,
      ],
    );
    return fromRow(inserted.rows[0]);
  }

  await ensureDataDir();
  await fs.writeFile(getPlayerPath(player.id), JSON.stringify(player), 'utf8');

  return player;
}

async function findByIdentity(field, value) {
  if (typeof value !== 'string' || value === '') {
    return null;
  }

  if (hasPersistentConfig()) {
    await ensureSchema();
    const column = 'wallet_address';
    const result = await getPgPool().query(
      `
        SELECT id, provider, display_name, created_at, updated_at,
          last_seen_at, wallet_address, highscore_primary, highscore_secondary
        FROM ${TABLE_NAME}
        WHERE ${column} = $1
        LIMIT 1
      `,
      [value],
    );

    return result.rowCount === 0 ? null : fromRow(result.rows[0]);
  }

  await ensureDataDir();
  const files = await fs.readdir(getDataDir());
  for (const file of files) {
    if (!file.endsWith('.json')) {
      continue;
    }

    try {
      const raw = await fs.readFile(path.join(getDataDir(), file), 'utf8');
      const player = JSON.parse(raw);
      if (isValidPlayer(player) && player[field] === value) {
        return normalizePlayer(player);
      }
    } catch {
      // Ignore malformed player files.
    }
  }

  return null;
}

async function updatePlayer(player) {
  const updated = {
    ...player,
    updatedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  };

  if (hasPersistentConfig()) {
    await ensureSchema();
    await getPgPool().query(
      `
        UPDATE ${TABLE_NAME}
        SET display_name = $1,
          updated_at = $2,
          last_seen_at = $3
        WHERE id = $4
      `,
      [
        updated.displayName,
        updated.updatedAt,
        updated.lastSeenAt,
        updated.id,
      ],
    );
    return updated;
  }

  await ensureDataDir();
  const destination = getPlayerPath(updated.id);
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(updated), 'utf8');
  // Windows can briefly deny replacement while another reader closes its handle.
  for (let attempt = 0; ; attempt++) {
    try { await fs.rename(temporary, destination); break; }
    catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM' || attempt >= 4) throw error;
      await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
  return updated;
}

async function touchPlayer(id) {
  const touch = async () => {
    const player = await readPlayer(id);
    if (player !== null) await updatePlayer(player);
  };
  return hasPersistentConfig() ? touch() : withLocalPlayerMutation(id, touch);
}

async function mergeHighscores(id, primary, secondary) {
  if (hasPersistentConfig()) return mergeHighscoresImpl(id, primary, secondary);
  return withLocalPlayerMutation(id, () => mergeHighscoresImpl(id, primary, secondary));
}

async function mergeHighscoresImpl(id, primary, secondary) {
  if (!isValidPlayerId(id)) {
    return null;
  }

  const highscorePrimary = normalizeHighscore(primary);
  const highscoreSecondary = normalizeHighscore(secondary);

  if (hasPersistentConfig()) {
    await ensureSchema();
    const result = await getPgPool().query(
      `
        UPDATE ${TABLE_NAME}
        SET highscore_primary = GREATEST(highscore_primary, $1),
          highscore_secondary = GREATEST(highscore_secondary, $2),
          updated_at = $3,
          last_seen_at = $3
        WHERE id = $4
        RETURNING id, provider, display_name, created_at, updated_at,
          last_seen_at, wallet_address, highscore_primary, highscore_secondary
      `,
      [highscorePrimary, highscoreSecondary, new Date().toISOString(), id],
    );

    return result.rowCount === 0 ? null : fromRow(result.rows[0]);
  }

  const player = await readPlayer(id);
  if (player === null) {
    return null;
  }

  return updatePlayer({
    ...player,
    highscorePrimary: Math.max(player.highscorePrimary, highscorePrimary),
    highscoreSecondary: Math.max(
      player.highscoreSecondary,
      highscoreSecondary,
    ),
  });
}

async function toPublicPlayer(player, stats = null) {
  stats ||= await require('./matchResultStore').getPlayerStats(player.id);
  return {
    id: player.id,
    provider: player.provider,
    displayName: player.displayName,
    walletAddress: player.walletAddress,
    highscorePrimary: stats.highscore,
    highscoreSecondary: 0,
    highscoreSource: 'ranked-single',
    createdAt: player.createdAt,
    lastSeenAt: player.lastSeenAt,
  };
}

function fromRow(row) {
  return {
    id: row.id,
    provider: row.provider,
    displayName: row.display_name,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    lastSeenAt: new Date(row.last_seen_at).toISOString(),
    walletAddress: row.wallet_address,
    highscorePrimary: normalizeHighscore(row.highscore_primary),
    highscoreSecondary: normalizeHighscore(row.highscore_secondary),
  };
}

function normalizePlayer(player) {
  return {
    ...player,
    highscorePrimary: normalizeHighscore(player.highscorePrimary),
    highscoreSecondary: normalizeHighscore(player.highscoreSecondary),
  };
}

function normalizeHighscore(value) {
  const score = Number(value);
  return Number.isFinite(score) && score >= 0 ? Math.floor(score) : 0;
}

function createPlayerId() {
  return `ply-${Date.now().toString(36)}-${crypto
    .randomBytes(10)
    .toString('hex')}`;
}

function shortenWallet(walletAddress) {
  return `${walletAddress.slice(0, 4)}...${walletAddress.slice(-4)}`;
}

function isValidPlayerId(value) {
  return typeof value === 'string' && /^ply-[a-z0-9-]+$/i.test(value);
}

function isValidPlayer(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    isValidPlayerId(value.id) &&
    (value.provider === 'wallet' || value.provider === 'guest') &&
    typeof value.displayName === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.lastSeenAt === 'string'
  );
}

function isValidWalletAddress(value) {
  return (
    typeof value === 'string' &&
    value.length >= 32 &&
    value.length <= 64 &&
    /^[1-9A-HJ-NP-Za-km-z]+$/.test(value)
  );
}

module.exports = {
  createGuestPlayer,
  findOrCreateWalletPlayer,
  findOrCreateCherryPlayer,
  isPersistentStoreConfigured: hasPersistentConfig,
  mergeHighscores,
  readPlayer,
  readPlayerForSession,
  toPublicPlayer,
};
