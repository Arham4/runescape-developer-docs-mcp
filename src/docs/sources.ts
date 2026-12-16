import path from 'node:path';
import { DocSource } from '../types.js';

export const BUILTIN_SOURCES: DocSource[] = [
  {
    id: 'rs',
    label: 'RuneScape Client API',
    baseUrl: 'https://developer.runescape.com/rs/',
    adapter: 'zensical',
    searchJsonPath: 'search.json',
    default: true,
  },
];

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

export function normalizeNamespaceId(rawId: string): string {
  return rawId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Loads configured documentation sources from built-in defaults plus optional
 * `RS_DOCS_SOURCES` (JSON array) and `RS_DOCS_BASE_URL` environment overrides.
 */
export function loadDocSources(env: NodeJS.ProcessEnv = process.env): DocSource[] {
  const map = new Map<string, DocSource>();
  for (const src of BUILTIN_SOURCES) {
    map.set(src.id, { ...src, baseUrl: normalizeBaseUrl(src.baseUrl) });
  }

  const baseUrlOverride = env.RS_DOCS_BASE_URL?.trim();
  if (baseUrlOverride) {
    const defaultSource = map.get('rs');
    if (defaultSource) {
      map.set('rs', {
        ...defaultSource,
        baseUrl: normalizeBaseUrl(baseUrlOverride),
      });
    }
  }

  const rawExtra = env.RS_DOCS_SOURCES?.trim();
  if (rawExtra) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawExtra);
    } catch (error) {
      throw new Error(
        `Invalid RS_DOCS_SOURCES JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error('RS_DOCS_SOURCES must be a JSON array of source objects');
    }
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? normalizeNamespaceId(obj.id) : '';
      const baseUrl = typeof obj.baseUrl === 'string' ? obj.baseUrl.trim() : '';
      if (!id || !baseUrl) {
        throw new Error('Each RS_DOCS_SOURCES entry requires non-empty "id" and "baseUrl"');
      }
      const existing = map.get(id);
      map.set(id, {
        id,
        label: typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : existing?.label ?? id,
        baseUrl: normalizeBaseUrl(baseUrl),
        adapter: obj.adapter === 'zensical' ? 'zensical' : existing?.adapter ?? 'zensical',
        searchJsonPath:
          typeof obj.searchJsonPath === 'string'
            ? obj.searchJsonPath
            : existing?.searchJsonPath ?? 'search.json',
        default: typeof obj.default === 'boolean' ? obj.default : existing?.default,
      });
    }
  }

  const sources = Array.from(map.values());
  if (!sources.some((s) => s.default) && sources[0]) {
    sources[0].default = true;
  }
  return sources;
}

export function getDefaultSource(sources: DocSource[]): DocSource {
  const found = sources.find((s) => s.default) ?? sources[0];
  if (!found) {
    throw new Error('No documentation sources configured');
  }
  return found;
}

export function normalizeDocPath(rawPath: string, source?: DocSource): string {
  let cleaned = rawPath.trim();
  if (!cleaned) return 'index.html';

  if (/^https?:\/\//i.test(cleaned)) {
    if (source && cleaned.startsWith(source.baseUrl)) {
      cleaned = cleaned.slice(source.baseUrl.length);
    } else {
      try {
        const u = new URL(cleaned);
        cleaned = u.pathname;
      } catch {
        // fall through
      }
    }
  }

  cleaned = cleaned.split('#')[0]?.split('?')[0] ?? cleaned;
  if (source) {
    try {
      const basePath = new URL(source.baseUrl).pathname;
      if (basePath !== '/' && cleaned.startsWith(basePath)) {
        cleaned = cleaned.slice(basePath.length);
      } else if (basePath !== '/' && `/${cleaned}`.startsWith(basePath)) {
        cleaned = `/${cleaned}`.slice(basePath.length);
      }
    } catch {
      // ignore
    }
  }

  cleaned = cleaned.replace(/^\.\//, '').replace(/^\/+/, '');
  if (!cleaned || cleaned.endsWith('/')) {
    cleaned = `${cleaned}index.html`;
  }
  if (!cleaned.endsWith('.html')) {
    cleaned = `${cleaned}.html`;
  }
  return cleaned;
}

export function categoryFromPath(docPath: string): string {
  const dir = path.posix.dirname(docPath);
  return dir === '.' ? 'root' : dir;
}

export interface ResolvedTarget {
  source: DocSource;
  path: string;
  anchor?: string;
}

/**
 * Resolves a page reference (bare path, `ns:path`, `ns/path`, `path#anchor`, or full URL)
 * against the configured source registry.
 */
export function resolveSourceAndPath(
  input: string,
  sources: DocSource[],
  explicitNamespace?: string,
): ResolvedTarget {
  const trimmed = input.trim();
  const hashIdx = trimmed.indexOf('#');
  const rawAnchor = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : undefined;
  const withoutHash = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).trim();

  // 1. Match full URLs against longest matching source baseUrl
  if (/^https?:\/\//i.test(withoutHash)) {
    const sorted = [...sources].sort((a, b) => b.baseUrl.length - a.baseUrl.length);
    for (const src of sorted) {
      if (withoutHash.startsWith(src.baseUrl)) {
        return {
          source: src,
          path: normalizeDocPath(withoutHash.slice(src.baseUrl.length), src),
          anchor: rawAnchor || undefined,
        };
      }
      // Also handle root URL fallback for the primary source (e.g. https://developer.runescape.com/getting-started.html)
      try {
        const srcUrl = new URL(src.baseUrl);
        const inputUrl = new URL(withoutHash);
        if (srcUrl.origin === inputUrl.origin) {
          return {
            source: src,
            path: normalizeDocPath(withoutHash, src),
            anchor: rawAnchor || undefined,
          };
        }
      } catch {
        // ignore
      }
    }
  }

  // 2. Explicit namespace override
  if (explicitNamespace) {
    const ns = normalizeNamespaceId(explicitNamespace);
    const matched = sources.find((s) => s.id === ns);
    if (!matched) {
      throw new Error(
        `Unknown namespace "${explicitNamespace}". Available namespaces: ${sources.map((s) => s.id).join(', ')}`,
      );
    }
    const stripped = withoutHash.startsWith(`${ns}:`)
      ? withoutHash.slice(ns.length + 1)
      : withoutHash.startsWith(`${ns}/`)
        ? withoutHash.slice(ns.length + 1)
        : withoutHash;
    return {
      source: matched,
      path: normalizeDocPath(stripped, matched),
      anchor: rawAnchor || undefined,
    };
  }

  // 3. Inline "ns:path" prefix
  const colonMatch = withoutHash.match(/^([a-z0-9_-]+):(.*)$/i);
  if (colonMatch?.[1]) {
    const ns = normalizeNamespaceId(colonMatch[1]);
    const matched = sources.find((s) => s.id === ns);
    if (matched) {
      return {
        source: matched,
        path: normalizeDocPath(colonMatch[2] ?? '', matched),
        anchor: rawAnchor || undefined,
      };
    }
  }

  // 4. Inline "ns/path" prefix when matching a configured source id
  const cleanedLeading = withoutHash.replace(/^\.\//, '').replace(/^\/+/, '');
  const slashIdx = cleanedLeading.indexOf('/');
  if (slashIdx > 0) {
    const prefix = normalizeNamespaceId(cleanedLeading.slice(0, slashIdx));
    const matched = sources.find((s) => s.id === prefix);
    if (matched) {
      return {
        source: matched,
        path: normalizeDocPath(cleanedLeading.slice(slashIdx + 1), matched),
        anchor: rawAnchor || undefined,
      };
    }
  }

  const fallback = getDefaultSource(sources);
  return {
    source: fallback,
    path: normalizeDocPath(withoutHash, fallback),
    anchor: rawAnchor || undefined,
  };
}
