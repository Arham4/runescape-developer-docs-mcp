export const BUNDLE_SCHEMA_VERSION = 2;

export type DocAdapterKind = 'zensical';

export interface DocSource {
  /** Short unique namespace identifier, e.g. "rs" */
  id: string;
  /** Human-readable product/API label, e.g. "RuneScape Client API" */
  label: string;
  /** Canonical base URL ending with '/', e.g. "https://developer.runescape.com/rs/" */
  baseUrl: string;
  /** Documentation generator adapter used to discover and parse pages */
  adapter: DocAdapterKind;
  /** Relative path to search index JSON, if supported by the portal */
  searchJsonPath?: string;
  /** Whether this source is the default when namespace is omitted */
  default?: boolean;
}

/**
 * Zero-copy section metadata referencing offsets inside `DocPage.markdown`.
 * Avoids duplicating markdown strings across the bundle and in RAM.
 */
export interface DocSection {
  /** HTML heading id / anchor (without leading '#'), e.g. "npcentityadded" */
  id: string;
  /** Heading level (1-6) */
  level: number;
  /** Heading display title */
  title: string;
  /** Byte/char start offset of this heading in `page.markdown` */
  startOffset: number;
  /** End offset of this section's direct body (up to the next heading of any level) */
  endOffset: number;
  /** End offset including nested subsections (up to the next heading of level <= this.level) */
  fullEndOffset: number;
  /** Whether this section (or its subsections) contains fenced code examples */
  hasCode: boolean;
  /** Character length of `page.markdown.slice(startOffset, fullEndOffset)` */
  charCount: number;
}

export interface DocPage {
  /** Namespace identifier (e.g. "rs") */
  namespace: string;
  /** Composite identifier "${namespace}:${path}" */
  id: string;
  /** Canonical path relative to the source's baseUrl, e.g. "getting-started.html" */
  path: string;
  /** Full canonical URL */
  url: string;
  /** Page H1 or document title */
  title: string;
  /** Hierarchical navigation path, e.g. ["Core", "Events"] */
  navPath: string[];
  /** Directory category within the namespace, e.g. "root", "core", "game/config" */
  category: string;
  /** Brief description or opening summary */
  description: string;
  /** Complete clean Markdown for the page */
  markdown: string;
  /** Zero-copy heading-delimited section spans into `markdown` */
  sections: DocSection[];
  /** Extracted API symbols, functions, events, types, and cheat commands */
  symbols: string[];
  /** Deduplicated internal doc paths linked from this page (for related recommendations) */
  relatedPaths: string[];
  /** Whether the page contains fenced code blocks */
  hasCode: boolean;
  /** SHA-256 prefix hash of canonical markdown for fast change detection */
  contentHash: string;
  /** HTTP ETag header if returned by server */
  etag?: string;
  /** HTTP Last-Modified header if returned by server */
  lastModified?: string;
  /** ISO-8601 timestamp when this page was fetched/parsed */
  fetchedAt: string;
}

export interface DocsBundle {
  schemaVersion: number;
  namespace: string;
  sourceBaseUrl: string;
  generatedAt: string;
  searchJsonEtag?: string;
  searchJsonLastModified?: string;
  pages: DocPage[];
}

export interface SearchHit {
  namespace: string;
  path: string;
  url: string;
  title: string;
  navPath: string[];
  category: string;
  anchor?: string;
  sectionTitle?: string;
  hasCode: boolean;
  score: number;
  snippet: string;
  matchedSymbols?: string[];
}

export interface ApiLookupHit {
  namespace: string;
  symbol: string;
  path: string;
  anchor: string;
  url: string;
  pageTitle: string;
  sectionTitle: string;
  hasCode: boolean;
  score: number;
  markdown: string;
}

export interface NamespaceSyncStats {
  namespace: string;
  pagesTotal: number;
  pagesUpdated: number;
  pagesUnchanged: number;
  pagesFailed: number;
  notModified: boolean;
  durationMs: number;
  syncedAt: string;
  source: 'remote' | 'cache' | 'bundle';
}

export interface SyncStats {
  pagesTotal: number;
  pagesUpdated: number;
  pagesUnchanged: number;
  pagesFailed: number;
  notModified: boolean;
  durationMs: number;
  syncedAt: string;
  namespaces: NamespaceSyncStats[];
}

export interface SearchIndexItem {
  location: string;
  level: number;
  title: string;
  text: string;
  path: string[];
  tags: string[];
}

export interface SearchJsonResponse {
  config?: {
    lang?: string[];
    separator?: string;
  };
  items: SearchIndexItem[];
}
