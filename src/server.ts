#!/usr/bin/env node
// src/server.ts
import * as dotenv from 'dotenv';
dotenv.config(); // Load environment variables from .env first

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { allTools } from './tools/index.js';
import { createMcpServer } from './create-server.js';

async function main() {
    const { logToFile } = await import('./wordpress.js');
    
    // Log startup info to stderr (MCP protocol uses stdout)
    logToFile('Starting WordPress MCP server...', 'info');
    logToFile(`Node version: ${process.version}`, 'info');
    logToFile(`Working directory: ${process.cwd()}`, 'info');

    try {
        const transportMode = (process.env.MCP_TRANSPORT || 'stdio').toLowerCase();

        logToFile('Initializing WordPress client...');
        const { initWordPress } = await import('./wordpress.js');
        try {
            await initWordPress();
            logToFile('WordPress client initialized successfully.');
        } catch (error) {
            // A long-lived HTTP service must not crash-loop because a site is
            // briefly unreachable at boot: clients are created lazily and a
            // failed connection is retried on the next tool call. Bad config
            // (no sites, unknown default) is still fatal.
            const message = error instanceof Error ? error.message : String(error);
            if (transportMode !== 'http' || !message.startsWith('Failed to connect')) throw error;
            logToFile(`WordPress not reachable at startup, continuing (will retry per request): ${message}`, 'error');
        }

        logToFile('Setting up server transport...');
        if (transportMode === 'http') {
            const { startHttpServer, MCP_PATH } = await import('./http.js');
            const port = Number(process.env.PORT || 8080);
            const host = process.env.HOST || '0.0.0.0';
            await startHttpServer({ port, host, authToken: process.env.MCP_AUTH_TOKEN || '' });
            logToFile(`WordPress MCP Server listening on http://${host}:${port}${MCP_PATH}`, 'info');
        } else if (transportMode === 'stdio') {
            const transport = new StdioServerTransport();
            await createMcpServer().connect(transport);
            logToFile('WordPress MCP Server running on stdio');
        } else {
            throw new Error(`Unknown MCP_TRANSPORT '${process.env.MCP_TRANSPORT}' (expected 'stdio' or 'http')`);
        }
        logToFile(`Registered ${allTools.length} tools`);
    } catch (error: any) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : undefined;
        // 'error' level: the default log level is error, so at the default
        // 'debug' level the reason for exiting was silently swallowed.
        logToFile(`Failed to initialize server: ${errorMessage}`, 'error');
        if (errorStack) {
            logToFile(`Stack trace: ${errorStack}`, 'error');
        }
        process.exit(1);
    }
}

// Handle process signals and errors
// IMPORTANT: MCP uses stdout for JSON-RPC — never use console.log here
process.on('SIGTERM', () => {
    process.stderr.write('[SHUTDOWN] Received SIGTERM, shutting down...\n');
    process.exit(0);
});
process.on('SIGINT', () => {
    process.stderr.write('[SHUTDOWN] Received SIGINT, shutting down...\n');
    process.exit(0);
});
process.on('uncaughtException', (error) => {
    process.stderr.write(`[FATAL] Uncaught exception: ${error instanceof Error ? error.stack || error.message : error}\n`);
    process.exit(1);
});
// Do NOT exit on unhandled rejections: a stray promise rejection (e.g. a
// background axios call outside a handler's try/catch) is not worth killing
// the whole server over — that surfaces in clients as the server abruptly
// disconnecting. Log it loudly instead.
process.on('unhandledRejection', (reason) => {
    process.stderr.write(`[ERROR] Unhandled rejection (server continuing): ${reason instanceof Error ? reason.stack || reason.message : reason}\n`);
});
// Always leave a trace of WHY the process is exiting, so client-side
// "transport closed unexpectedly" messages can be correlated with a cause.
process.on('exit', (code) => {
    process.stderr.write(`[SHUTDOWN] Process exiting with code ${code}\n`);
});

main().catch((error) => {
    process.stderr.write(`[FATAL] Startup error: ${error}\n`);
    process.exit(1);
});