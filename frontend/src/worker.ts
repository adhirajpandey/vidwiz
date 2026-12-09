/**
 * Cloudflare serves built HTML; React and API requests still run in the browser.
 * The one exception is a shared link, whose preview tags come from the API so
 * chat apps can show them without running JavaScript.
 */
type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** The API's origin, from `vars` in `wrangler.jsonc`. */
  API_ORIGIN?: string;
  /** Worker secret, equal to the API's: share preview reads skip its public rate limit. */
  SHARE_PREVIEW_KEY?: string;
};

// The subset of the Workers runtime's HTMLRewriter used here.
interface RewriterElement {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  setInnerContent(content: string): void;
  onEndTag(handler: (end: { before(content: string, options: { html: boolean }): void }) => void): void;
}
declare class HTMLRewriter {
  on(selector: string, handlers: { element(element: RewriterElement): void }): HTMLRewriter;
  transform(response: Response): Response;
}

const PUBLIC_PAGES: Record<string, string> = {
  '/': '/index.html',
  '/support': '/support.html',
  '/privacy': '/privacy.html',
};
const APP_ROUTE = /^\/(?:login|signup|library|search|ask|settings|share|v\/[^/]+)$/i;
const LEGACY_ROUTES: Record<string, string> = {
  '/dashboard': '/library', '/wiz': '/', '/profile': '/settings', '/help': '/settings#tokens',
};
// Share tokens are case-sensitive, so this route is too.
const SHARE_ROUTE = /^\/s\/([A-Za-z0-9_-]{11})$/;
const SHARE_PREVIEW_TIMEOUT_MS = 1500;
// Short edge caching keeps chat app bursts off the API; failures are never cached.
// Cloudflare doesn't cache JSON by default, so the fetch also sets cacheEverything.
const SHARE_PREVIEW_CACHE = { '200-299': 60, '404': 30, '429': 0, '500-599': 0 };
const SHARE_HEADERS = { 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex, nofollow' };

function redirect(url: URL, path: string): Response {
  const target = new URL(path, url);
  const query = new URLSearchParams(url.search);
  // Explicit redirect parameters (the old Wiz route's Ask tab) take precedence.
  target.searchParams.forEach((value, key) => query.set(key, value));
  target.search = query.toString();
  return Response.redirect(target.href, 301);
}

/** A built HTML file, or null when the build is missing it. */
async function asset(request: Request, env: Env, file: string): Promise<Response | null> {
  const assetUrl = new URL(request.url);
  assetUrl.pathname = file;
  assetUrl.search = '';
  // Conditional/range headers for a different URL must not turn the shell into a 304/206.
  const response = await env.ASSETS.fetch(new Request(assetUrl, { method: 'GET' }));
  return response.ok ? response : null;
}

async function html(request: Request, env: Env, file: string, status = 200, noIndex = false) {
  const response = await asset(request, env, file);
  if (!response) return new Response('Page unavailable', { status: 503 });
  const headers = new Headers(response.headers);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-cache');
  if (noIndex) headers.set('X-Robots-Tag', 'noindex, follow');
  return new Response(request.method === 'HEAD' ? null : response.body, { status, headers });
}

/** Preview values to write into the shell's meta tags, by `name` or `property`. */
type Tags = { title: string; values: Record<string, string> };

/** The API's answer for a share: its tags, a link that doesn't exist, or a reason to use the defaults. */
type Preview = { kind: 'share'; tags: Tags } | { kind: 'missing'; tags: Tags } | { kind: 'fallback'; reason: string };

const UNAVAILABLE_TITLE = 'Link unavailable · VidWiz';
const UNAVAILABLE_DESCRIPTION = 'This link is no longer available.';

function shareTags(url: string, preview: Record<string, unknown>): Tags | null {
  const { title, description, image_url: image, image_width: width, image_height: height } = preview;
  if (typeof title !== 'string' || typeof description !== 'string' || typeof image !== 'string') return null;
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  return {
    title,
    values: {
      description,
      'og:title': title,
      'og:description': description,
      'og:type': 'website',
      'og:url': url,
      'og:image': image,
      'og:image:width': String(width),
      'og:image:height': String(height),
      'og:image:alt': title,
      'twitter:card': 'summary_large_image',
      'twitter:title': title,
      'twitter:description': description,
      'twitter:image': image,
      'twitter:image:alt': title,
    },
  };
}

const unavailableTags: Tags = {
  title: UNAVAILABLE_TITLE,
  values: {
    description: UNAVAILABLE_DESCRIPTION,
    'og:title': UNAVAILABLE_TITLE,
    'og:description': UNAVAILABLE_DESCRIPTION,
    'twitter:title': UNAVAILABLE_TITLE,
    'twitter:description': UNAVAILABLE_DESCRIPTION,
  },
};

async function loadPreview(env: Env, token: string, pageUrl: string): Promise<Preview> {
  if (!env.API_ORIGIN || !env.SHARE_PREVIEW_KEY) return { kind: 'fallback', reason: 'config' };
  let response: Response;
  try {
    // Only the preview key goes with it, so the answer is the same for everyone and safe to cache by URL.
    response = await fetch(`${env.API_ORIGIN.replace(/\/+$/, '')}/v2/public/shares/${token}`, {
      headers: { Accept: 'application/json', 'X-Share-Preview-Key': env.SHARE_PREVIEW_KEY },
      signal: AbortSignal.timeout(SHARE_PREVIEW_TIMEOUT_MS),
      cf: { cacheEverything: true, cacheTtlByStatus: SHARE_PREVIEW_CACHE },
    } as RequestInit);
  } catch (error) {
    return { kind: 'fallback', reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
  if (response.status === 404) return { kind: 'missing', tags: unavailableTags };
  if (!response.ok) return { kind: 'fallback', reason: `status_${response.status}` };
  try {
    const body = await response.json() as { preview?: Record<string, unknown> };
    const tags = body.preview && shareTags(pageUrl, body.preview);
    return tags ? { kind: 'share', tags } : { kind: 'fallback', reason: 'invalid' };
  } catch (error) {
    return { kind: 'fallback', reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'invalid' };
  }
}

// Escaping for the tags this Worker adds itself, matching what the runtime's
// setters produce, so an overwritten tag and an added one come out the same.
const escapeText = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/**
 * Writes the tags into the shell. Existing tags from `Seo` are overwritten in
 * place, keeping Helmet's ownership attribute so client navigation replaces
 * them; only tags the shell lacks are added.
 */
function rewrite(response: Response, tags: Tags): Response {
  const seen = new Set<string>();
  let titled = false;
  return new HTMLRewriter()
    .on('title', { element(element) { element.setInnerContent(tags.title); titled = true; } })
    .on('meta', {
      element(element) {
        const key = element.getAttribute('property') ?? element.getAttribute('name');
        if (key === null || !(key in tags.values)) return;
        // setAttribute escapes only quotes, so a title's literal "&copy;" would
        // otherwise reach chat apps as ©. Encoding & first keeps it as written.
        element.setAttribute('content', tags.values[key].replace(/&/g, '&amp;'));
        seen.add(key);
      },
    })
    .on('head', {
      element(element) {
        element.onEndTag(end => {
          const missing = Object.entries(tags.values).filter(([key]) => !seen.has(key)).map(([key, value]) => {
            const attribute = key.startsWith('og:') ? 'property' : 'name';
            return `<meta data-rh="true" ${attribute}="${escapeAttribute(key)}" content="${escapeAttribute(value)}"/>`;
          });
          if (!titled) missing.unshift(`<title data-rh="true">${escapeText(tags.title)}</title>`);
          if (missing.length) end.before(missing.join(''), { html: true });
        });
      },
    })
    .transform(response);
}

async function sharePage(request: Request, env: Env, url: URL, token: string): Promise<Response> {
  const [shell, preview] = await Promise.all([
    asset(request, env, '/app.html'),
    loadPreview(env, token, `${url.origin}/s/${token}`),
  ]);
  if (!shell) return new Response('Page unavailable', { status: 503 });
  // The page itself loads the share, so a failed preview still leaves a working page.
  if (preview.kind === 'fallback') console.warn({ event: 'share_preview_fallback', reason: preview.reason });
  const page = preview.kind === 'fallback' || request.method === 'HEAD' ? shell : rewrite(shell, preview.tags);
  const headers = new Headers(shell.headers);
  if (page !== shell) {
    headers.delete('Content-Length');
    headers.delete('ETag');
  }
  headers.set('Content-Type', 'text/html; charset=utf-8');
  const status = preview.kind === 'missing' ? 404 : 200;
  return new Response(request.method === 'HEAD' ? null : page.body, { status, headers });
}

/** Shared links are private: never indexed, never cached by the browser. */
async function shareRoute(request: Request, env: Env, url: URL, path: string): Promise<Response> {
  const normalized = path.replace(/\/+$/, '');
  const match = normalized.match(SHARE_ROUTE);
  if (match && path !== normalized) {
    const moved = redirect(url, normalized);
    return new Response(null, { status: moved.status, headers: { Location: moved.headers.get('Location')!, ...SHARE_HEADERS } });
  }
  // A malformed token can't be a link, so it never reaches the API.
  const response = match ? await sharePage(request, env, url, match[1]) : await html(request, env, '/404.html', 404);
  for (const [name, value] of Object.entries(SHARE_HEADERS)) response.headers.set(name, value);
  return response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.startsWith('/s/')) return shareRoute(request, env, url, path);
    const normalized = path.replace(/\/+$/, '') || '/';
    const publicPath = normalized.toLowerCase().replace(/\.html$/, '').replace(/^\/index$/, '/');
    if (PUBLIC_PAGES[publicPath]) {
      if (path !== publicPath) return redirect(url, publicPath);
      return html(request, env, PUBLIC_PAGES[publicPath]);
    }
    const legacy = LEGACY_ROUTES[normalized.toLowerCase()];
    if (legacy) return redirect(url, legacy);
    const oldVideo = normalized.match(/^\/(dashboard|wiz)\/([^/]+)$/i);
    if (oldVideo) return redirect(url, `/v/${oldVideo[2]}${oldVideo[1].toLowerCase() === 'wiz' ? '?tab=ask' : ''}`);
    if (APP_ROUTE.test(normalized)) {
      if (path !== normalized) return redirect(url, normalized);
      return html(request, env, '/app.html', 200, true);
    }
    // The application shell is an implementation asset, not another indexable page.
    if (path !== '/app.html' && path !== '/404.html') {
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return asset;
    }
    return html(request, env, '/404.html', 404, true);
  },
};
