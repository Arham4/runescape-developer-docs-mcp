import { DocPage, DocSource } from '../../types.js';

export interface DiscoveredPageMeta {
  path: string;
  navPath?: string[];
}

export interface DiscoveryResult {
  notModified: boolean;
  etag?: string;
  lastModified?: string;
  pages: DiscoveredPageMeta[];
}

export interface PageParseInput {
  html: string;
  source: DocSource;
  path: string;
  navPath?: string[];
  etag?: string;
  lastModified?: string;
  fetchedAt?: string;
}

export interface DocAdapter {
  readonly kind: DocSource['adapter'];
  parsePage(input: PageParseInput): DocPage;
  extractLinks(html: string, source: DocSource, currentDocPath: string): string[];
}
