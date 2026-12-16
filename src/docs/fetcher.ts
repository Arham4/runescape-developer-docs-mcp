import {
  DocPage,
  DocSource,
  NamespaceSyncStats,
  SearchJsonResponse,
} from '../types.js';
import { DiscoveredPageMeta } from './adapters/types.js';
import { normalizeDocPath } from './sources.js';

const USER_AGENT = 'runescape-developer-docs-mcp/1.0 (+https://github.com/Arham4/runescape-developer-docs-mcp)';
const DEFAULT_CONCURRENCY = 16;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 2;

export interface FetchSyncOptions {
  force?: boolean;
  concurrency?: number;
  existingPages?: Map<string, DocPage>;
  existingSearchEtag?: string;
  existingSearchLastModified?: string;
}

export interface FetchSyncResult {
  pages: DocPage[];
  searchJsonEtag?: string;
  searchJsonLastModified?: string;
  stats: NamespaceSyncStats;
}

async function fetchWithRetry(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
          ...headers,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
        const delayMs = 200 * 2 ** attempt + Math.floor(Math.random() * 120);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRIES) {
        const delayMs = 200 * 2 ** attempt + Math.floor(Math.random() * 120);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  const runWorker = async () => {
    while (true) {
      const current = nextIdx++;
      if (current >= items.length) break;
      results[current] = await worker(items[current]!, current);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function discoverSourcePages(
  source: DocSource,
  options: {
    force?: boolean;
    etag?: string;
    lastModified?: string;
  } = {},
): Promise<{
  notModified: boolean;
  etag?: string;
  lastModified?: string;
  pages: DiscoveredPageMeta[];
}> {
  const discovered = new Map<string, DiscoveredPageMeta>();
  let etag: string | undefined;
  let lastModified: string | undefined;

  if (source.searchJsonPath) {
    const searchUrl = new URL(source.searchJsonPath, source.baseUrl).href;
    const condHeaders: Record<string, string> = {};
    if (!options.force) {
      if (options.etag) condHeaders['if-none-match'] = options.etag;
      if (options.lastModified) condHeaders['if-modified-since'] = options.lastModified;
    }

    const res = await fetchWithRetry(searchUrl, condHeaders);
    if (res.status === 304) {
      return {
        notModified: true,
        etag: res.headers.get('etag') ?? options.etag,
        lastModified: res.headers.get('last-modified') ?? options.lastModified,
        pages: [],
      };
    }

    if (res.ok) {
      etag = res.headers.get('etag') ?? undefined;
      lastModified = res.headers.get('last-modified') ?? undefined;
      const json = (await res.json()) as SearchJsonResponse;
      for (const item of json.items ?? []) {
        const rawLoc = (item.location ?? '').split('#')[0] ?? '';
        if (!rawLoc) continue;
        const pagePath = normalizeDocPath(rawLoc, source);
        const existing = discovered.get(pagePath);
        if (!existing || item.level === 1) {
          discovered.set(pagePath, {
            path: pagePath,
            navPath: item.path && item.path.length > 0 ? item.path : existing?.navPath,
          });
        }
      }
    }
  }

  // Fallback / cross-check via getting-started.html or index.html sidebar links
  if (discovered.size === 0 || options.force) {
    const { getDocAdapter } = await import('./converter.js');
    const adapter = getDocAdapter(source.adapter);
    const seedPath = discovered.has('getting-started.html') ? 'getting-started.html' : 'index.html';
    const seedUrl = new URL(seedPath, source.baseUrl).href;
    try {
      const seedRes = await fetchWithRetry(seedUrl);
      if (seedRes.ok) {
        const html = await seedRes.text();
        const links = adapter.extractLinks(html, source, seedPath);
        for (const linkPath of links) {
          if (!discovered.has(linkPath)) {
            discovered.set(linkPath, { path: linkPath });
          }
        }
      }
    } catch {
      // ignore seed failure if search.json succeeded
    }
  }

  return {
    notModified: false,
    etag,
    lastModified,
    pages: Array.from(discovered.values()),
  };
}

export async function fetchSinglePage(
  source: DocSource,
  pagePath: string,
  options: {
    navPath?: string[];
    existing?: DocPage;
    force?: boolean;
  } = {},
): Promise<{ page: DocPage; notModified: boolean }> {
  const normalized = normalizeDocPath(pagePath, source);
  const url = `${source.baseUrl}${normalized}`;
  const headers: Record<string, string> = {};
  if (!options.force && options.existing) {
    if (options.existing.etag) headers['if-none-match'] = options.existing.etag;
    if (options.existing.lastModified) headers['if-modified-since'] = options.existing.lastModified;
  }

  const res = await fetchWithRetry(url, headers);
  if (res.status === 304 && options.existing) {
    return {
      page: {
        ...options.existing,
        navPath:
          options.navPath && options.navPath.length > 0
            ? options.navPath
            : options.existing.navPath,
      },
      notModified: true,
    };
  }

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} fetching ${url}`);
  }

  const html = await res.text();
  const { getDocAdapter } = await import('./converter.js');
  const adapter = getDocAdapter(source.adapter);
  const page = adapter.parsePage({
    html,
    source,
    path: normalized,
    navPath: options.navPath ?? options.existing?.navPath,
    etag: res.headers.get('etag') ?? undefined,
    lastModified: res.headers.get('last-modified') ?? undefined,
    fetchedAt: new Date().toISOString(),
  });

  return { page, notModified: false };
}

export async function syncSource(
  source: DocSource,
  options: FetchSyncOptions = {},
): Promise<FetchSyncResult> {
  const startedAt = performance.now();
  const existingPages = options.existingPages ?? new Map<string, DocPage>();

  const discovery = await discoverSourcePages(source, {
    force: options.force,
    etag: options.existingSearchEtag,
    lastModified: options.existingSearchLastModified,
  });

  if (discovery.notModified && existingPages.size > 0) {
    const pages = Array.from(existingPages.values());
    return {
      pages,
      searchJsonEtag: discovery.etag,
      searchJsonLastModified: discovery.lastModified,
      stats: {
        namespace: source.id,
        pagesTotal: pages.length,
        pagesUpdated: 0,
        pagesUnchanged: pages.length,
        pagesFailed: 0,
        notModified: true,
        durationMs: Math.round(performance.now() - startedAt),
        syncedAt: new Date().toISOString(),
        source: 'remote',
      },
    };
  }

  let pagesUpdated = 0;
  let pagesUnchanged = 0;
  let pagesFailed = 0;

  const syncedPages = new Map<string, DocPage>();
  await mapWithConcurrency(
    discovery.pages,
    options.concurrency ?? DEFAULT_CONCURRENCY,
    async (meta) => {
      const existing = existingPages.get(meta.path);
      try {
        const { page, notModified } = await fetchSinglePage(source, meta.path, {
          navPath: meta.navPath,
          existing,
          force: options.force,
        });
        if (notModified || (existing && existing.contentHash === page.contentHash)) {
          pagesUnchanged++;
        } else {
          pagesUpdated++;
        }
        syncedPages.set(page.path, page);
      } catch (err) {
        pagesFailed++;
        if (existing) {
          syncedPages.set(existing.path, existing);
        } else {
          process.stderr.write(
            `[sync:${source.id}] Failed to fetch ${meta.path}: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    },
  );

  const pages = Array.from(syncedPages.values()).sort((a, b) => a.path.localeCompare(b.path));
  return {
    pages,
    searchJsonEtag: discovery.etag,
    searchJsonLastModified: discovery.lastModified,
    stats: {
      namespace: source.id,
      pagesTotal: pages.length,
      pagesUpdated,
      pagesUnchanged,
      pagesFailed,
      notModified: false,
      durationMs: Math.round(performance.now() - startedAt),
      syncedAt: new Date().toISOString(),
      source: 'remote',
    },
  };
}
