declare const require: any;

import { createJsonResponse, createOptionsResponse } from '../_helpers';

const economyStore = require('../../stores/economyStore');
const playerStore = require('../../stores/playerStore');
const sessionIdentity = require('../../services/sessionIdentity');
const sessionStore = require('../../stores/sessionStore');

export function OPTIONS(request: Request): Response {
  return createOptionsResponse(request);
}

export async function POST(request: Request): Promise<Response> {
  const sessionId = sessionIdentity.resolveSession(
    request.headers.get('cookie') || '',
  );
  if (sessionId === null) {
    return json(request, { ok: false, statusText: 'NOT LOGGED IN' }, 401);
  }

  const session = await sessionStore.readSession(sessionId);
  if (session === null || session.playerId === null) {
    return json(request, { ok: false, statusText: 'NOT LOGGED IN' }, 401);
  }

  const player = await playerStore.readPlayerForSession(session);
  if (player === null) {
    return json(request, { ok: false, statusText: 'PLAYER NOT FOUND' }, 404);
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json(request, { ok: false, statusText: 'INVALID JSON' }, 400);
  }

  const result = await economyStore.consumePowerupForPlayer(
    player,
    body?.itemId,
    body?.powerupType,
    body?.requestId,
    body?.matchId ?? null,
    body?.rankedUse ?? null,
  );
  const status = result.ok
    ? 200
    : result.status === 409 || result.statusText === 'POWERUP NOT OWNED'
    ? 409
    : 400;
  return json(request, result, status);
}

function json(request: Request, body: any, status = 200): Response {
  return createJsonResponse(request, body, status);
}
