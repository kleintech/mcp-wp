// src/http.ts
//
// Streamable HTTP transport, for running the server as a long-lived network
// service (e.g. in a container) instead of as a stdio child of a desktop client.
//
// Stateless: every POST /mcp gets a fresh McpServer + transport pair, so a pod
// restart or a second replica never strands a client's session.
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from './create-server.js';
import { logToFile } from './wordpress.js';

export const MCP_PATH = '/mcp';
export const HEALTH_PATH = '/healthz';

// Tool arguments are JSON (content bodies, not file uploads: file_path is
// disabled over HTTP and source_url downloads happen server-side under their
// own cap), so a few MB is generous.
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

// JSON-RPC batches fan out: 2000 tools/list calls in a 111 KB body produced a
// 79 MB response. No real client batches more than a handful.
export const MAX_BATCH_SIZE = 20;

export interface HttpServerOptions {
    /** Shared secret every MCP request must present as `Authorization: Bearer <token>`. */
    authToken: string;
    maxBodyBytes?: number;
}

/** Minimum token length: short enough to type, long enough not to be guessable. */
export const MIN_TOKEN_LENGTH = 32;

function digest(value: string): Buffer {
    return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Constant-time bearer check. Hashing both sides first makes the comparison
 * length-independent, so timing leaks neither the token nor its length.
 */
export function isAuthorized(header: string | undefined, expectedToken: string): boolean {
    if (!header) return false;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) return false;
    return timingSafeEqual(digest(match[1].trim()), digest(expectedToken.trim()));
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
}

function jsonRpcError(res: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}) {
    sendJson(res, status, { jsonrpc: '2.0', error: { code, message }, id: null }, headers);
}

class BodyTooLargeError extends Error {}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
            reject(new BodyTooLargeError());
            return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        req.on('data', (chunk: Buffer) => {
            if (settled) return;
            size += chunk.length;
            if (size > maxBytes) {
                settled = true;
                reject(new BodyTooLargeError());
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (settled) return;
            settled = true;
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch (error) {
                reject(error);
            }
        });
        req.on('error', (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        });
    });
}

async function handleMcpPost(req: IncomingMessage, res: ServerResponse, maxBodyBytes: number) {
    let body: unknown;
    try {
        body = await readJsonBody(req, maxBodyBytes);
    } catch (error) {
        if (error instanceof BodyTooLargeError) {
            // Close the connection: the rest of an oversized body is not worth reading.
            jsonRpcError(res, 413, -32600, 'Request body too large', { Connection: 'close' });
            req.resume();
            return;
        }
        jsonRpcError(res, 400, -32700, 'Parse error: request body is not valid JSON');
        return;
    }
    if (Array.isArray(body) && body.length > MAX_BATCH_SIZE) {
        jsonRpcError(res, 400, -32600, `Batch too large: at most ${MAX_BATCH_SIZE} messages per request`);
        return;
    }

    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
        transport.close().catch(() => undefined);
        server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
}

/** Throws unless the token is usable. Trimmed: a secret file ending in a newline must still match. */
export function validateAuthToken(token: string | undefined): string {
    const trimmed = (token ?? '').trim();
    if (trimmed.length < MIN_TOKEN_LENGTH) {
        throw new Error(`MCP_WP_AUTH_TOKEN must be set to at least ${MIN_TOKEN_LENGTH} characters in HTTP mode`);
    }
    return trimmed;
}

export function createHttpServer(options: HttpServerOptions): Server {
    const authToken = validateAuthToken(options.authToken);
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

    return createServer((req, res) => {
        // Everything synchronous is inside this try: a throw here would be an
        // uncaughtException, which exits the process. `GET //[` alone used to
        // do that, before authentication.
        try {
            route(req, res, authToken, maxBodyBytes);
        } catch (error) {
            logToFile(`MCP HTTP handler error: ${error instanceof Error ? error.message : error}`, 'error');
            sendJson(res, 400, { error: 'Bad request' });
            req.resume();
        }
    });
}

function route(req: IncomingMessage, res: ServerResponse, authToken: string, maxBodyBytes: number) {
        let url: URL;
        try {
            url = new URL(req.url ?? '/', 'http://localhost');
        } catch {
            sendJson(res, 400, { error: 'Bad request' });
            req.resume();
            return;
        }

        if (url.pathname === HEALTH_PATH) {
            // Liveness only: deliberately does not call WordPress, so a site
            // outage does not get the pod restarted in a loop.
            sendJson(res, 200, { status: 'ok' });
            return;
        }

        // Accept a trailing slash: easy to paste into a connector URL.
        if (url.pathname !== MCP_PATH && url.pathname !== `${MCP_PATH}/`) {
            sendJson(res, 404, { error: 'Not found' });
            return;
        }

        if (!isAuthorized(req.headers.authorization, authToken)) {
            jsonRpcError(res, 401, -32001, 'Unauthorized', { 'WWW-Authenticate': 'Bearer' });
            req.resume();
            return;
        }

        if (req.method !== 'POST') {
            // Stateless mode has no server-initiated stream (GET) and no session to end (DELETE).
            jsonRpcError(res, 405, -32000, 'Method not allowed', { Allow: 'POST' });
            req.resume();
            return;
        }

        handleMcpPost(req, res, maxBodyBytes).catch((error) => {
            logToFile(`MCP HTTP request failed: ${error instanceof Error ? error.stack || error.message : error}`, 'error');
            jsonRpcError(res, 500, -32603, 'Internal server error');
        });
}

export function startHttpServer(options: HttpServerOptions & { port: number; host: string }): Promise<Server> {
    const server = createHttpServer(options);
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, options.host, () => {
            server.off('error', reject);
            resolve(server);
        });
    });
}
