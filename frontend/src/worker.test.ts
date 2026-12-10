import workerConfig from '../../wrangler.jsonc?raw';
import { HTMLRewriter as WasmRewriter } from 'html-rewriter-wasm';
import type { ElementHandlers } from 'html-rewriter-wasm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from './worker';

function assets() {
  return { ASSETS: { fetch: vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (['/index.html', '/support.html', '/privacy.html', '/app.html', '/404.html'].includes(path)) {
      return new Response(`<html>${path}</html>`, { headers: { 'Content-Type': 'text/html' } });
    }
    if (path === '/robots.txt') return new Response('User-agent: *\nAllow: /');
    return new Response('Missing asset', { status: 404 });
  }) } };
}

it.each(['/', '/support', '/privacy'])('serves public HTML at %s without a noindex header', async path => {
  const env = assets();
  const response = await worker.fetch(new Request(`https://vidwiz.online${path}?utm_source=test`), env);
  expect(response.status).toBe(200);
  expect(response.headers.has('X-Robots-Tag')).toBe(false);
  expect(await response.text()).toContain(path === '/' ? '/index.html' : `${path}.html`);
});

it.each(['/login', '/signup', '/library', '/search?q=notes', '/ask?c=2', '/settings', '/share?url=test', '/v/abc123?t=45&tab=ask'])('preserves app deep link %s with a noindex shell', async path => {
  const response = await worker.fetch(new Request(`https://vidwiz.online${path}`), assets());
  expect(response.status).toBe(200);
  expect(response.headers.get('X-Robots-Tag')).toBe('noindex, follow');
  expect(await response.text()).toContain('/app.html');
});

it.each(['/does-not-exist', '/v/abc/extra', '/app.html', '/404.html'])('returns a useful 404 for %s', async path => {
  const response = await worker.fetch(new Request(`https://vidwiz.online${path}`), assets());
  expect(response.status).toBe(404);
  expect(response.headers.get('X-Robots-Tag')).toBe('noindex, follow');
  expect(await response.text()).toContain('/404.html');
});

it.each([
  ['/support/?from=test', '/support?from=test'],
  ['/support.html', '/support'],
  ['/index.html', '/'],
  ['/privacy/', '/privacy'],
  ['/dashboard', '/library'],
  ['/dashboard/abc?t=10', '/v/abc?t=10'],
  ['/wiz/abc?t=20&tab=overview', '/v/abc?t=20&tab=ask'],
  ['/profile', '/settings'],
  ['/help', '/settings#tokens'],
])('redirects %s permanently to %s', async (from, to) => {
  const response = await worker.fetch(new Request(`https://vidwiz.online${from}`), assets());
  expect(response.status).toBe(301);
  expect(response.headers.get('Location')).toBe(`https://vidwiz.online${to}`);
});

it('serves static files, supports HEAD, and rejects writes without returning app HTML', async () => {
  const env = assets();
  expect(await (await worker.fetch(new Request('https://vidwiz.online/robots.txt'), env)).text()).toContain('User-agent');
  const head = await worker.fetch(new Request('https://vidwiz.online/support', { method: 'HEAD' }), env);
  expect(head.status).toBe(200);
  expect(await head.text()).toBe('');
  expect((await worker.fetch(new Request('https://vidwiz.online/share', { method: 'POST' }), env)).status).toBe(405);
});

it('reports a missing build asset as a server failure, not a successful empty page', async () => {
  const response = await worker.fetch(new Request('https://vidwiz.online/support'), {
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
  });
  expect(response.status).toBe(503);
});

it('configures explicit routing rather than the blanket SPA fallback', () => {
  const config = JSON.parse(workerConfig);
  expect(config.main).toBe('frontend/src/worker.ts');
  expect(config.assets.binding).toBe('ASSETS');
  expect(config.assets.html_handling).toBe('none');
  expect(config.assets.not_found_handling).toBe('none');
  expect(config.assets.run_worker_first).toContain('/*');
});

it('points share previews at the production API', () => {
  expect(JSON.parse(workerConfig).vars.API_ORIGIN).toBe('https://api.vidwiz.online');
});

/** The Workers runtime's HTMLRewriter, from the same lol-html library built for WebAssembly. */
class TestRewriter {
  private handlers: [string, ElementHandlers][] = [];
  on(selector: string, handlers: ElementHandlers) { this.handlers.push([selector, handlers]); return this; }
  transform(response: Response): Response {
    const handlers = this.handlers;
    return new Response(new ReadableStream({
      async start(controller) {
        const rewriter = new WasmRewriter(chunk => controller.enqueue(chunk.slice()));
        for (const [selector, handler] of handlers) rewriter.on(selector, handler);
        await rewriter.write(new Uint8Array(await response.arrayBuffer()));
        await rewriter.end();
        rewriter.free();
        controller.close();
      },
    }), response);
  }
}

// The fallback tags `Seo` renders into the built shell, with Helmet's ownership marker.
const SHELL = `<!doctype html><html lang="en"><head><meta charset="UTF-8" />
<title data-rh="true">VidWiz</title>
<meta data-rh="true" name="description" content="Save and search YouTube moments."/>
<meta data-rh="true" property="og:title" content="VidWiz"/>
<meta data-rh="true" property="og:description" content="Save and search YouTube moments."/>
<meta data-rh="true" property="og:type" content="website"/>
<meta data-rh="true" property="og:site_name" content="VidWiz"/>
<meta data-rh="true" property="og:image" content="https://vidwiz.online/og-image.png"/>
<meta data-rh="true" property="og:image:width" content="1200"/>
<meta data-rh="true" property="og:image:height" content="630"/>
<meta data-rh="true" property="og:image:alt" content="VidWiz. Tap once. Find it later."/>
<meta data-rh="true" name="twitter:card" content="summary_large_image"/>
<meta data-rh="true" name="twitter:title" content="VidWiz"/>
<meta data-rh="true" name="twitter:description" content="Save and search YouTube moments."/>
<meta data-rh="true" name="twitter:image" content="https://vidwiz.online/og-image.png"/>
<meta data-rh="true" name="twitter:image:alt" content="VidWiz. Tap once. Find it later."/>
<meta data-rh="true" name="robots" content="noindex, follow"/>
</head><body><div id="root"></div></body></html>`;

const TOKEN = 'AbC_12-xYz9';
const TITLE = '12:34 · Tom "Q" <b>Jerry</b> & co';
const DESCRIPTION = 'Riya: watch <this> & "that"';
const share = (preview: Record<string, unknown> = {}) => ({
  kind: 'moment',
  sharer_name: 'Riya',
  viewer_is_owner: false,
  preview: {
    title: TITLE, description: DESCRIPTION, image_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg',
    image_width: 1280, image_height: 720, ...preview,
  },
});

function shareEnv(config: { API_ORIGIN?: string; SHARE_PREVIEW_KEY?: string } = { API_ORIGIN: 'https://api.example', SHARE_PREVIEW_KEY: 'preview-key' }) {
  return { ...config, ASSETS: { fetch: vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === '/app.html') return new Response(SHELL, { headers: { 'Content-Type': 'text/html', 'Content-Length': String(SHELL.length), ETag: '"shell"' } });
    if (path === '/404.html') return new Response('<html>/404.html</html>', { headers: { 'Content-Type': 'text/html' } });
    return new Response('Missing asset', { status: 404 });
  }) } };
}

/** Each head tag's attributes, decoded, so an unescaped quote would show up as a broken tag. */
function headTags(html: string) {
  const decode = (value: string) => value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const tags = [...html.matchAll(/<meta\b((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*\/?>/g)].map(([, attributes]) =>
    Object.fromEntries([...attributes.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)].map(([, name, value = '']) => [name, decode(value)])));
  const meta = (key: string) => tags.filter(tag => tag.property === key || tag.name === key);
  const titles = [...html.matchAll(/<title\b[^>]*>([^<]*)<\/title>/g)].map(([, text]) => decode(text));
  return { tags, meta, content: (key: string) => meta(key).map(tag => tag.content), titles };
}

describe('share links', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let warn: ReturnType<typeof vi.spyOn>;
  const respond = (body: unknown, status = 200) => fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
  const get = (path: string, env = shareEnv(), init?: RequestInit) => worker.fetch(new Request(`https://vidwiz.online${path}`, init), env);

  beforeEach(() => {
    vi.stubGlobal('HTMLRewriter', TestRewriter);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('writes the share preview into the shell, overwriting the fallback tags', async () => {
    respond(share());
    const response = await get(`/s/${TOKEN}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(response.headers.has('Content-Length')).toBe(false);
    expect(response.headers.has('ETag')).toBe(false);
    const { content, meta, titles, tags } = headTags(await response.text());
    expect(titles).toEqual([TITLE]);
    for (const key of ['og:title', 'twitter:title', 'og:image:alt', 'twitter:image:alt']) expect(content(key)).toEqual([TITLE]);
    for (const key of ['description', 'og:description', 'twitter:description']) expect(content(key)).toEqual([DESCRIPTION]);
    expect(content('og:image')).toEqual(['https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg']);
    expect(content('twitter:image')).toEqual(['https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg']);
    expect(content('og:image:width')).toEqual(['1280']);
    expect(content('og:image:height')).toEqual(['720']);
    expect(content('og:type')).toEqual(['website']);
    expect(content('twitter:card')).toEqual(['summary_large_image']);
    // The shell has no og:url, so it is the one tag added.
    expect(content('og:url')).toEqual([`https://vidwiz.online/s/${TOKEN}`]);
    expect(content('og:site_name')).toEqual(['VidWiz']);
    expect(content('robots')).toEqual(['noindex, follow']);
    // Client navigation replaces every one of them.
    for (const tag of tags.filter(tag => tag.charset === undefined)) expect(tag['data-rh']).toBe('true');
    expect(meta('og:url')[0].property).toBe('og:url');
  });

  it('escapes quotes and angle brackets in every value', async () => {
    respond(share());
    const html = await (await get(`/s/${TOKEN}`)).text();
    expect(html).toContain('<title data-rh="true">12:34 · Tom "Q" &lt;b&gt;Jerry&lt;/b&gt; &amp; co</title>');
    expect(html).toContain('content="12:34 · Tom &quot;Q&quot; <b>Jerry</b> &amp; co"');
    expect(html).not.toContain('"Q"<');
    expect(html.match(/<meta\b/g)).toHaveLength(17);
  });

  it('keeps entity-like text as written, the same in overwritten and added tags', async () => {
    const title = 'A &copy; &#34; Q&A "q" <b> </title>';
    const description = 'Riya: &amp; &lt;not a tag&gt; &#x26;';
    respond(share({ title, description }));
    const overwritten = await (await get(`/s/${TOKEN}`)).text();
    respond(share({ title, description }));
    const env = shareEnv();
    env.ASSETS.fetch.mockImplementation(async () => new Response('<html><head></head><body></body></html>', { headers: { 'Content-Type': 'text/html' } }));
    const added = await (await get(`/s/${TOKEN}`, env)).text();

    const rawTitle = (html: string) => html.match(/<title data-rh="true">(.*?)<\/title>/)![1];
    const rawContent = (html: string, key: string) => html.match(new RegExp(`(?:property|name)="${key}" content="([^"]*)"`))![1];
    expect(rawTitle(overwritten)).toBe('A &amp;copy; &amp;#34; Q&amp;A "q" &lt;b&gt; &lt;/title&gt;');
    expect(rawTitle(added)).toBe(rawTitle(overwritten));
    const keys = ['description', 'og:title', 'og:description', 'og:image:alt', 'twitter:title', 'twitter:description', 'twitter:image:alt'];
    for (const key of keys) expect(rawContent(added, key)).toBe(rawContent(overwritten, key));
    expect(rawContent(overwritten, 'og:title')).toBe('A &amp;copy; &amp;#34; Q&amp;A &quot;q&quot; <b> </title>');
    expect(rawContent(overwritten, 'og:description')).toBe('Riya: &amp;amp; &amp;lt;not a tag&amp;gt; &amp;#x26;');
    for (const html of [overwritten, added]) {
      const { content, titles } = headTags(html);
      expect(titles).toEqual([title]);
      for (const key of keys) expect(content(key)).toEqual([key.includes('description') ? description : title]);
    }
  });

  it('escapes the tags it adds itself', async () => {
    respond(share());
    const env = shareEnv();
    env.ASSETS.fetch.mockImplementation(async () => new Response('<html><head></head><body></body></html>', { headers: { 'Content-Type': 'text/html' } }));
    const { content, titles } = headTags(await (await get(`/s/${TOKEN}`, env)).text());
    expect(titles).toEqual([TITLE]);
    expect(content('og:title')).toEqual([TITLE]);
    expect(content('description')).toEqual([DESCRIPTION]);
  });

  it('asks the API with only the preview key, a timeout and short edge caching', async () => {
    respond(share());
    await get(`/s/${TOKEN}?save=1`, shareEnv(), { headers: { Cookie: 'session=1', Authorization: 'Bearer user' } });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit & { cf: unknown }];
    expect(url).toBe(`https://api.example/v2/public/shares/${TOKEN}`);
    const headers = new Headers(init.headers);
    expect(headers.get('X-Share-Preview-Key')).toBe('preview-key');
    expect(headers.has('Authorization')).toBe(false);
    expect(headers.has('Cookie')).toBe(false);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    // Cloudflare caches JSON only with cacheEverything; the TTLs then decide how long.
    expect(init.cf).toEqual({ cacheEverything: true, cacheTtlByStatus: { '200-299': 60, '404': 30, '429': 0, '500-599': 0 } });
  });

  it('keeps the token exactly as written', async () => {
    respond(share());
    await get('/s/abc_12-XYZ9');
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.example/v2/public/shares/abc_12-XYZ9');
  });

  it('serves generic tags with a 404 for a link that ended', async () => {
    respond({ error: { code: 'NOT_FOUND' } }, 404);
    const response = await get(`/s/${TOKEN}`);
    expect(response.status).toBe(404);
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    const { content, titles } = headTags(await response.text());
    expect(titles).toEqual(['Link unavailable · VidWiz']);
    expect(content('og:title')).toEqual(['Link unavailable · VidWiz']);
    expect(content('twitter:title')).toEqual(['Link unavailable · VidWiz']);
    expect(content('og:description')).toEqual(['This link is no longer available.']);
    expect(content('og:image')).toEqual(['https://vidwiz.online/og-image.png']);
    expect(content('og:url')).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['/s/short', '/s/AbC_12-xYz9X', '/s/AbC_12-xY.9', '/s/AbC_12-xYz9/extra', '/s/'])('returns 404 for %s without asking the API', async path => {
    const response = await get(path);
    expect(response.status).toBe(404);
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    expect(await response.text()).toContain('/404.html');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('redirects a trailing slash to the bare link', async () => {
    const response = await get(`/s/${TOKEN}/?save=1`);
    expect(response.status).toBe(301);
    expect(response.headers.get('Location')).toBe(`https://vidwiz.online/s/${TOKEN}?save=1`);
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is not the share route in another case', async () => {
    const response = await get(`/S/${TOKEN}`);
    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['timeout', () => fetchMock.mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'))],
    ['network', () => fetchMock.mockRejectedValue(new TypeError('fetch failed'))],
    ['status_429', () => respond({}, 429)],
    ['status_500', () => respond({}, 500)],
    ['status_503', () => respond({}, 503)],
    ['invalid', () => respond({ preview: { title: 'Only a title' } })],
  ])('falls back to the default tags and logs %s', async (reason, fail) => {
    fail();
    const response = await get(`/s/${TOKEN}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    expect(await response.text()).toBe(SHELL);
    expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'share_preview_fallback', reason });
  });

  it.each([
    { SHARE_PREVIEW_KEY: 'preview-key' },
    { API_ORIGIN: 'https://api.example' },
  ])('falls back without asking the API when configuration is missing', async config => {
    const response = await get(`/s/${TOKEN}`, shareEnv(config));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SHELL);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'share_preview_fallback', reason: 'config' });
  });

  it('answers HEAD with the share status and no body', async () => {
    respond({}, 404);
    const response = await get(`/s/${TOKEN}`, shareEnv(), { method: 'HEAD' });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
  });
});
