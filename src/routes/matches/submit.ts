declare const require: any;

import { createJsonResponse, createOptionsResponse } from '../_helpers';

const database = require('../../database');
const matchResultStore = require('../../stores/matchResultStore');
const playerStore = require('../../stores/playerStore');
const rateLimiter = require('../../services/rateLimiter');
const seasonStore = require('../../stores/seasonStore');
const sessionIdentity = require('../../services/sessionIdentity');
const sessionStore = require('../../stores/sessionStore');
const unityReplayStore = require('../../stores/unityReplayStore');
const replayFormat = require('../../services/unityReplayFormat');

export function OPTIONS(request: Request): Response {
  return createOptionsResponse(request);
}

export async function POST(request: Request): Promise<Response> {
  const sessionId = sessionIdentity.resolveSession(
    request.headers.get('cookie') || '',
  );

  if (sessionId === null) {
    return json(request, { ok: false, error: 'Not logged in' }, 401);
  }

  const session = await sessionStore.readSession(sessionId);
  if (session === null || session.playerId === null) {
    return json(request, { ok: false, error: 'Not logged in' }, 401);
  }

  const player = await playerStore.readPlayerForSession(session);
  if (player === null) {
    return json(request, { ok: false, error: 'Player not found' }, 404);
  }

  if (!await rateLimiter.allow('matches-submit', player.id)) {
    return json(request, { ok: false, error: 'Too many requests' }, 429);
  }

  let body: any;
  try {
    body = await replayFormat.readBoundedJson(request, 8192);
  } catch (error) {
    if (error instanceof replayFormat.ReplayError) return json(request, { ok: false, error: error.message }, error.status);
    return json(request, { ok: false, error: 'Invalid JSON' }, 400);
  }

  try {
    matchResultStore.validateFacts(body);
    if (body.replayId == null) {
      return json(request, { ok: true, result: { validationStatus: 'unranked', gamePoints: 0, saved: false } });
    }
    if (!unityReplayStore.isReplayId(body.replayId)) return json(request, { ok: false, error: 'Unity replay required' }, 400);
    const result = await database.withTransaction(async () => {
      const season = await seasonStore.getCurrentSeason();
      return unityReplayStore.submitBoundMatch(player, season, body);
    });

    return json(request, {
      ok: true,
      result: matchResultStore.toPublicResult(result),
    });
  } catch (error) {
    if (error instanceof replayFormat.ReplayError) return json(request, { ok: false, error: error.message }, error.status);
    throw error;
  }
}

function json(request: Request, body: any, status = 200): Response {
  return createJsonResponse(request, body, status);
}
