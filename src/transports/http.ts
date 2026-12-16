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
  rateLimitHourlyMax?: number;
  maxConcurrent?: number;
  publicReadOnly?: boolean;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const MAX_TRACKED_IPS = 10_000;
const HOURLY_WINDOW_MS = 3_600_000;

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

function consumeBucket(
  buckets: Map<string, RateBucket>,
  ip: string,
  maxRequests: number,
  windowMs: number,
  now: number,
): { allowed: boolean; remaining: number; resetSeconds: number } {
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
  return { allowed: bucket.count <= maxRequests, remaining, resetSeconds };
}

/**
 * Lightweight per-IP burst + optional hourly rate limiter for public evaluation endpoints.
 * Disabled unless `maxRequests > 0` or `hourlyMax > 0`, and never throttles direct loopback requests.
 */
export function createIpRateLimiter(options: {
  maxRequests: number;
  windowMs: number;
  hourlyMax?: number;
  trustProxy: boolean;
}) {
  const shortBuckets = new Map<string, RateBucket>();
  const hourlyBuckets = new Map<string, RateBucket>();
  const { maxRequests, windowMs, hourlyMax = 0, trustProxy } = options;

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of shortBuckets.entries()) {
      if (bucket.resetAt <= now) shortBuckets.delete(key);
    }
    for (const [key, bucket] of hourlyBuckets.entries()) {
      if (bucket.resetAt <= now) hourlyBuckets.delete(key);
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
      let shortResult = { allowed: true, remaining: maxRequests, resetSeconds: 1 };
      if (maxRequests > 0) {
        shortResult = consumeBucket(shortBuckets, ip, maxRequests, windowMs, now);
        res.setHeader('RateLimit-Limit', String(maxRequests));
        res.setHeader('RateLimit-Remaining', String(shortResult.remaining));
        res.setHeader('RateLimit-Reset', String(shortResult.resetSeconds));
      }

      let hourlyResult = { allowed: true, remaining: hourlyMax, resetSeconds: 1 };
      if (hourlyMax > 0) {
        hourlyResult = consumeBucket(hourlyBuckets, ip, hourlyMax, HOURLY_WINDOW_MS, now);
      }

      if (!shortResult.allowed || !hourlyResult.allowed) {
        const retryAfter = !hourlyResult.allowed
          ? hourlyResult.resetSeconds
          : shortResult.resetSeconds;
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message:
              'Evaluation rate limit exceeded. This public endpoint is strictly for quick evaluation; run locally via Docker or npx for unrestricted usage.',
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
  const rateLimitHourlyMax = options.rateLimitHourlyMax ?? 0;
  const maxConcurrent = options.maxConcurrent ?? 0;
  const hasRateLimiter = rateLimitMax > 0 || rateLimitHourlyMax > 0;

  const limiter = hasRateLimiter
    ? createIpRateLimiter({
        maxRequests: rateLimitMax,
        windowMs: rateLimitWindowMs,
        hourlyMax: rateLimitHourlyMax,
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
      rateLimited: hasRateLimiter,
      totalPages: stats.totalPages,
      namespaces: stats.namespaces,
    });
  });

  let inFlight = 0;

  const handleMcpPost = async (req: Request, res: Response) => {
    if (maxConcurrent > 0 && inFlight >= maxConcurrent) {
      res.setHeader('Retry-After', '2');
      res.status(503).json({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message:
            'Public evaluation instance is currently at capacity. Please retry shortly or run locally via Docker or npx.',
        },
        id: null,
      });
      return;
    }

    inFlight++;
    const server = createMcpServer(store, { publicReadOnly: options.publicReadOnly });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inFlight = Math.max(0, inFlight - 1);
      void transport.close();
      void server.close();
    };
    res.on('close', release);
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
      release();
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
    `[${SERVER_NAME}] Streamable HTTP listening on http://${options.host}:${options.port}/mcp (health: /health${hasRateLimiter ? `, rateLimit=${rateLimitMax}/${Math.round(rateLimitWindowMs / 1000)}s${rateLimitHourlyMax > 0 ? ` + ${rateLimitHourlyMax}/hr` : ''}` : ''}${maxConcurrent > 0 ? `, maxConcurrent=${maxConcurrent}` : ''}${options.publicReadOnly ? ', publicReadOnly' : ''})\n`,
  );

  return async () => {
    limiter?.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  };
}
