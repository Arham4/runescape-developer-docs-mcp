import type { Request, Response } from 'express';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { DocsStore } from '../docs/store.js';
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from '../server.js';

export interface HttpTransportOptions {
  host: string;
  port: number;
  allowedHosts?: string[];
}

export async function startHttpServer(
  store: DocsStore,
  options: HttpTransportOptions,
): Promise<() => Promise<void>> {
  await store.init();

  const app = createMcpExpressApp({
    host: options.host,
    allowedHosts: options.allowedHosts,
  });

  app.get('/health', (_req: Request, res: Response) => {
    const stats = store.getStats();
    res.json({
      status: 'ok',
      server: SERVER_NAME,
      version: SERVER_VERSION,
      totalPages: stats.totalPages,
      namespaces: stats.namespaces,
    });
  });

  app.post('/mcp', async (req: Request, res: Response) => {
    const server = createMcpServer(store);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      process.stderr.write(
        `[http] MCP request error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
      );
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed in stateless mode.' },
      id: null,
    });
  };
  app.get('/mcp', methodNotAllowed);
  app.delete('/mcp', methodNotAllowed);

  const httpServer = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
    const srv = app.listen(options.port, options.host, () => resolve(srv));
    srv.on('error', reject);
  });

  process.stderr.write(
    `[${SERVER_NAME}] Streamable HTTP listening on http://${options.host}:${options.port}/mcp (health: /health)\n`,
  );

  return async () => {
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  };
}
