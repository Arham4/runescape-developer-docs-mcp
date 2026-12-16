import type { NextFunction, Request, Response } from 'express';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { DocsStore } from '../docs/store.js';
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from '../server.js';

export interface HttpTransportOptions {
  host: string;
  port: number;
  allowedHosts?: string[];
  trustProxy?: boolean | number | string;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  publicReadOnly?: boolean;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const MAX_TRACKED_IPS = 10_000;

export function extractClientIp(req: Request, trustProxy: boolean): string {
  if (trustProxy) {
    const cfIp = req.header('cf-connecting-ip')?.trim();
    if (cfIp) return cfIp;
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

export function isLoopbackIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    normalized === 'localhost'
  );
}

/**
 * Lightweight fixed-window per-IP rate limiter for public hosted HTTP deployments.
 * Disabled unless `maxRequests > 0`, and never throttles direct loopback requests.
 */
export function createIpRateLimiter(options: {
  maxRequests: number;
  windowMs: number;
  trustProxy: boolean;
}) {
  const buckets = new Map<string, RateBucket>();
  const { maxRequests, windowMs, trustProxy } = options;

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAt <= now) {
        buckets.delete(key);
      }
    }
  }, Math.max(10_000, windowMs));
  cleanup.unref();

  return {
    middleware: (req: Request, res: Response, next: NextFunction): void => {
      const ip = extractClientIp(req, trustProxy);
      if (isLoopbackIp(ip)) {
        next();
        return;
      }

      const now = Date.now();
      let bucket = buckets.get(ip);

      if (!bucket || bucket.resetAt <= now) {
        if (!bucket && buckets.size >= MAX_TRACKED_IPS) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey) buckets.delete(oldestKey);
        }
        bucket = { count: 0, resetAt: now + windowMs };
        buckets.set(ip, bucket);
      }

      bucket.count++;
      const remaining = Math.max(0, maxRequests - bucket.count);
      const resetSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));

      res.setHeader('RateLimit-Limit', String(maxRequests));
      res.setHeader('RateLimit-Remaining', String(remaining));
      res.setHeader('RateLimit-Reset', String(resetSeconds));

      if (bucket.count > maxRequests) {
        res.setHeader('Retry-After', String(resetSeconds));
        res.status(429).json({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message:
              'Rate limit exceeded. This hosted instance has limited capacity; run locally via Docker or npx for unlimited usage.',
          },
          id: null,
        });
        return;
      }

      next();
    },
    close: () => clearInterval(cleanup),
  };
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

  const trustProxyEnabled = Boolean(options.trustProxy);
  if (options.trustProxy !== undefined && options.trustProxy !== false) {
    app.set('trust proxy', options.trustProxy);
  }

  const rateLimitMax = options.rateLimitMax ?? 0;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 60_000;
  const limiter =
    rateLimitMax > 0
      ? createIpRateLimiter({
          maxRequests: rateLimitMax,
          windowMs: rateLimitWindowMs,
          trustProxy: trustProxyEnabled,
        })
      : null;

  app.get('/health', (_req: Request, res: Response) => {
    const stats = store.getStats();
    res.json({
      status: 'ok',
      server: SERVER_NAME,
      version: SERVER_VERSION,
      publicReadOnly: Boolean(options.publicReadOnly),
      rateLimited: rateLimitMax > 0,
      totalPages: stats.totalPages,
      namespaces: stats.namespaces,
    });
  });

  const handleMcpPost = async (req: Request, res: Response) => {
    const server = createMcpServer(store, { publicReadOnly: options.publicReadOnly });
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
  };

  if (limiter) {
    app.post('/mcp', limiter.middleware, handleMcpPost);
  } else {
    app.post('/mcp', handleMcpPost);
  }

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
    `[${SERVER_NAME}] Streamable HTTP listening on http://${options.host}:${options.port}/mcp (health: /health${rateLimitMax > 0 ? `, rateLimit=${rateLimitMax}/${Math.round(rateLimitWindowMs / 1000)}s` : ''}${options.publicReadOnly ? ', publicReadOnly' : ''})\n`,
  );

  return async () => {
    limiter?.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  };
}
