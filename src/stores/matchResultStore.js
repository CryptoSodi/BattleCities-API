const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const storageConfig = require('../config/storageConfig');
const database = require('../database');
const { ReplayError } = require('../services/unityReplayFormat');

// History preserves claims. Only the verified, reviewed view drives competition.
const RANKED = 'battlecity_ranked_matches';
function eligibleLocal(row) {
  return row?.validationStatus === 'accepted' && row.prizeReview?.decision === 'accepted' &&
    row.provider === 'wallet' && row.mode === 'single' && row.independentlyVerified === true &&
    Number.isInteger(row.levelNumber) && row.levelNumber >= 1 && row.levelNumber <= 35;
}
const TABLE_NAME = 'battlecity_match_results';
const MAX_LEADERBOARD_LIMIT = 100;

// Game point derivation, Mattle-Run-style: score contribution, per-level
// clear bonus, win bonus, all under a hard per-match cap.
const MAX_SCORE_INPUT = 1000000;
const MAX_LEVEL_INPUT = 35;
const SCORE_DIVISOR = 10;
const LEVEL_CLEAR_BONUS = 100;
const WIN_BONUS = 500;
const MATCH_POINT_CAP = 2000;

function getDataDir() {
  return (
    process.env.BATTLECITY_MATCH_DIR ||
    path.join(process.cwd(), 'server-data', 'match-results')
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

function validateFacts(input) {
  if (!Number.isSafeInteger(input?.score) || input.score < 0 || input.score > MAX_SCORE_INPUT ||
      !Number.isInteger(input.levelNumber) || input.levelNumber < 1 || input.levelNumber > MAX_LEVEL_INPUT ||
      typeof input.won !== 'boolean' || (input.mode !== undefined && input.mode !== 'single')) {
    throw new ReplayError(400, 'Invalid match facts');
  }
}

function computeGamePoints(input) {
  validateFacts(input);
  const { score, levelNumber, won } = input;
  const scorePoints = Math.floor(score / SCORE_DIVISOR);
  const levelPoints = (levelNumber - 1) * LEVEL_CLEAR_BONUS;
  const winPoints = won ? WIN_BONUS : 0;

  return Math.min(MATCH_POINT_CAP, scorePoints + levelPoints + winPoints);
}

async function submitResult(player, season, input) {
  return database.withTransaction(() => storeResult(player, season, input));
}

async function storeResult(player, season, input) {
  if (!isValidPlayer(player)) {
    throw new Error('Invalid player');
  }
  if (typeof season !== 'object' || season === null || typeof season.id !== 'string') {
    throw new Error('Invalid season');
  }

  validateFacts(input);
  const facts = input;
  const result = {
    id: createResultId(),
    playerId: player.id,
    // Guest results are stored (a guest can see their own numbers) but the
    // provider tag keeps them OUT of every leaderboard/rank aggregation —
    // guests are virtual players (see services/playerPolicy.js).
    provider: player.provider,
    walletAddress: player.walletAddress || null,
    displayName:
      typeof player.displayName === 'string' ? player.displayName : 'Player',
    seasonId: season.id,
    mode: 'single',
    levelNumber: facts.levelNumber,
    score: facts.score,
    gamePoints: 0,
    rankedStart: facts.rankedStart === true,
    won: facts.won === true,
    replayId: typeof facts.replayId === 'string' ? facts.replayId : null,
    validationStatus: 'pending',
    createdAt: new Date().toISOString(),
  };

  if (hasPersistentConfig()) {
    await ensureSchema();
    await getPgPool().query(
      `
        INSERT INTO ${TABLE_NAME}
          (
            id, player_id, provider, wallet_address, display_name, season_id,
            mode, level_number, score, game_points, won, replay_id,
            validation_status, created_at
          )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      `,
      [
        result.id,
        result.playerId,
        result.provider,
        result.walletAddress,
        result.displayName,
        result.seasonId,
        result.mode,
        result.levelNumber,
        result.score,
        result.gamePoints,
        result.won,
        result.replayId,
        result.validationStatus,
        result.createdAt,
      ],
    );
    return result;
  }

  await fs.mkdir(getDataDir(), { recursive: true });
  await fs.writeFile(
    path.join(getDataDir(), `${result.id}.json`),
    JSON.stringify(result),
    'utf8',
  );

  return result;
}

// Display only. Never feed these totals into progression, reviews or prize allocation.
// History can have stored points without a replay. New unranked matches store
// zero competitive points, so derive their display value from the saved result.
async function getAllTimeStandings(playerId = null, limit = 20) {
  const viewer = isValidPlayerId(playerId) ? playerId : null;
  const top = Math.min(MAX_LEADERBOARD_LIMIT, Math.max(0, Math.trunc(limit) || 0));
  let standings;
  if (hasPersistentConfig()) {
    await ensureSchema();
    const result = await getPgPool().query(
      `WITH totals AS (
         SELECT m.player_id,
           (array_agg(m.wallet_address ORDER BY m.created_at DESC, m.id DESC))[1] AS wallet_address,
           (array_agg(m.display_name ORDER BY m.created_at DESC, m.id DESC))[1] AS display_name,
           SUM(CASE WHEN m.game_points > 0 OR m.replay_id IS NULL THEN m.game_points
             ELSE LEAST(${MATCH_POINT_CAP}, m.score / ${SCORE_DIVISOR}
               + (m.level_number - 1) * ${LEVEL_CLEAR_BONUS}
               + CASE WHEN m.won THEN ${WIN_BONUS} ELSE 0 END) END)::bigint AS total_points,
           COUNT(*)::int AS matches
         FROM ${TABLE_NAME} m
         LEFT JOIN battlecity_replays r ON r.id = m.replay_id AND r.player_id = m.player_id
         WHERE m.provider = 'wallet' AND m.mode = 'single'
           AND m.validation_status IN ('pending', 'accepted')
           AND m.level_number BETWEEN 1 AND ${MAX_LEVEL_INPUT}
           AND m.score BETWEEN 0 AND ${MAX_SCORE_INPUT}
           AND m.game_points BETWEEN 0 AND ${MATCH_POINT_CAP}
           AND (m.replay_id IS NULL OR r.validation_status <> 'rejected')
           AND NOT EXISTS (SELECT 1 FROM battlecity_match_prize_reviews a
             WHERE a.result_id = m.id AND a.decision = 'rejected')
         GROUP BY m.player_id
       ), standings AS (
         SELECT *, ROW_NUMBER() OVER (ORDER BY total_points DESC, player_id ASC) AS rank FROM totals
       )
       SELECT * FROM standings WHERE rank <= $1 OR player_id = $2 ORDER BY rank`,
      [top, viewer],
    );
    standings = result.rows.map(row => ({
      playerId: row.player_id, walletAddress: row.wallet_address, displayName: row.display_name,
      rank: Number(row.rank), totalPoints: Number(row.total_points), matches: row.matches,
    }));
  } else {
    const replayOwners = await require('./unityReplayStore').localReplayOwners();
    const totals = await aggregateFileResults(null, row => allTimeDisplayPoints(row, replayOwners));
    standings = totals.sort((a, b) => b.totalPoints - a.totalPoints ||
      (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0))
      .map((row, index) => ({ ...row, rank: index + 1 }));
  }
  return {
    rows: standings.filter(row => row.rank <= top),
    me: viewer ? standings.find(row => row.playerId === viewer) || null : null,
  };
}

function allTimeDisplayPoints(row, replayOwners) {
  if (row.provider !== 'wallet' || row.mode !== 'single' || !isValidPlayerId(row.playerId) ||
      !['pending', 'accepted'].includes(row.validationStatus) || row.prizeReview?.decision === 'rejected' ||
      !Number.isInteger(row.levelNumber) || row.levelNumber < 1 || row.levelNumber > MAX_LEVEL_INPUT ||
      !Number.isInteger(row.score) || row.score < 0 || row.score > MAX_SCORE_INPUT ||
      !Number.isInteger(row.gamePoints) || row.gamePoints < 0 || row.gamePoints > MATCH_POINT_CAP) return null;
  if (!row.replayId) return row.gamePoints;
  if (replayOwners.get(row.replayId) !== row.playerId || typeof row.won !== 'boolean') return null;
  return row.gamePoints || computeGamePoints(row);
}

// Competitive Game Points only, even when the query spans all seasons.
async function getLeaderboard(seasonId, limit = 20) {
  const safeLimit = Math.max(
    1,
    Math.min(MAX_LEADERBOARD_LIMIT, Number(limit) || 20),
  );
  const scopeSeasonId =
    typeof seasonId === 'string' && seasonId !== '' ? seasonId : null;

  if (hasPersistentConfig()) {
    await ensureSchema();
    const params = [];
    // Guests are virtual players — never ranked (services/playerPolicy.js).
    let where = 'TRUE';
    if (scopeSeasonId !== null) {
      params.push(scopeSeasonId);
      where += ` AND season_id = $${params.length}
        AND EXISTS (SELECT 1 FROM battlecity_season_passes pass
          WHERE pass.player_id = ${RANKED}.player_id AND pass.season_id = $${params.length}
            AND ${RANKED}.created_at >= pass.eligible_from
            AND ${RANKED}.created_at < pass.expires_at)`;
    }
    params.push(safeLimit);

    const result = await getPgPool().query(
      `
        SELECT player_id,
          (array_agg(wallet_address ORDER BY created_at DESC, id DESC))[1] AS wallet_address,
          MAX(display_name) AS display_name,
          SUM(game_points)::bigint AS total_points,
          COUNT(*)::int AS matches
        FROM ${RANKED}
        WHERE ${where}
        GROUP BY player_id
        ORDER BY total_points DESC, player_id ASC
        LIMIT $${params.length}
      `,
      params,
    );

    return result.rows.map((row, index) => ({
      rank: index + 1,
      playerId: row.player_id,
      walletAddress: row.wallet_address,
      displayName: row.display_name,
      totalPoints: Number(row.total_points),
      matches: Number(row.matches),
    }));
  }

  const totals = await aggregateFileResults(scopeSeasonId);
  return totals
    .sort(
      (a, b) =>
        b.totalPoints - a.totalPoints ||
        (a.playerId < b.playerId ? -1 : 1),
    )
    .slice(0, safeLimit)
    .map((row, index) => ({ rank: index + 1, ...row }));
}

// The rewards board is a separate, bounded scoring window. It uses the same
// server-derived points as seasons and never admits guest or rejected runs.
async function getLeaderboardInWindow(seasonId, startsAt, endsAt, limit = 10, playerId = null) {
  const safeLimit = Math.max(
    1,
    Math.min(MAX_LEADERBOARD_LIMIT, Number(limit) || 10),
  );
  const scopeSeasonId =
    typeof seasonId === 'string' && seasonId !== '' ? seasonId : null;
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) {
    return [];
  }

  if (hasPersistentConfig()) {
    await ensureSchema();
    const params = [start.toISOString(), end.toISOString()];
    let where = 'created_at >= $1 AND created_at < $2';
    if (scopeSeasonId !== null) {
      params.push(scopeSeasonId);
      where += ` AND season_id = $${params.length}`;
    }
    params.push(safeLimit);
    const limitParam = params.length;
    params.push(isValidPlayerId(playerId) ? playerId : null);
    const result = await getPgPool().query(
      `WITH totals AS (SELECT player_id, (array_agg(wallet_address ORDER BY created_at DESC, id DESC))[1] AS wallet_address,
        MAX(display_name) AS display_name, SUM(game_points)::bigint AS total_points,
        COUNT(*)::int AS matches
       FROM ${RANKED} WHERE ${where}
       GROUP BY player_id), ranked AS (
         SELECT *, ROW_NUMBER() OVER (ORDER BY total_points DESC, player_id ASC) AS rank
         FROM totals
       ) SELECT * FROM ranked WHERE rank <= $${limitParam} OR player_id = $${params.length}
       ORDER BY rank`,
      params,
    );
    return result.rows.map((row, index) => ({
      rank: Number(row.rank),
      playerId: row.player_id,
      walletAddress: row.wallet_address,
      displayName: row.display_name,
      totalPoints: Number(row.total_points),
      matches: Number(row.matches),
    }));
  }

  const totals = await aggregateFileResultsInWindow(scopeSeasonId, start, end);
  return totals
    .sort((a, b) => b.totalPoints - a.totalPoints || (a.playerId < b.playerId ? -1 : 1))
    .map((row, index) => ({ rank: index + 1, ...row }))
    .filter((row) => row.rank <= safeLimit || row.playerId === playerId);
}

async function getPlayerStats(playerId) {
  const stats = { rank: null, totalPoints: 0, matches: 0, highscore: 0 };
  if (!isValidPlayerId(playerId)) return stats;
  if (hasPersistentConfig()) {
    await ensureSchema();
    const result = await getPgPool().query(`SELECT COALESCE(SUM(game_points), 0)::bigint AS total_points,
      COUNT(*)::integer AS matches, COALESCE(MAX(score), 0) AS highscore
      FROM ${RANKED} WHERE player_id=$1`, [playerId]);
    const row = result.rows[0];
    return { ...stats, totalPoints: Number(row.total_points), matches: Number(row.matches), highscore: Number(row.highscore) };
  }
  let files;
  try { files = await fs.readdir(getDataDir()); } catch (error) { if (error.code === 'ENOENT') return stats; throw error; }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const result = JSON.parse(await fs.readFile(path.join(getDataDir(), file), 'utf8'));
    if (result.playerId !== playerId || !eligibleLocal(result)) continue;
    stats.totalPoints += Number(result.gamePoints) || 0;
    stats.highscore = Math.max(stats.highscore, Number(result.score) || 0);
    stats.matches++;
  }
  return stats;
}

// Rank + totals of a single player in a scope; null when they have no
// results there. Use the same points/player-id ordering as the displayed board.
async function getPlayerRank(playerId, seasonId) {
  if (!isValidPlayerId(playerId)) {
    return null;
  }

  const scopeSeasonId =
    typeof seasonId === 'string' && seasonId !== '' ? seasonId : null;

  let totals;
  if (hasPersistentConfig()) {
    await ensureSchema();
    const params = [];
    // Guests are virtual players — never ranked (services/playerPolicy.js).
    let where = 'TRUE';
    if (scopeSeasonId !== null) {
      params.push(scopeSeasonId);
      where += ` AND season_id = $${params.length}
        AND EXISTS (SELECT 1 FROM battlecity_season_passes pass
          WHERE pass.player_id = ${RANKED}.player_id AND pass.season_id = $${params.length}
            AND ${RANKED}.created_at >= pass.eligible_from
            AND ${RANKED}.created_at < pass.expires_at)`;
    }

    const result = await getPgPool().query(
      `
        SELECT player_id,
          SUM(game_points)::bigint AS total_points,
          COUNT(*)::int AS matches
        FROM ${RANKED}
        WHERE ${where}
        GROUP BY player_id
      `,
      params,
    );
    totals = result.rows.map((row) => ({
      playerId: row.player_id,
      totalPoints: Number(row.total_points),
      matches: Number(row.matches),
    }));
  } else {
    totals = await aggregateFileResults(scopeSeasonId);
  }

  const me = totals.find((row) => row.playerId === playerId);
  if (me === undefined) {
    return null;
  }

  const better = totals.filter(
    (row) => row.totalPoints > me.totalPoints
      || (row.totalPoints === me.totalPoints && row.playerId < me.playerId),
  ).length;

  return {
    rank: better + 1,
    totalPoints: me.totalPoints,
    matches: me.matches,
  };
}

async function getPlayerResults(playerId, limit = 10, offset = 0) {
  if (!isValidPlayerId(playerId)) {
    return [];
  }

  const safeLimit = Math.max(
    1,
    Math.min(MAX_LEADERBOARD_LIMIT, Number(limit) || 10),
  );
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));

  if (hasPersistentConfig()) {
    await ensureSchema();
    const result = await getPgPool().query(
      `
        SELECT m.id, m.season_id, m.mode, m.level_number, m.score, m.replay_id,
          m.game_points, m.won, m.validation_status, m.created_at,
          (r.id IS NOT NULL) AS replay_available,
          EXISTS (SELECT 1 FROM battlecity_ranked_starts b JOIN battlecity_unity_replay_sessions s
            ON b.session_id=s.id WHERE s.match_result_id=m.id) AS ranked_start,
          EXISTS (SELECT 1 FROM battlecity_ranked_matches a WHERE a.id=m.id) AS ranked
        FROM ${TABLE_NAME} m
        LEFT JOIN battlecity_replays r ON r.id = m.replay_id AND r.player_id = m.player_id
          AND r.validation_status <> 'rejected' AND jsonb_typeof(r.replay_json) = 'object'
        WHERE m.player_id = $1 AND m.mode = 'single' AND m.validation_status <> 'rejected'
        ORDER BY m.created_at DESC
        LIMIT $2
        OFFSET $3
      `,
      [playerId, safeLimit, safeOffset],
    );

    return result.rows.map((row) => ({
      id: row.id,
      seasonId: row.season_id,
      mode: row.mode,
      levelNumber: Number(row.level_number),
      score: Number(row.score),
      gamePoints: row.ranked ? Number(row.game_points) : 0,
      competitiveStatus: row.ranked ? 'ranked' : row.ranked_start ? 'pending' : 'unranked',
      won: row.won === true,
      evidenceStatus: row.validation_status,
      validationStatus: row.ranked || row.ranked_start ? row.validation_status : 'unranked',
      replayAvailable: row.replay_available === true,
      hasReplay: row.replay_available === true,
      replayId: row.replay_available === true ? row.replay_id : null,
      createdAt: new Date(row.created_at).toISOString(),
    }));
  }

  let files;
  try {
    files = await fs.readdir(getDataDir());
  } catch {
    return [];
  }

  const results = [];
  for (const file of files) {
    if (!file.endsWith('.json')) {
      continue;
    }
    try {
      const result = JSON.parse(
        await fs.readFile(path.join(getDataDir(), file), 'utf8'),
      );
      if (
        result.playerId === playerId && result.mode === 'single' &&
        result.validationStatus !== 'rejected'
      ) {
        const replays = await getPublicPlayerReplay(playerId, result.id);
        results.push(toPublicResult(result, replays !== null));
      }
    } catch {
      // Ignore malformed local development records.
    }
  }

  return results
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
    .slice(safeOffset, safeOffset + safeLimit);
}

async function getPlayerResultCount(playerId) {
  if (!isValidPlayerId(playerId)) {
    return 0;
  }

  if (hasPersistentConfig()) {
    await ensureSchema();
    const result = await getPgPool().query(
      `
        SELECT COUNT(*) AS total
        FROM ${TABLE_NAME}
        WHERE player_id = $1 AND mode = 'single' AND validation_status <> 'rejected'
      `,
      [playerId],
    );
    return Number(result.rows[0]?.total) || 0;
  }

  let files;
  try {
    files = await fs.readdir(getDataDir());
  } catch {
    return 0;
  }

  let total = 0;
  for (const file of files) {
    if (!file.endsWith('.json')) {
      continue;
    }
    try {
      const result = JSON.parse(
        await fs.readFile(path.join(getDataDir(), file), 'utf8'),
      );
      if (
        result.playerId === playerId && result.mode === 'single' &&
        result.validationStatus !== 'rejected'
      ) {
        total += 1;
      }
    } catch {
      // Ignore malformed local development records.
    }
  }
  return total;
}

async function getPublicPlayerReplay(playerId, resultId) {
  if (!isValidPlayerId(playerId) || !/^mtc-[a-z0-9-]+$/i.test(resultId)) {
    return null;
  }
  if (!hasPersistentConfig()) {
    const match = await readResult(resultId, playerId);
    if (!match || match.mode !== 'single' || match.validationStatus === 'rejected') return null;
    const unity = require('./unityReplayStore');
    if (!unity.isReplayId(match.replayId)) return null;
    const recording = await unity.readReplay(match.replayId, playerId);
    return recording && recording.validationStatus !== 'rejected' ? [recording.replay] : null;
  }

  await ensureSchema();
  const result = await getPgPool().query(
    `
      SELECT r.replay_json, r.single_player_session_id
      FROM ${TABLE_NAME} m
      JOIN battlecity_replays r ON r.id = m.replay_id AND r.player_id = m.player_id
      WHERE m.id = $1
        AND m.player_id = $2 AND m.mode = 'single'
        AND m.validation_status <> 'rejected'
        AND r.validation_status <> 'rejected'
      LIMIT 1
    `,
    [resultId, playerId],
  );
  const source = result.rows[0];
  if (typeof source?.replay_json !== 'object' || source.replay_json === null) {
    return null;
  }
  if (typeof source.single_player_session_id !== 'string') {
    return [source.replay_json];
  }
  const stages = await getPgPool().query(
    `
      SELECT replay_json
      FROM battlecity_replays
      WHERE single_player_session_id = $1
        AND player_id = $2
      ORDER BY level_number ASC, created_at ASC
    `,
    [source.single_player_session_id, playerId],
  );
  const replays = stages.rows
    .map((row) => row.replay_json)
    .filter((replay) => typeof replay === 'object' && replay !== null);
  return replays.length > 0 ? replays : [source.replay_json];
}

async function aggregateFileResults(scopeSeasonId, displayPoints = null) {
  const passes = scopeSeasonId === null ? null : new Map((await require('./competitionStore').listPasses(scopeSeasonId))
    .map((pass) => [pass.playerId, pass]));
  let files;
  try {
    files = await fs.readdir(getDataDir());
  } catch {
    return [];
  }

  const byPlayer = new Map();
  const latestResultByPlayer = new Map();
  for (const file of files) {
    if (!file.endsWith('.json')) {
      continue;
    }

    let result;
    try {
      result = JSON.parse(
        await fs.readFile(path.join(getDataDir(), file), 'utf8'),
      );
    } catch {
      continue;
    }

    if (typeof result !== 'object' || result === null) {
      continue;
    }
    if (!displayPoints && !eligibleLocal(result)) continue;
    const points = displayPoints ? displayPoints(result) : result.gamePoints;
    if (points == null) continue;
    if (scopeSeasonId !== null && result.seasonId !== scopeSeasonId) {
      continue;
    }
    if (passes !== null) {
      const pass = passes.get(result.playerId);
      const at = Date.parse(result.createdAt);
      if (!pass || !Number.isFinite(at) || at < Date.parse(pass.eligibleFrom) || at >= Date.parse(pass.expiresAt)) continue;
    }

    const existing = byPlayer.get(result.playerId) || {
      playerId: result.playerId,
      walletAddress: result.walletAddress || null,
      displayName: result.displayName || 'Player',
      totalPoints: 0,
      matches: 0,
    };
    existing.totalPoints += Number(points) || 0;
    existing.matches += 1;
    const latest = updateLatestResultWallet(existing, result, latestResultByPlayer);
    if (displayPoints && latest) existing.displayName = result.displayName || 'Player';
    byPlayer.set(result.playerId, existing);
  }

  return Array.from(byPlayer.values());
}

async function aggregateFileResultsInWindow(scopeSeasonId, start, end) {
  const byPlayer = new Map();
  const latestResultByPlayer = new Map();
  let files;
  try { files = await fs.readdir(getDataDir()); } catch { return []; }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    let result;
    try { result = JSON.parse(await fs.readFile(path.join(getDataDir(), file), 'utf8')); } catch { continue; }
    const createdAt = Date.parse(result?.createdAt);
    if (!Number.isFinite(createdAt) || createdAt < start.getTime() || createdAt >= end.getTime()) continue;
    if (!eligibleLocal(result)) continue;
    if (scopeSeasonId !== null && result.seasonId !== scopeSeasonId) continue;
    const row = byPlayer.get(result.playerId) || { playerId: result.playerId, walletAddress: result.walletAddress || null, displayName: result.displayName || 'Player', totalPoints: 0, matches: 0 };
    row.totalPoints += Number(result.gamePoints) || 0;
    row.matches += 1;
    updateLatestResultWallet(row, result, latestResultByPlayer);
    byPlayer.set(result.playerId, row);
  }
  return Array.from(byPlayer.values());
}

// A Cherry identity can use different verified wallets on different runs.
// Rewards follow the wallet of the most recent eligible result in the period.
function updateLatestResultWallet(row, result, latestByPlayer) {
  const time = Date.parse(result.createdAt);
  if (!Number.isFinite(time)) return;
  const id = typeof result.id === 'string' ? result.id : '';
  const previous = latestByPlayer.get(result.playerId);
  if (!previous || time > previous.time || (time === previous.time && id > previous.id)) {
    row.walletAddress = result.walletAddress || null;
    latestByPlayer.set(result.playerId, { time, id });
    return true;
  }
  return false;
}

function toPublicResult(result, replayAvailable = typeof result.replayId === 'string' && result.validationStatus !== 'rejected') {
  const ranked = result.ranked === true || eligibleLocal(result);
  return {
    id: result.id,
    seasonId: result.seasonId,
    mode: result.mode,
    levelNumber: result.levelNumber,
    score: result.score,
    gamePoints: ranked ? result.gamePoints : 0,
    competitiveStatus: result.validationStatus === 'rejected' ? 'rejected' :
      ranked ? 'ranked' : result.rankedStart ? 'pending' : 'unranked',
    won: result.won,
    evidenceStatus: result.validationStatus,
    validationStatus: ranked || result.rankedStart || result.validationStatus === 'rejected' ? result.validationStatus : 'unranked',
    replayAvailable: replayAvailable === true,
    hasReplay: replayAvailable === true,
    replayId: replayAvailable === true ? result.replayId : null,
    createdAt: result.createdAt,
  };
}

async function readResult(id, playerId) {
  if (typeof id !== 'string' || !/^mtc-[a-z0-9-]{1,100}$/i.test(id) || !isValidPlayerId(playerId)) return null;
  if (hasPersistentConfig()) {
    await ensureSchema();
    const row = (await getPgPool().query(`SELECT m.*,
      EXISTS (SELECT 1 FROM battlecity_ranked_starts b JOIN battlecity_unity_replay_sessions s
        ON b.session_id=s.id WHERE s.match_result_id=m.id) AS ranked_start,
      EXISTS (SELECT 1 FROM battlecity_ranked_matches a WHERE a.id=m.id) AS ranked
      FROM ${TABLE_NAME} m WHERE id=$1 AND player_id=$2`, [id, playerId])).rows[0];
    return row ? { rankedStart: row.ranked_start, ranked: row.ranked, id: row.id, playerId: row.player_id, provider: row.provider, walletAddress: row.wallet_address,
      displayName: row.display_name, seasonId: row.season_id, mode: row.mode, levelNumber: Number(row.level_number),
      score: Number(row.score), gamePoints: Number(row.game_points), won: row.won, replayId: row.replay_id,
      validationStatus: row.validation_status, createdAt: new Date(row.created_at).toISOString() } : null;
  }
  try {
    const result = JSON.parse(await fs.readFile(path.join(getDataDir(), `${id}.json`), 'utf8'));
    return result.playerId === playerId ? result : null;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function rejectPendingReplayResult(id, playerId) {
  const result = await readResult(id, playerId);
  if (!result || result.validationStatus !== 'pending') return;
  result.validationStatus = 'rejected';
  const file = path.join(getDataDir(), `${id}.json`);
  const temporary = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(result)); await fs.rename(temporary, file);
}

function createResultId() {
  return `mtc-${Date.now().toString(36)}-${crypto
    .randomBytes(8)
    .toString('hex')}`;
}

function isValidPlayerId(value) {
  return typeof value === 'string' && /^ply-[a-z0-9-]+$/i.test(value);
}

function isValidPlayer(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    isValidPlayerId(value.id) &&
    (value.provider === 'guest' ||
      value.provider === 'wallet')
  );
}

module.exports = {
  readResult,
  rejectPendingReplayResult,
  getPlayerStats,
  computeGamePoints,
  validateFacts,
  getAllTimeStandings,
  getLeaderboard,
  getLeaderboardInWindow,
  getPlayerRank,
  getPublicPlayerReplay,
  getPlayerResultCount,
  getPlayerResults,
  submitResult,
  toPublicResult,
  isPersistentStoreConfigured: hasPersistentConfig,
};
