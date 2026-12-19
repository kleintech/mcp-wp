// src/create-server.ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { allTools, toolHandlers } from './tools/index.js';
import { z } from 'zod';

/**
 * Build an MCP server with every WordPress tool registered.
 *
 * A factory rather than a module-level singleton because the HTTP transport
 * runs stateless: each request gets its own server + transport pair, and an
 * McpServer can only be connected to one transport at a time.
 */
export function createMcpServer(): McpServer {
    // capabilities.tools must be the capability flags object, NOT a map of tool
    // definitions — server.tool() registration below handles tool advertisement.
    // Stuffing tool objects here serialized their zod schemas into every
    // initialize response (~65KB of internals per connection).
    const server = new McpServer({
        name: "wordpress",
        version: "0.0.1"
    }, {
        capabilities: {
            tools: {}
        }
    });

    // Register each tool from our tools list with its corresponding handler
    for (const tool of allTools) {
        const handler = toolHandlers[tool.name as keyof typeof toolHandlers];
        if (!handler) continue;

        const wrappedHandler = async (args: any) => {
            // The handler functions are already typed with their specific parameter types
            const result = await handler(args);
            return {
                content: result.toolResult.content.map((item: { type: string; text: string }) => ({
                    ...item,
                    type: "text" as const
                })),
                isError: result.toolResult.isError
            };
        };

        // Tool modules define inputSchema.properties as zod shapes (see CLAUDE.md);
        // passing raw JSON Schema here collapses the published schema to {}.
        const rawShape = tool.inputSchema.properties as z.ZodRawShape;
        // Cast bypasses TS2589: server.tool's generic resolves ShapeOutput<Args>
        // against the SDK's z3|z4 union schema type, exploding instantiation depth.
        (server.tool as (name: string, description: string, schema: z.ZodRawShape, cb: typeof wrappedHandler) => unknown)(
            tool.name, tool.description ?? '', rawShape, wrappedHandler
        );
    }

    return server;
}
