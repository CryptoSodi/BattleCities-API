function isAllowedOrigin(origin: string | null): boolean {
  if (typeof origin !== 'string' || origin === '') {
    return false;
  }

  try {
    const url = new URL(origin);
    if (url.origin !== origin || !['https:', 'http:'].includes(url.protocol)) return false;
    if (require('../config/storageConfig').isProductionRuntime()) {
      const origins = (process.env.BATTLECITY_WEB_ORIGINS ||
        'https://battlecities.com,https://www.battlecities.com,https://play.battlecities.com,https://cherry.battlecities.com,https://admin.battlecities.com,https://api.battlecities.com');
      return url.protocol === 'https:' && origins.split(',').some(value => value.trim() === origin);
    }
    const host = url.hostname.toLowerCase();
    const cloudflarePagesHost = 'battlecities-web.pages.dev';
    const githubPagesTestHost = 'cryptosodi.github.io';

    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '[::1]' ||
      host.endsWith('.battlecities.com') ||
      host === 'battlecities.com' ||
      host === 'www.battlecities.com' ||
      host === githubPagesTestHost ||
      host === cloudflarePagesHost ||
      host.endsWith(`.${cloudflarePagesHost}`) ||
      isPrivateIp(host)
    );
  } catch {
    return false;
  }
}

function isPrivateIp(host: string): boolean {
  return (
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  );
}

export function createCorsHeaders(
  request: Request,
  extra: HeadersInit = {},
): Headers {
  const headers = new Headers(extra);
  const origin = request.headers.get('origin');

  if (isAllowedOrigin(origin)) {
    headers.set('access-control-allow-origin', origin);
  }

  headers.set('access-control-allow-credentials', 'true');
  headers.set('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  headers.set(
    'access-control-allow-headers',
    'content-type, authorization',
  );
  headers.set('vary', 'origin');

  return headers;
}

export async function withCors(
  request: Request,
  next: () => Response | Promise<Response>,
): Promise<Response> {
  const origin = request.headers.get('origin');
  // Browser writes must come from an allowed Origin. Native clients lack
  // Fetch Metadata and send JSON. Do not allow simple cross-site forms.
  const site = request.headers.get('sec-fetch-site');
  const originless = site === 'cross-site' || (request.headers.has('cookie') &&
    (site !== null || (request.method !== 'DELETE' &&
      request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')));
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
      (origin !== null ? !isAllowedOrigin(origin) : originless)) {
    return new Response(JSON.stringify({ error: 'Origin not permitted' }), {
      status: 403, headers: createCorsHeaders(request, { 'content-type': 'application/json' }),
    });
  }
  const response = await next();
  const headers = createCorsHeaders(request, response.headers);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
