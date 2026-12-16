declare const require: any;
import { createJsonResponse, createOptionsResponse, resolveSessionPlayer } from '../../_helpers';
const connections = require('../../../stores/xConnectionStore');
const tasks = require('../../../stores/xCommentTaskStore');
const twitter = require('../../../services/twitterApiIo');
const rate = require('../../../services/rateLimiter');

export const OPTIONS = createOptionsResponse;
export async function POST(request: Request): Promise<Response> {
  const player = await resolveSessionPlayer(request);
  if (!player) return createJsonResponse(request, { authenticated: false }, 401);
  if (!await rate.allow('social-check', player.id)) return createJsonResponse(request, { error: 'Too many requests' }, 429);
  const account = await connections.readLinkedAccount(player.id);
  const state = await connections.readConnection(player.id);
  const task = await tasks.activeForPlayer(player.id);
  if (!account || !state?.follows || !task) return createJsonResponse(request, { ok: false, error: 'No eligible comment task.' }, 400);
  try {
    const user = String(account.x_user_id || account.xUserId || '');
    const commented = await twitter.hasCommented(task.postId, user);
    if (!commented) return createJsonResponse(request, { ok: true, commented: false });
    const claim = await tasks.claim(player, user, task.id);
    return createJsonResponse(request, { ok: claim.ok, commented: true, rewardGranted: claim.granted === true });
  } catch {
    console.warn('[battlecities-api] X comment verification failed');
    return createJsonResponse(request, { ok: false, error: 'Could not verify X comment.' }, 502);
  }
}
