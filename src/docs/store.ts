import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import {
  ApiLookupHit,
  BUNDLE_SCHEMA_VERSION,
  DocPage,
  DocSection,
  DocSource,
  DocsBundle,
  NamespaceSyncStats,
  SearchHit,
  SyncStats,
} from '../types.js';
import { fetchSinglePage, syncSource } from './fetcher.js';
import { DocsSearchIndex, getSectionSlice } from './search.js';
import { getDefaultSource, loadDocSources, normalizeNamespaceId, resolveSourceAndPath } from './sources.js';

const gunzipAsync = promisify(gunzip);
const gzipAsync = promisify(gzip);

export interface DocsStoreOptions {
  sources?: DocSource[];
  bundleDir?: string;
  cacheDir?: string;
  autoRefreshTtlSeconds?: number;
}

interface NamespaceState {
  source: DocSource;
  pages: Map<string, DocPage>;
  bundleGeneratedAt?: string;
  searchJsonEtag?: string;
  searchJsonLastModified?: string;
  loadedFrom: 'cache' | 'bundle' | 'remote' | 'empty';
}

function resolveDefaultBundleDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  // Works from both src/docs/store.ts and dist/docs/store.js
  const candidate1 = path.resolve(path.dirname(currentFile), '../../data');
  if (existsSync(candidate1)) return candidate1;
  const candidate2 = path.resolve(process.cwd(), 'data');
  return candidate2;
}

function resolveDefaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.RS_DOCS_CACHE_DIR?.trim();
  if (override) return path.resolve(override);
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, 'runescape-developer-docs-mcp', 'cache');
  }
  const xdg = env.XDG_CACHE_HOME?.trim();
  if (xdg) {
    return path.join(xdg, 'runescape-developer-docs-mcp');
  }
  return path.join(os.homedir(), '.cache', 'runescape-developer-docs-mcp');
}

async function readBundleFile(filePath: string): Promise<DocsBundle | null> {
  try {
    const raw = await fs.readFile(filePath);
    const jsonBuf = await gunzipAsync(raw);
    const parsed = JSON.parse(jsonBuf.toString('utf8')) as DocsBundle;
    if (
      !parsed ||
      parsed.schemaVersion !== BUNDLE_SCHEMA_VERSION ||
      !Array.isArray(parsed.pages)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function writeBundleFile(filePath: string, bundle: DocsBundle): Promise<boolean> {
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const jsonBuf = Buffer.from(JSON.stringify(bundle), 'utf8');
    const gz = await gzipAsync(jsonBuf, { level: 9 });
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmpPath, gz);
    await fs.rename(tmpPath, filePath);
    return true;
  } catch {
    // Gracefully handle read-only filesystems or restricted containers
    return false;
  }
}

export function sliceWithHeadingBoundary(
  text: string,
  offset: number,
  maxChars: number,
): {
  content: string;
  hasMore: boolean;
  nextOffset?: number;
  totalChars: number;
} {
  const totalChars = text.length;
  const safeOffset = Math.max(0, Math.min(offset, totalChars));
  if (maxChars <= 0 || safeOffset + maxChars >= totalChars) {
    return {
      content: text.slice(safeOffset),
      hasMore: false,
      totalChars,
    };
  }

  let cut = safeOffset + maxChars;
  // Prefer slicing cleanly right before a markdown heading in the last 30% of the window
  const windowStart = safeOffset + Math.floor(maxChars * 0.7);
  const slice = text.slice(windowStart, cut);
  const headingMatch = slice.lastIndexOf('\n## ');
  const altHeadingMatch = headingMatch === -1 ? slice.lastIndexOf('\n### ') : headingMatch;
  const chosenHeading = headingMatch !== -1 ? headingMatch : altHeadingMatch;
  if (chosenHeading !== -1) {
    cut = windowStart + chosenHeading + 1;
  } else {
    // Otherwise avoid splitting mid-line
    const lastNl = text.lastIndexOf('\n', cut);
    if (lastNl > windowStart) {
      cut = lastNl + 1;
    }
  }

  return {
    content: text.slice(safeOffset, cut).trimEnd(),
    hasMore: cut < totalChars,
    nextOffset: cut,
    totalChars,
  };
}

export class DocsStore {
  readonly sources: DocSource[];
  readonly bundleDir: string;
  readonly cacheDir: string;
  readonly autoRefreshTtlMs: number;

  private states = new Map<string, NamespaceState>();
  private index: DocsSearchIndex | null = null;
  private indexDirty = true;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private refreshLocks = new Map<string, Promise<NamespaceSyncStats>>();

  constructor(options: DocsStoreOptions = {}) {
    this.sources = options.sources ?? loadDocSources();
    this.bundleDir = options.bundleDir ?? resolveDefaultBundleDir();
    this.cacheDir = options.cacheDir ?? resolveDefaultCacheDir();
    const ttlSec =
      options.autoRefreshTtlSeconds ??
      Number.parseInt(process.env.RS_DOCS_AUTO_REFRESH_TTL_SECONDS ?? '0', 10);
    this.autoRefreshTtlMs = Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec * 1000 : 0;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      await Promise.all(
        this.sources.map(async (source) => {
          const bundlePath = path.join(this.bundleDir, `${source.id}.json.gz`);
          const cachePath = path.join(this.cacheDir, `${source.id}.json.gz`);

          const [bundleData, cacheData] = await Promise.all([
            readBundleFile(bundlePath),
            readBundleFile(cachePath),
          ]);

          let chosen: DocsBundle | null = null;
          let loadedFrom: NamespaceState['loadedFrom'] = 'empty';

          if (cacheData && bundleData) {
            const cacheTime = Date.parse(cacheData.generatedAt) || 0;
            const bundleTime = Date.parse(bundleData.generatedAt) || 0;
            if (cacheTime >= bundleTime && cacheData.sourceBaseUrl === source.baseUrl) {
              chosen = cacheData;
              loadedFrom = 'cache';
            } else {
              chosen = bundleData;
              loadedFrom = 'bundle';
            }
          } else if (cacheData && cacheData.sourceBaseUrl === source.baseUrl) {
            chosen = cacheData;
            loadedFrom = 'cache';
          } else if (bundleData) {
            chosen = bundleData;
            loadedFrom = 'bundle';
          }

          const pages = new Map<string, DocPage>();
          if (chosen) {
            for (const p of chosen.pages) {
              pages.set(p.path, p);
            }
          }

          this.states.set(source.id, {
            source,
            pages,
            bundleGeneratedAt: chosen?.generatedAt,
            searchJsonEtag: chosen?.searchJsonEtag,
            searchJsonLastModified: chosen?.searchJsonLastModified,
            loadedFrom,
          });
        }),
      );
      this.indexDirty = true;
      this.initialized = true;
    })();

    return this.initPromise;
  }

  private getOrBuildIndex(): DocsSearchIndex {
    if (!this.index || this.indexDirty) {
      const allPages = this.getAllPages();
      if (!this.index) {
        this.index = new DocsSearchIndex(allPages);
      } else {
        this.index.rebuild(allPages);
      }
      this.indexDirty = false;
    }
    return this.index;
  }

  private maybeTriggerBackgroundRefresh(state: NamespaceState): void {
    if (this.autoRefreshTtlMs <= 0) return;
    const generatedAtMs = state.bundleGeneratedAt ? Date.parse(state.bundleGeneratedAt) : 0;
    if (!generatedAtMs || Date.now() - generatedAtMs > this.autoRefreshTtlMs) {
      if (!this.refreshLocks.has(state.source.id)) {
        void this.refreshNamespace(state.source.id, false).catch(() => {
          // Non-blocking background refresh failures are ignored safely
        });
      }
    }
  }

  getSource(namespace?: string): DocSource {
    if (!namespace) return getDefaultSource(this.sources);
    const norm = normalizeNamespaceId(namespace);
    const found = this.states.get(norm)?.source ?? this.sources.find((s) => s.id === norm);
    if (!found) {
      throw new Error(
        `Unknown namespace "${namespace}". Available namespaces: ${this.sources.map((s) => s.id).join(', ')}`,
      );
    }
    return found;
  }

  getAllPages(namespace?: string): DocPage[] {
    if (namespace) {
      const source = this.getSource(namespace);
      const state = this.states.get(source.id);
      return state ? Array.from(state.pages.values()) : [];
    }
    const all: DocPage[] = [];
    for (const state of this.states.values()) {
      for (const page of state.pages.values()) {
        all.push(page);
      }
    }
    return all;
  }

  listPages(options: {
    namespace?: string;
    category?: string;
    prefix?: string;
  } = {}): DocPage[] {
    const categoryFilter = options.category?.trim().toLowerCase().replace(/^\/+|\/+$/g, '');
    const prefixFilter = options.prefix?.trim().toLowerCase().replace(/^\.\//, '');
    return this.getAllPages(options.namespace)
      .filter((p) => {
        if (categoryFilter && !p.category.startsWith(categoryFilter)) return false;
        if (prefixFilter && !p.path.toLowerCase().startsWith(prefixFilter)) return false;
        return true;
      })
      .sort((a, b) => a.namespace.localeCompare(b.namespace) || a.path.localeCompare(b.path));
  }

  async getPage(
    pathOrUrl: string,
    options: {
      namespace?: string;
      refresh?: boolean;
    } = {},
  ): Promise<{
    page?: DocPage;
    resolvedNamespace: string;
    resolvedPath: string;
    resolvedAnchor?: string;
    suggestions: DocPage[];
  }> {
    await this.init();
    const resolved = resolveSourceAndPath(pathOrUrl, this.sources, options.namespace);
    const state = this.states.get(resolved.source.id);
    if (!state) {
      return {
        resolvedNamespace: resolved.source.id,
        resolvedPath: resolved.path,
        resolvedAnchor: resolved.anchor,
        suggestions: [],
      };
    }

    this.maybeTriggerBackgroundRefresh(state);

    let page = state.pages.get(resolved.path);
    if (options.refresh || !page) {
      if (options.refresh || state.loadedFrom === 'empty') {
        try {
          const { page: livePage } = await fetchSinglePage(resolved.source, resolved.path, {
            existing: page,
            force: options.refresh,
          });
          state.pages.set(livePage.path, livePage);
          this.indexDirty = true;
          page = livePage;
        } catch {
          // Fall back to existing or fuzzy suggestions
        }
      }
    }

    if (page) {
      return {
        page,
        resolvedNamespace: resolved.source.id,
        resolvedPath: page.path,
        resolvedAnchor: resolved.anchor,
        suggestions: [],
      };
    }

    const index = this.getOrBuildIndex();
    const suggestions = index.suggestPages(Array.from(state.pages.values()), resolved.path, 5);
    return {
      resolvedNamespace: resolved.source.id,
      resolvedPath: resolved.path,
      resolvedAnchor: resolved.anchor,
      suggestions,
    };
  }

  findSection(page: DocPage, sectionQuery: string): DocSection | undefined {
    const clean = sectionQuery.trim().replace(/^#/, '').toLowerCase();
    if (!clean) return undefined;
    return (
      page.sections.find((s) => s.id.toLowerCase() === clean) ??
      page.sections.find((s) => s.title.toLowerCase() === clean) ??
      page.sections.find(
        (s) => s.id.toLowerCase().includes(clean) || s.title.toLowerCase().includes(clean),
      )
    );
  }

  suggestSections(page: DocPage, sectionQuery: string, limit = 6): DocSection[] {
    return this.getOrBuildIndex().suggestSections(page, sectionQuery, limit);
  }

  readSectionMarkdown(page: DocPage, section: DocSection, includeChildren = true): string {
    return getSectionSlice(page, section, includeChildren);
  }

  search(params: {
    query: string;
    namespace?: string;
    category?: string;
    onlyWithCode?: boolean;
    groupBy?: 'section' | 'page';
    limit?: number;
  }): SearchHit[] {
    const index = this.getOrBuildIndex();
    const ns = params.namespace ? this.getSource(params.namespace).id : undefined;
    const state = ns ? this.states.get(ns) : undefined;
    if (state) this.maybeTriggerBackgroundRefresh(state);
    return index.search({ ...params, namespace: ns });
  }

  lookupApi(params: {
    symbol: string;
    namespace?: string;
    includeExamples?: boolean;
    limit?: number;
  }): { hits: ApiLookupHit[]; suggestions: string[] } {
    const index = this.getOrBuildIndex();
    const ns = params.namespace ? this.getSource(params.namespace).id : undefined;
    return index.lookupApi({ ...params, namespace: ns });
  }

  async refreshNamespace(namespace: string, force = false): Promise<NamespaceSyncStats> {
    await this.init();
    const source = this.getSource(namespace);
    const existingLock = this.refreshLocks.get(source.id);
    if (existingLock) return existingLock;

    const task = (async () => {
      try {
        const state = this.states.get(source.id)!;
        const result = await syncSource(source, {
          force,
          existingPages: state.pages,
          existingSearchEtag: state.searchJsonEtag,
          existingSearchLastModified: state.searchJsonLastModified,
        });

        state.pages = new Map(result.pages.map((p) => [p.path, p]));
        state.bundleGeneratedAt = result.stats.syncedAt;
        state.searchJsonEtag = result.searchJsonEtag;
        state.searchJsonLastModified = result.searchJsonLastModified;
        state.loadedFrom = 'remote';
        this.indexDirty = true;

        if (!result.stats.notModified || !existsSync(path.join(this.cacheDir, `${source.id}.json.gz`))) {
          const bundle: DocsBundle = {
            schemaVersion: BUNDLE_SCHEMA_VERSION,
            namespace: source.id,
            sourceBaseUrl: source.baseUrl,
            generatedAt: result.stats.syncedAt,
            searchJsonEtag: result.searchJsonEtag,
            searchJsonLastModified: result.searchJsonLastModified,
            pages: result.pages,
          };
          await writeBundleFile(path.join(this.cacheDir, `${source.id}.json.gz`), bundle);
        }

        return result.stats;
      } finally {
        this.refreshLocks.delete(source.id);
      }
    })();

    this.refreshLocks.set(source.id, task);
    return task;
  }

  async refresh(options: { namespace?: string; force?: boolean } = {}): Promise<SyncStats> {
    await this.init();
    const startedAt = performance.now();
    const targets = options.namespace
      ? [this.getSource(options.namespace)]
      : this.sources;

    const results = await Promise.all(
      targets.map((src) => this.refreshNamespace(src.id, Boolean(options.force))),
    );

    return {
      pagesTotal: results.reduce((sum, r) => sum + r.pagesTotal, 0),
      pagesUpdated: results.reduce((sum, r) => sum + r.pagesUpdated, 0),
      pagesUnchanged: results.reduce((sum, r) => sum + r.pagesUnchanged, 0),
      pagesFailed: results.reduce((sum, r) => sum + r.pagesFailed, 0),
      notModified: results.every((r) => r.notModified),
      durationMs: Math.round(performance.now() - startedAt),
      syncedAt: new Date().toISOString(),
      namespaces: results,
    };
  }

  async writeBundleToDir(targetDir = this.bundleDir): Promise<
    Array<{ namespace: string; filePath: string; pages: number; bytes: number }>
  > {
    await this.init();
    const written: Array<{ namespace: string; filePath: string; pages: number; bytes: number }> = [];
    for (const source of this.sources) {
      const state = this.states.get(source.id);
      if (!state) continue;
      const pages = Array.from(state.pages.values()).sort((a, b) => a.path.localeCompare(b.path));
      const bundle: DocsBundle = {
        schemaVersion: BUNDLE_SCHEMA_VERSION,
        namespace: source.id,
        sourceBaseUrl: source.baseUrl,
        generatedAt: state.bundleGeneratedAt ?? new Date().toISOString(),
        searchJsonEtag: state.searchJsonEtag,
        searchJsonLastModified: state.searchJsonLastModified,
        pages,
      };
      const filePath = path.join(targetDir, `${source.id}.json.gz`);
      const ok = await writeBundleFile(filePath, bundle);
      if (ok) {
        const stat = await fs.stat(filePath);
        written.push({
          namespace: source.id,
          filePath,
          pages: pages.length,
          bytes: stat.size,
        });
      }
    }
    return written;
  }

  getStats(): {
    namespaces: Array<{
      id: string;
      label: string;
      baseUrl: string;
      default: boolean;
      pages: number;
      loadedFrom: string;
      generatedAt?: string;
    }>;
    totalPages: number;
  } {
    const namespaces = this.sources.map((source) => {
      const state = this.states.get(source.id);
      return {
        id: source.id,
        label: source.label,
        baseUrl: source.baseUrl,
        default: Boolean(source.default),
        pages: state?.pages.size ?? 0,
        loadedFrom: state?.loadedFrom ?? 'empty',
        generatedAt: state?.bundleGeneratedAt,
      };
    });
    return {
      namespaces,
      totalPages: namespaces.reduce((sum, n) => sum + n.pages, 0),
    };
  }

  getLlmsTxt(): string {
    const lines: string[] = [
      '# RuneScape Developer Documentation',
      '',
      '> Official RuneScape Client API documentation indexed for fast search, section extraction, and Lua API reference lookup.',
      '',
    ];

    for (const source of this.sources) {
      const pages = this.listPages({ namespace: source.id });
      lines.push(`## Namespace: ${source.id} (${source.label})`);
      lines.push(`Base URL: ${source.baseUrl}`);
      lines.push(`Total pages: ${pages.length}`);
      lines.push('');

      const byCat = new Map<string, DocPage[]>();
      for (const page of pages) {
        const group = byCat.get(page.category) ?? [];
        group.push(page);
        byCat.set(page.category, group);
      }

      for (const [cat, catPages] of Array.from(byCat.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
        lines.push(`### ${cat}`);
        for (const p of catPages) {
          lines.push(`- [${p.title}](${p.url}) (\`${p.namespace}:${p.path}\`): ${p.description}`);
        }
        lines.push('');
      }
    }

    return lines.join('\n').trim();
  }
}
