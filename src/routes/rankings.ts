declare const require: any;

import { createJsonResponse, createOptionsResponse, resolveSessionPlayer } from './_helpers';

const playerPolicy = require('../services/playerPolicy');
const competitionStore = require('../stores/competitionStore');
const tradingStore = require('../stores/tradingStore');
const matchResultStore = require('../stores/matchResultStore');
const seasonStore = require('../stores/seasonStore');

export function OPTIONS(request: Request): Response {
  return createOptionsResponse(request);
}

// Seasonal gaming scores require a pass; cycle and all-time scores do not.
// Trading ranks use chain-verified volume within the selected season.
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const scope = url.searchParams.get('scope') === 'trading' ? 'trading' : 'gaming';
  const requestedSeasonId = url.searchParams.get('seasonId') || '';

  const currentSeason = await seasonStore.getCurrentSeason();
  const seasons = await seasonStore.listSeasons();

  const seasonId =
    requestedSeasonId === '' || requestedSeasonId === 'all'
      ? requestedSeasonId === 'all'
        ? null
        : currentSeason.id
      : requestedSeasonId;

  const season = seasonId === null ? null : seasons.find((s: any) => s.id === seasonId);
  if (seasonId !== null && !season) return createJsonResponse(request, { error: 'Season not found' }, 404);
  const player = await resolveSessionPlayer(request);
  const period = seasonId === null ? null : await competitionStore.getPeriod(`season:${scope}:${seasonId}`);
  const underReview = await require('../services/competitions').snapshotNeedsReview(period);
  const allTime = scope === 'gaming' && seasonId === null
    ? await matchResultStore.getAllTimeStandings(player?.id) : null;
  let rows = [];
  if (allTime) {
    rows = allTime.rows;
  } else if (period?.closedAt) {
    rows = underReview ? [] : period.rows || [];
  } else if (scope === 'gaming') {
    rows = await matchResultStore.getLeaderboard(seasonId, 20);
  } else {
    rows = await tradingStore.getLeaderboard(season?.startsAt || null, season?.endsAt || null, 20, player?.id || null);
  }

  const listedMe = player ? rows.find((r: any) => r.playerId === player.id) : null;
  const me = listedMe || (period?.closedAt || scope === 'trading'
    ? (player ? { displayName: player.displayName, rank: null,
        totalPoints: period?.closedAt ? null : 0, matches: period?.closedAt ? null : 0, outsideSnapshot: !!period?.closedAt } : null)
    : await resolveMe(player, seasonId, allTime?.me));
  const pass = player && seasonId && scope === 'gaming' ? await competitionStore.getPass(player.id, seasonId) : null;

  return createJsonResponse(request, {
    scope,
    seasonId,
    ...(allTime ? { includesUnranked: true, payoutEligible: false } : {}),
    underReview,
    archived: !!period?.closedAt,
    snapshotLimit: period?.closedAt ? 100 : null,
    currentSeason: seasonStore.toPublicSeason(currentSeason),
    seasons: seasons.map((season: any) => seasonStore.toPublicSeason(season)),
    rows: rows.filter((r: any) => r.rank <= 20).map(toPublicRow),
    me,
    seasonPass: scope === 'gaming' && seasonId ? { required: true, owned: !!pass, eligibleFrom: pass?.eligibleFrom || null } : null,
  });
}

async function resolveMe(player: any, seasonId: string | null, allTimeRank: any): Promise<any> {
  if (player === null) {
    return null;
  }

  // Unsupported identities are permanently unranked.
  if (playerPolicy.isVirtualPlayer(player)) {
    return {
      displayName: player.displayName,
      rank: null,
      totalPoints: 0,
      matches: 0,
      restricted: true,
    };
  }

  const rank = seasonId === null ? allTimeRank : await matchResultStore.getPlayerRank(player.id, seasonId);
  return {
    playerId: player.id,
    displayName: player.displayName,
    rank: rank === null ? null : rank.rank,
    totalPoints: rank === null ? 0 : rank.totalPoints,
    matches: rank === null ? 0 : rank.matches,
  };
}

function toPublicRow(row: any): any {
  return {
    playerId: row.playerId,
    rank: row.rank,
    displayName: row.displayName,
    walletAddress: row.walletAddress,
    totalPoints: row.totalPoints,
    matches: row.matches,
    perks: Array.isArray(row.perks) ? row.perks : [],
  };
}
