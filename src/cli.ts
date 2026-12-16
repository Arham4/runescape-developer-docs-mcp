#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DocsStore } from './docs/store.js';
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from './server.js';

function printHelp(): void {
  console.log(`${SERVER_NAME} v${SERVER_VERSION}

Usage:
  runescape-developer-docs-mcp [options]
  runescape-developer-docs-mcp <command> [args]

Server Options:
  --transport <stdio|http>   MCP transport mode (default: stdio, or $MCP_TRANSPORT)
  --http                     Shorthand for --transport http
  --host <addr>              HTTP bind host (default: 127.0.0.1, or $HOST)
  --port <num>               HTTP listen port (default: 3000, or $PORT)
  -h, --help                 Show this help message
  -v, --version              Show version number

Direct CLI Commands:
  list [category]            List documentation pages (optional category filter)
  search <query>             Search documentation and print top hits
  get <path> [--section id]  Print clean Markdown for a page or section
  lookup <symbol>            Lookup an API symbol (e.g. Player.GetRunEnergy)
  sync [--force]             Refresh cached documentation from upstream

Environment Variables:
  MCP_TRANSPORT                      "stdio" (default) or "http"
  HOST / PORT                        HTTP server bind address & port
  MCP_ALLOWED_HOSTS                  Comma-separated allowed Host headers for HTTP mode
  MCP_TRUST_PROXY                    Express trust proxy setting (e.g. "1") for reverse proxies
  MCP_RATE_LIMIT_MAX                 Max /mcp requests per window per IP (0 disables, default 0)
  MCP_RATE_LIMIT_WINDOW_MS           Rate-limit window in milliseconds (default 60000)
  MCP_RATE_LIMIT_HOURLY_MAX          Max /mcp requests per hour per IP (0 disables, default 0)
  MCP_MAX_CONCURRENT                 Max concurrent /mcp requests (0 disables, default 0)
  RS_DOCS_PUBLIC_READONLY            "true" disables client-triggered refresh_docs / refresh=true
  RS_DOCS_CACHE_DIR                  Custom writable cache directory
  RS_DOCS_BASE_URL                   Override default "rs" portal base URL
  RS_DOCS_SOURCES                    JSON array of additional/custom DocSource entries
  RS_DOCS_AUTO_REFRESH_TTL_SECONDS   Optional background refresh TTL for long-running servers
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const eq = args.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function runCliCommand(command: string, rest: string[]): Promise<boolean> {
  const store = new DocsStore();
  await store.init();
  const ns = getFlagValue(rest, '--namespace');

  switch (command) {
    case 'list': {
      const category = rest.find((a) => !a.startsWith('-'));
      const pages = store.listPages({ namespace: ns, category });
      for (const p of pages) {
        console.log(`${p.namespace}:${p.path}\t${p.title}\t(${p.sections.length} sections)`);
      }
      return true;
    }
    case 'search': {
      const query = rest.filter((a) => !a.startsWith('-')).join(' ').trim();
      if (!query) {
        console.error('Usage: runescape-developer-docs-mcp search <query>');
        process.exitCode = 1;
        return true;
      }
      const hits = store.search({ query, namespace: ns, limit: 10 });
      for (const h of hits) {
        const target = h.anchor ? `${h.path}#${h.anchor}` : h.path;
        console.log(`[${h.score}] ${target} — ${h.title}${h.sectionTitle ? ` > ${h.sectionTitle}` : ''}`);
        console.log(`    ${h.snippet}`);
      }
      return true;
    }
    case 'get': {
      const target = rest.find((a, idx) => !a.startsWith('-') && rest[idx - 1] !== '--section' && rest[idx - 1] !== '--namespace');
      if (!target) {
        console.error('Usage: runescape-developer-docs-mcp get <path> [--section <id>]');
        process.exitCode = 1;
        return true;
      }
      const section = getFlagValue(rest, '--section');
      const refresh = rest.includes('--refresh');
      const res = await store.getPage(target, { namespace: ns, refresh });
      if (!res.page) {
        console.error(`Page not found: ${target}`);
        if (res.suggestions.length > 0) {
          console.error('Suggestions:', res.suggestions.map((s) => s.path).join(', '));
        }
        process.exitCode = 1;
        return true;
      }
      if (section) {
        const sec = store.findSection(res.page, section);
        if (!sec) {
          console.error(`Section not found: ${section}`);
          process.exitCode = 1;
          return true;
        }
        console.log(store.readSectionMarkdown(res.page, sec, true));
      } else {
        console.log(res.page.markdown);
      }
      return true;
    }
    case 'lookup': {
      const symbol = rest.filter((a) => !a.startsWith('-')).join(' ').trim();
      if (!symbol) {
        console.error('Usage: runescape-developer-docs-mcp lookup <symbol>');
        process.exitCode = 1;
        return true;
      }
      const { hits, suggestions } = store.lookupApi({ symbol, namespace: ns, limit: 5 });
      if (hits.length === 0) {
        console.error(`No match for "${symbol}".${suggestions.length ? ` Closest: ${suggestions.join(', ')}` : ''}`);
        process.exitCode = 1;
        return true;
      }
      for (const h of hits) {
        console.log(`=== ${h.symbol} (${h.path}${h.anchor ? `#${h.anchor}` : ''}) ===`);
        console.log(h.markdown);
        console.log('');
      }
      return true;
    }
    case 'sync': {
      const force = rest.includes('--force');
      const stats = await store.refresh({ namespace: ns, force });
      console.log(JSON.stringify(stats, null, 2));
      return true;
    }
    default:
      return false;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('-h') || args.includes('--help')) {
    printHelp();
    return;
  }
  if (args.includes('-v') || args.includes('--version')) {
    console.log(SERVER_VERSION);
    return;
  }

  const first = args[0];
  if (first && !first.startsWith('-')) {
    const handled = await runCliCommand(first, args.slice(1));
    if (handled) return;
  }

  const transportFlag = args.includes('--http')
    ? 'http'
    : (getFlagValue(args, '--transport') ?? process.env.MCP_TRANSPORT ?? 'stdio').toLowerCase();

  const store = new DocsStore();
  await store.init();

  const publicReadOnly = process.env.RS_DOCS_PUBLIC_READONLY === 'true';

  if (transportFlag === 'http') {
    const host = getFlagValue(args, '--host') ?? process.env.HOST ?? '127.0.0.1';
    const portStr = getFlagValue(args, '--port') ?? process.env.PORT ?? '3000';
    const port = Number.parseInt(portStr, 10);
    if (!Number.isFinite(port) || port <= 0) {
      throw new Error(`Invalid port: ${portStr}`);
    }
    const allowedHostsRaw = process.env.MCP_ALLOWED_HOSTS?.trim();
    const allowedHosts = allowedHostsRaw
      ? allowedHostsRaw.split(',').map((h) => h.trim()).filter(Boolean)
      : undefined;

    const rawTrustProxy = process.env.MCP_TRUST_PROXY?.trim();
    const trustProxy =
      rawTrustProxy === undefined || rawTrustProxy === '' || rawTrustProxy === 'false'
        ? false
        : rawTrustProxy === 'true'
          ? true
          : /^\d+$/.test(rawTrustProxy)
            ? Number.parseInt(rawTrustProxy, 10)
            : rawTrustProxy;

    const rateLimitMax = Number.parseInt(process.env.MCP_RATE_LIMIT_MAX ?? '0', 10);
    const rateLimitWindowMs = Number.parseInt(process.env.MCP_RATE_LIMIT_WINDOW_MS ?? '60000', 10);
    const rateLimitHourlyMax = Number.parseInt(process.env.MCP_RATE_LIMIT_HOURLY_MAX ?? '0', 10);
    const maxConcurrent = Number.parseInt(process.env.MCP_MAX_CONCURRENT ?? '0', 10);

    const { startHttpServer } = await import('./transports/http.js');
    const closeHttp = await startHttpServer(store, {
      host,
      port,
      allowedHosts,
      trustProxy,
      rateLimitMax: Number.isFinite(rateLimitMax) && rateLimitMax > 0 ? rateLimitMax : 0,
      rateLimitWindowMs:
        Number.isFinite(rateLimitWindowMs) && rateLimitWindowMs > 0 ? rateLimitWindowMs : 60_000,
      rateLimitHourlyMax:
        Number.isFinite(rateLimitHourlyMax) && rateLimitHourlyMax > 0 ? rateLimitHourlyMax : 0,
      maxConcurrent: Number.isFinite(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : 0,
      publicReadOnly,
    });

    const shutdown = async () => {
      await closeHttp();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  if (transportFlag !== 'stdio') {
    throw new Error(`Unsupported transport "${transportFlag}". Expected "stdio" or "http".`);
  }

  const server = createMcpServer(store, { publicReadOnly });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `[${SERVER_NAME}] Fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});
