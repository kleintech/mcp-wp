import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import type { Server } from 'node:http';

// Every WordPress call is recorded, so the auth tests can prove a rejected
// request never reached a tool handler (not merely that it got a 401).
const wpCalls: Array<{ method: string; endpoint: string }> = [];
vi.mock('../src/wordpress.js', () => ({
  makeWordPressRequest: vi.fn(async (method: string, endpoint: string) => {
    wpCalls.push({ method, endpoint });
    return [];
  }),
  logToFile: vi.fn(),
}));

const TOKEN = 'a'.repeat(24) + 'secret-token-for-tests';

let server: Server;
let base: string;

beforeAll(async () => {
  const { startHttpServer } = await import('../src/http.js');
  server = await startHttpServer({ port: 0, host: '127.0.0.1', authToken: TOKEN, maxBodyBytes: 64 * 1024 });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

afterEach(() => {
  wpCalls.length = 0;
});

const MCP_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

function rpc(method: string, params: unknown = {}, id = 1) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

const INIT = rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'test', version: '0' },
});

// null = send no Authorization header at all (undefined would trigger the default).
async function post(body: string, auth: string | null = `Bearer ${TOKEN}`) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...(auth === null ? {} : { Authorization: auth }) },
    body,
  });
}

// The transport answers either as JSON or as a one-event SSE stream; both carry one JSON-RPC message.
async function rpcResult(res: Response): Promise<any> {
  const text = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const data = text.split('\n').find((line) => line.startsWith('data: '));
    return JSON.parse(data!.slice('data: '.length));
  }
  return JSON.parse(text);
}

describe('HTTP transport auth (bug: the server is on the Internet holding WordPress credentials)', () => {
  const CALL_TOOL = rpc('tools/call', { name: 'list_content', arguments: { content_type: 'post' } }, 2);

  it.each([
    ['no Authorization header', null],
    ['a wrong token', 'Bearer not-the-token'],
    ['the token without the Bearer scheme', TOKEN],
    ['a prefix of the real token', `Bearer ${TOKEN.slice(0, -1)}`],
    ['the real token plus a suffix', `Bearer ${TOKEN}x`],
    ['Basic auth carrying the token', `Basic ${TOKEN}`],
  ])('rejects %s with 401 and never runs the tool', async (_label, auth) => {
    const res = await post(CALL_TOOL, auth);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(wpCalls).toEqual([]);
  });

  it('accepts the Bearer scheme case-insensitively (RFC 7235), so a client sending "bearer" is not locked out', async () => {
    const res = await post(INIT, `bearer ${TOKEN}`);
    expect(res.status).toBe(200);
  });

  it('refuses to start with no token or a short one, instead of serving unauthenticated', async () => {
    const { createHttpServer } = await import('../src/http.js');
    expect(() => createHttpServer({ authToken: '' })).toThrow(/MCP_WP_AUTH_TOKEN/);
    expect(() => createHttpServer({ authToken: 'short' })).toThrow(/MCP_WP_AUTH_TOKEN/);
  });
});

describe('HTTP transport MCP traffic', () => {
  it('serves initialize, and a second initialize too (bug: one shared server instance throws "already connected")', async () => {
    for (let i = 0; i < 2; i++) {
      const res = await post(INIT);
      expect(res.status).toBe(200);
      const msg = await rpcResult(res);
      expect(msg.result.serverInfo.name).toBe('wordpress');
    }
  });

  it('lists the registered tools with their real input schemas (bug: HTTP path publishing a different/empty tool set)', async () => {
    const { allTools } = await import('../src/tools/index.js');
    const res = await post(rpc('tools/list', {}, 3));
    expect(res.status).toBe(200);
    const msg = await rpcResult(res);
    const names = msg.result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual(allTools.map((t) => t.name).sort());
    const listContent = msg.result.tools.find((t: any) => t.name === 'list_content');
    expect(Object.keys(listContent.inputSchema.properties)).toContain('content_type');
  });

  it('runs a tool call through to the WordPress layer', async () => {
    const res = await post(rpc('tools/call', { name: 'list_content', arguments: { content_type: 'post' } }, 4));
    expect(res.status).toBe(200);
    const msg = await rpcResult(res);
    expect(msg.result.isError).toBeFalsy();
    expect(wpCalls.some((c) => c.method === 'GET' && c.endpoint.startsWith('posts'))).toBe(true);
  });

  it('answers 405 to GET /mcp, since stateless mode has no server-to-client stream', async () => {
    const res = await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'text/event-stream' } });
    expect(res.status).toBe(405);
  });

  it('rejects an oversized body with 413 rather than buffering it', async () => {
    const res = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(100 * 1024) } }));
    expect(res.status).toBe(413);
  });

  it('answers malformed JSON with a JSON-RPC parse error, not a 500', async () => {
    const res = await post('{not json');
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe(-32700);
  });

  it('serves /healthz without auth, for the kubelet probe', async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
  });

  it('404s other paths', async () => {
    const res = await fetch(`${base}/`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(404);
  });
});

// Raw socket: fetch() refuses to send a malformed request target.
function rawRequest(port: number, requestLine: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(`${requestLine}\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let data = '';
    socket.on('data', (chunk) => (data += chunk));
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
}

describe('HTTP transport hardening (review round 1)', () => {
  it('answers an unparseable request target with 400 and stays up (bug: `GET //[` threw in the handler and exited the process, unauthenticated)', async () => {
    const port = (server.address() as AddressInfo).port;
    const response = await rawRequest(port, 'GET //[ HTTP/1.1');
    expect(response).toMatch(/^HTTP\/1\.1 400/);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });

  it('rejects a JSON-RPC batch over the cap (bug: 2000 tools/list in one 111 KB body produced a 79 MB response)', async () => {
    const { MAX_BATCH_SIZE } = await import('../src/http.js');
    const batch = Array.from({ length: MAX_BATCH_SIZE + 1 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'tools/list', params: {} }));
    const res = await post(JSON.stringify(batch));
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/Batch too large/);
  });

  it('accepts a token configured with a trailing newline (bug: secret files ending in \\n gave permanent 401s)', async () => {
    const { isAuthorized, validateAuthToken } = await import('../src/http.js');
    expect(isAuthorized(`Bearer ${TOKEN}`, `${TOKEN}\n`)).toBe(true);
    expect(validateAuthToken(`${TOKEN}\n`)).toBe(TOKEN);
    // 31 real characters padded with whitespace must still be too short.
    expect(() => validateAuthToken(`${'x'.repeat(31)}\n\n`)).toThrow(/MCP_WP_AUTH_TOKEN/);
  });

  it('serves /mcp/ with a trailing slash, still behind auth', async () => {
    const noAuth = await fetch(`${base}/mcp/`, { method: 'POST', headers: MCP_HEADERS, body: INIT });
    expect(noAuth.status).toBe(401);
    const ok = await fetch(`${base}/mcp/`, { method: 'POST', headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOKEN}` }, body: INIT });
    expect(ok.status).toBe(200);
  });
});

describe('create_media file_path over HTTP (bug: remote caller reads /proc/self/environ and uploads the secrets)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('refuses file_path when MCP_WP_TRANSPORT=http, before touching the filesystem or WordPress', async () => {
    process.env.MCP_WP_TRANSPORT = 'http';
    delete process.env.MCP_WP_ALLOW_LOCAL_FILES;
    const { mediaHandlers } = await import('../src/tools/media.js');
    const result: any = await (mediaHandlers as any).create_media({ file_path: '/proc/self/environ' });
    expect(result.toolResult.isError).toBe(true);
    expect(result.toolResult.content[0].text).toMatch(/file_path uploads are disabled/);
    expect(wpCalls).toEqual([]);
  });

  it('still allows file_path over stdio (the local-desktop use case it exists for)', async () => {
    delete process.env.MCP_WP_TRANSPORT;
    const { mediaHandlers } = await import('../src/tools/media.js');
    const result: any = await (mediaHandlers as any).create_media({ file_path: '/definitely/not/here.png' });
    // Reaches the filesystem check: proves the gate did not fire.
    expect(result.toolResult.content[0].text).toMatch(/File not found/);
  });
});
