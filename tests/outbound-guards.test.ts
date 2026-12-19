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
  wp = await listen((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end('[]'); });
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

describe('isNonPublicAddress', () => {
  it.each([
    ['127.0.0.1', true], ['10.1.2.3', true], ['192.168.4.1', true], ['172.20.0.1', true],
    ['169.254.169.254', true], ['100.64.0.1', true], ['0.0.0.0', true], ['::1', true], ['[::1]', true],
    ['::ffff:10.0.0.1', true], ['fe80::1', true], ['fd00::1', true],
    ['93.184.216.34', false], ['2606:4700::1', false], ['example.com', false],
  ])('%s -> %s', async (address, expected) => {
    const { isNonPublicAddress } = await import('../src/url-guard.js');
    expect(isNonPublicAddress(address)).toBe(expected);
  });
});
