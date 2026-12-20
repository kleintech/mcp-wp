import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { createServer, type Server, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

// Real wordpress.ts + site-manager.ts (no mocks): the bugs below live in how
// axios is configured, so mocking it would hide exactly what is under test.

type Hit = { path: string; authorization?: string };

function listen(handler: (req: IncomingMessage, res: any) => void): Promise<{ server: Server; url: string; hits: Hit[] }> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    hits.push({ path: req.url ?? '', authorization: req.headers.authorization });
    handler(req, res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits })));
}

let wp: Awaited<ReturnType<typeof listen>>;
let attacker: Awaited<ReturnType<typeof listen>>;
const saved = { ...process.env };

beforeAll(async () => {
  wp = await listen((req, res) => {
    if (req.url?.includes('/open-redirect')) { res.statusCode = 302; res.setHeader('Location', `${attacker.url}/via-redirect`); res.end(); return; }
    res.setHeader('Content-Type', 'application/json'); res.end('[]');
  });
  attacker = await listen((req, res) => {
    if (req.url === '/big') { res.end(Buffer.alloc(64 * 1024)); return; }
    if (req.url === '/redirect-internal') { res.statusCode = 302; res.setHeader('Location', `${attacker.url}/internal`); res.end(); return; }
    res.setHeader('Content-Type', 'image/png'); res.end('{"leaked":true}');
  });
  process.env.WORDPRESS_API_URL = wp.url;
  process.env.WORDPRESS_USERNAME = 'admin';
  process.env.WORDPRESS_PASSWORD = 'SECRETPASS';
});

afterAll(async () => {
  process.env = { ...saved };
  await Promise.all([wp, attacker].map(({ server }) => new Promise((r) => server.close(r))));
});

afterEach(() => {
  attacker.hits.length = 0;
  delete process.env.MCP_WP_TRANSPORT;
  delete process.env.MCP_WP_MEDIA_MAX_BYTES;
});

describe('WordPress requests never leave the site (bug: content_type "http://evil/x" sent the Basic auth header to evil)', () => {
  it.each([
    ['absolute URL', () => `${attacker.url}/steal`],
    ['protocol-relative URL', () => `//${attacker.url.slice('http://'.length)}/steal`],
  ])('makeWordPressRequest refuses an %s endpoint and sends nothing', async (_label, endpoint) => {
    const { makeWordPressRequest } = await import('../src/wordpress.js');
    await expect(makeWordPressRequest('GET', endpoint())).rejects.toThrow(/Invalid WordPress endpoint/);
    expect(attacker.hits).toEqual([]);
  });

  it('the list_content tool with a URL as content_type does not reach the URL', async () => {
    const { unifiedContentHandlers } = await import('../src/tools/unified-content.js');
    await (unifiedContentHandlers as any).list_content({ content_type: `${attacker.url}/steal` });
    expect(attacker.hits).toEqual([]);
  });

  it('the site client itself ignores absolute URLs (second layer, for any call site that bypasses makeWordPressRequest)', async () => {
    const { siteManager } = await import('../src/config/site-manager.js');
    const client = await siteManager.getClient();
    await client.get(`${attacker.url}/steal`).catch(() => undefined);
    expect(attacker.hits).toEqual([]);
  });

  it.each([
    ['../../../x'], ['..\\..\\x'], ['%2e%2e/%2e%2e/x'], ['posts/..'], ['posts?context=edit'], ['posts#x'], ['%2F%2Fevil'], [' posts'],
  ])('refuses endpoint %j (bug: dot segments climbed out of /wp-json/ with the site credentials)', async (endpoint) => {
    const { makeWordPressRequest } = await import('../src/wordpress.js');
    const before = wp.hits.length;
    await expect(makeWordPressRequest('GET', endpoint)).rejects.toThrow(/Invalid WordPress endpoint/);
    expect(wp.hits.length).toBe(before);
  });

  it('accepts slash-separated plugin slugs like akismet/akismet', async () => {
    const { assertRelativeRestPath } = await import('../src/wordpress.js');
    expect(() => assertRelativeRestPath('plugins/akismet/akismet')).not.toThrow();
  });

  it('does not follow a site redirect to another host (bug: an open redirect on the site made the client an SSRF proxy)', async () => {
    const { siteManager } = await import('../src/config/site-manager.js');
    const client = await siteManager.getClient();
    await expect(client.get('open-redirect')).rejects.toThrow(/Refusing redirect/);
    expect(attacker.hits).toEqual([]);
  });

  it.each([
    ['https://site.test/wp-json/wp/v2/', { protocol: 'https:', hostname: 'site.test', port: '' }, true],
    ['http://site.test/wp-json/wp/v2/', { protocol: 'https:', hostname: 'site.test', port: '' }, true],
    ['https://site.test/wp-json/wp/v2/', { protocol: 'http:', hostname: 'site.test', port: '' }, false],
    ['https://site.test/wp-json/wp/v2/', { protocol: 'https:', hostname: 'evil.test', port: '' }, false],
    ['http://127.0.0.1:8080/wp-json/wp/v2/', { protocol: 'http:', hostname: '127.0.0.1', port: '9090' }, false],
  ])('isSameSiteRedirect(%s, %j) === %s', async (base, target, expected) => {
    const { isSameSiteRedirect } = await import('../src/config/site-manager.js');
    expect(isSameSiteRedirect(base, target)).toBe(expected);
  });

  it('still serves ordinary relative endpoints', async () => {
    const { makeWordPressRequest } = await import('../src/wordpress.js');
    const before = wp.hits.length;
    await makeWordPressRequest('GET', 'posts', { per_page: 1 });
    expect(wp.hits.slice(before).map((h) => h.path)).toEqual(['/wp-json/wp/v2/posts?per_page=1']);
  });
});

describe('create_media source_url', () => {
  async function createMedia(source_url: string) {
    const { mediaHandlers } = await import('../src/tools/media.js');
    return (await (mediaHandlers as any).create_media({ source_url })).toolResult;
  }

  it('over HTTP refuses loopback/private targets before connecting (bug: SSRF into the LAN / cloud metadata)', async () => {
    process.env.MCP_WP_TRANSPORT = 'http';
    const result = await createMedia(`${attacker.url}/x.png`);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/non-public address/);
    expect(attacker.hits).toEqual([]);
  });

  it('over HTTP refuses a hostname that resolves to loopback (checked after DNS, not on the name)', async () => {
    process.env.MCP_WP_TRANSPORT = 'http';
    const port = new URL(attacker.url).port;
    const result = await createMedia(`http://localhost:${port}/x.png`);
    expect(result.content[0].text).toMatch(/non-public address/);
    expect(attacker.hits).toEqual([]);
  });

  it('over HTTP ignores HTTP_PROXY (bug: the proxy resolved private names, skipping the guarded lookup)', async () => {
    process.env.MCP_WP_TRANSPORT = 'http';
    const { callerUrlRequestOptions } = await import('../src/url-guard.js');
    const proxied = await listen((_req, res) => res.end('via proxy'));
    process.env.HTTP_PROXY = proxied.url;
    try {
      const axios = (await import('axios')).default;
      const port = new URL(attacker.url).port;
      await expect((async () => axios.get(`http://localhost:${port}/x`, await callerUrlRequestOptions(`http://localhost:${port}/x`, 1024)))()).rejects.toThrow(/non-public/);
      expect(proxied.hits).toEqual([]);
    } finally {
      delete process.env.HTTP_PROXY;
      await new Promise((r) => proxied.server.close(r));
    }
  });

  it('over HTTP refuses addresses of MCP_WP_BLOCKED_HOSTS even though they are public (bug: the pod fetched the router UI via the home WAN IP)', async () => {
    process.env.MCP_WP_TRANSPORT = 'http';
    // 93.184.216.34 stands in for a public WAN IP; listed directly and via a name.
    process.env.MCP_WP_BLOCKED_HOSTS = 'localhost, 93.184.216.34';
    const { callerUrlRequestOptions } = await import('../src/url-guard.js');
    try {
      await expect(callerUrlRequestOptions('https://93.184.216.34/', 1024)).rejects.toThrow(/non-public/);
      await expect(callerUrlRequestOptions('https://[::ffff:93.184.216.34]/', 1024)).rejects.toThrow(/non-public/);
      await expect(callerUrlRequestOptions('https://93.184.216.35/', 1024)).resolves.toBeTruthy();
      process.env.MCP_WP_BLOCKED_HOSTS = 'no-such-host.invalid';
      await expect(callerUrlRequestOptions('https://93.184.216.35/', 1024)).rejects.toThrow(/Cannot resolve/);
    } finally {
      delete process.env.MCP_WP_BLOCKED_HOSTS;
    }
  });

  it('caps the download size (bug: one 600 MB source_url pushed the process to 2.1 GB)', async () => {
    process.env.MCP_WP_MEDIA_MAX_BYTES = String(16 * 1024);
    const result = await createMedia(`${attacker.url}/big`);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/maxContentLength/);
  });

  it('over stdio still fetches local URLs (a desktop user uploading from their own dev server)', async () => {
    const result = await createMedia(`${attacker.url}/x.png`);
    expect(attacker.hits.map((h) => h.path)).toEqual(['/x.png']);
    expect(result.isError).toBeFalsy();
  });
});

describe('createLimiter (bug: a 20-call batch could buffer 20 downloads at the size cap at once)', () => {
  it('never runs more than the limit concurrently, and runs every task', async () => {
    const { createLimiter } = await import('../src/url-guard.js');
    const run = createLimiter(2);
    let active = 0, peak = 0;
    const results = await Promise.all(Array.from({ length: 7 }, (_, i) => run(async () => {
      active++; peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return i;
    })));
    expect(peak).toBe(2);
    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('releases the slot when a task throws', async () => {
    const { createLimiter } = await import('../src/url-guard.js');
    const run = createLimiter(1);
    await expect(run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(run(async () => 'next')).resolves.toBe('next');
  });
});

describe('isNonPublicAddress', () => {
  it.each([
    ['127.0.0.1', true], ['10.1.2.3', true], ['192.168.4.1', true], ['172.20.0.1', true],
    ['169.254.169.254', true], ['100.64.0.1', true], ['0.0.0.0', true], ['::1', true], ['[::1]', true],
    ['::ffff:10.0.0.1', true], ['fe80::1', true], ['fd00::1', true],
    ['::127.0.0.1', true], ['2002:7f00:1::', true], ['64:ff9b:1::a', true],
    ['93.184.216.34', false], ['2606:4700::1', false], ['example.com', false],
  ])('%s -> %s', async (address, expected) => {
    const { isNonPublicAddress } = await import('../src/url-guard.js');
    expect(isNonPublicAddress(address)).toBe(expected);
  });
});
