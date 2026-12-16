import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DocsStore, sliceWithHeadingBoundary } from './docs/store.js';
import { DocPage } from './types.js';

export const SERVER_NAME = 'runescape-developer-docs-mcp';
export const SERVER_VERSION = '1.0.1';

const DEFAULT_MAX_CHARS = 20_000;

export interface CreateMcpServerOptions {
  /**
   * When true, disables client-triggered upstream refreshes (`refresh_docs` tool and
   * `refresh: true` flags) for safely hosting public read-only endpoints.
   */
  publicReadOnly?: boolean;
}

function formatPageHeader(page: DocPage): string {
  const lines = [
    `# ${page.title}`,
    `Source: ${page.url} | Namespace: \`${page.namespace}\` | Path: \`${page.path}\` | Category: \`${page.category}\``,
  ];
  if (page.navPath.length > 0) {
    lines.push(`Navigation: ${page.navPath.join(' > ')}`);
  }
  return lines.join('\n');
}

function formatRelatedPages(page: DocPage, store: DocsStore): string {
  if (page.relatedPaths.length === 0) return '';
  const items: string[] = [];
  for (const relPath of page.relatedPaths.slice(0, 8)) {
    const allInNs = store.getAllPages(page.namespace);
    const target = allInNs.find((p) => p.path === relPath);
    if (target) {
      items.push(`- \`${target.path}\` (${target.title})`);
    }
  }
  if (items.length === 0) return '';
  return `\n---\n**Related pages:**\n${items.join('\n')}`;
}

function formatMissingPageError(
  requested: string,
  resolvedNamespace: string,
  resolvedPath: string,
  suggestions: DocPage[],
  store: DocsStore,
): string {
  const lines = [
    `Page "${requested}" (resolved to \`${resolvedNamespace}:${resolvedPath}\`) was not found.`,
  ];
  if (suggestions.length > 0) {
    lines.push('', 'Did you mean one of these?');
    for (const s of suggestions) {
      lines.push(`- \`${s.path}\` — **${s.title}** (${s.navPath.join(' > ')})`);
    }
  } else {
    const stats = store.getStats();
    lines.push(
      '',
      `Available namespaces: ${stats.namespaces.map((n) => `\`${n.id}\` (${n.pages} pages)`).join(', ')}.`,
      'Call `list_docs` or `search_docs` to discover valid documentation paths.',
    );
  }
  return lines.join('\n');
}

export function createMcpServer(
  store: DocsStore,
  options: CreateMcpServerOptions = {},
): McpServer {
  const publicReadOnly =
    options.publicReadOnly ?? process.env.RS_DOCS_PUBLIC_READONLY === 'true';

  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions:
        'RuneScape Developer Documentation MCP server. Use `search_docs` or `lookup_api` to find relevant APIs, events, UI components, or guides. For large reference pages (e.g., core/events.html or ui/component.html), call `get_doc_sections` first and fetch targeted sections with `get_doc`.',
    },
  );

  // 1. list_docs
  server.registerTool(
    'list_docs',
    {
      title: 'List Documentation Pages',
      description:
        'Browse available RuneScape developer documentation pages with paths, navigation breadcrumbs, section counts, top API symbols, and concise summaries. Filter optionally by namespace, category (e.g., "core", "game", "game/config", "ui", "math", "tutorial"), or path prefix.',
      inputSchema: {
        namespace: z
          .string()
          .optional()
          .describe('Optional documentation namespace (defaults to all configured namespaces).'),
        category: z
          .string()
          .optional()
          .describe('Filter by category prefix, e.g. "core", "game", "game/config", "ui", "math", "tutorial".'),
        prefix: z
          .string()
          .optional()
          .describe('Filter by page path prefix, e.g. "ui/interactive_components".'),
        format: z
          .enum(['compact', 'tree'])
          .optional()
          .describe('Output layout: "tree" groups by category (default), "compact" returns a flat list.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ namespace, category, prefix, format }) => {
      await store.init();
      const pages = store.listPages({ namespace, category, prefix });
      const stats = store.getStats();

      if (pages.length === 0) {
        const availableCats = Array.from(
          new Set(store.getAllPages(namespace).map((p) => p.category)),
        ).sort();
        return {
          content: [
            {
              type: 'text',
              text: [
                'No pages matched the given filters.',
                `Active namespaces: ${stats.namespaces.map((n) => `\`${n.id}\` (${n.pages} pages)`).join(', ')}`,
                availableCats.length > 0
                  ? `Available categories: ${availableCats.map((c) => `\`${c}\``).join(', ')}`
                  : '',
              ]
                .filter(Boolean)
                .join('\n'),
            },
          ],
        };
      }

      const layout = format ?? 'tree';
      const lines: string[] = [
        `Found **${pages.length}** documentation pages across ${stats.namespaces.map((n) => `\`${n.id}\``).join(', ')}:`,
        '',
      ];

      if (layout === 'compact') {
        for (const p of pages) {
          const symPreview = p.symbols.slice(0, 4).join(', ');
          lines.push(
            `- \`${p.path}\` — **${p.title}** (${p.sections.length} sections${symPreview ? `; symbols: ${symPreview}` : ''}) — ${p.description}`,
          );
        }
      } else {
        const grouped = new Map<string, DocPage[]>();
        for (const p of pages) {
          const key = `${p.namespace} :: ${p.category}`;
          const arr = grouped.get(key) ?? [];
          arr.push(p);
          grouped.set(key, arr);
        }
        for (const [groupKey, groupPages] of grouped.entries()) {
          lines.push(`### ${groupKey}`);
          for (const p of groupPages) {
            const symPreview = p.symbols.slice(0, 4).join(', ');
            lines.push(
              `- \`${p.path}\` — **${p.title}** (${p.sections.length} sections${symPreview ? `; e.g. ${symPreview}` : ''})`,
            );
          }
          lines.push('');
        }
      }

      return {
        content: [{ type: 'text', text: lines.join('\n').trim() }],
      };
    },
  );

  // 2. search_docs
  server.registerTool(
    'search_docs',
    {
      title: 'Search Developer Documentation',
      description:
        'Fast BM25 + symbol search across all RuneScape developer documentation pages and sections. Splits CamelCase, dot-notation (Player.GetRunEnergy), and cheat commands (!getcoord). Supports filtering by category or code examples.',
      inputSchema: {
        query: z.string().min(1).describe('Search terms, API name, concept, or Lua snippet keyword.'),
        namespace: z.string().optional().describe('Optional documentation namespace filter (e.g. "rs").'),
        category: z
          .string()
          .optional()
          .describe('Optional category prefix filter (e.g. "core", "game", "ui", "math", "tutorial").'),
        onlyWithCode: z
          .boolean()
          .optional()
          .describe('When true, only return sections containing fenced code examples.'),
        groupBy: z
          .enum(['section', 'page'])
          .optional()
          .describe('Return matching sections (default) or deduplicate to top hit per page.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .describe('Maximum results to return (default 10, max 30).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, namespace, category, onlyWithCode, groupBy, limit }) => {
      await store.init();
      const hits = store.search({
        query,
        namespace,
        category,
        onlyWithCode,
        groupBy,
        limit,
      });

      if (hits.length === 0) {
        const candidates = store.search({ query, namespace, limit: 5 });
        const lines = [`No documentation sections matched "${query}"${category ? ` in category "${category}"` : ''}.`];
        if (candidates.length > 0 && category) {
          lines.push('', 'Matches found outside that category:');
          for (const c of candidates) {
            lines.push(`- \`${c.path}${c.anchor ? `#${c.anchor}` : ''}\` — **${c.title}**${c.sectionTitle ? ` > ${c.sectionTitle}` : ''}`);
          }
        } else {
          lines.push('', 'Try broader keywords, or call `list_docs` to browse available pages.');
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }

      const lines = [`Search results for **"${query}"** (${hits.length} hit${hits.length === 1 ? '' : 's'}):`, ''];
      for (let i = 0; i < hits.length; i++) {
        const h = hits[i]!;
        const target = h.anchor ? `${h.path}#${h.anchor}` : h.path;
        const heading = h.sectionTitle ? `${h.title} > ${h.sectionTitle}` : h.title;
        const badges = [
          `score ${h.score}`,
          h.hasCode ? 'code' : '',
          h.matchedSymbols?.length ? `symbols: ${h.matchedSymbols.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(' | ');
        lines.push(`${i + 1}. **${heading}** — \`${target}\` (${badges})`);
        lines.push(`   ${h.url}`);
        lines.push(`   ${h.snippet}`);
        lines.push('');
      }

      return { content: [{ type: 'text', text: lines.join('\n').trim() }] };
    },
  );

  // 3. get_doc
  server.registerTool(
    'get_doc',
    {
      title: 'Read Documentation Page or Section',
      description:
        'Retrieve clean Markdown for one documentation page (`path`, with optional `section` or `sections[]`) OR batch multiple pages (`paths[]`, supporting inline `path#anchor` syntax). Supports token/char budgeting, heading-boundary pagination, related page recommendations, and live `refresh`.',
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe('Page path (e.g. "getting-started.html", "core/events.html") or full URL.'),
        paths: z
          .array(z.string())
          .min(1)
          .max(10)
          .optional()
          .describe('Batch fetch multiple paths (supports inline `path#anchor`, e.g. ["core/plugin.html", "core/http.html#get"]).'),
        namespace: z.string().optional().describe('Optional documentation namespace (e.g. "rs").'),
        section: z
          .string()
          .optional()
          .describe('Single section heading or #anchor ID to extract (e.g. "npcentityadded" or "Methods").'),
        sections: z
          .array(z.string())
          .min(1)
          .max(15)
          .optional()
          .describe('Multiple section headings or #anchor IDs to extract from `path` in one call.'),
        maxChars: z
          .number()
          .int()
          .min(0)
          .max(200_000)
          .optional()
          .describe('Maximum characters to return (0 = unlimited, default 20000).'),
        maxTokens: z
          .number()
          .int()
          .min(100)
          .max(50_000)
          .optional()
          .describe('Approximate token budget (converted to ~4 chars/token if maxChars is not set).'),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Character offset for paginating long pages.'),
        includeRelated: z
          .boolean()
          .optional()
          .describe('Append related internal doc links (default true).'),
        refresh: z
          .boolean()
          .optional()
          .describe('When true, fetch the latest live HTML directly from developer.runescape.com.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({
      path: singlePath,
      paths: batchPaths,
      namespace,
      section,
      sections,
      maxChars,
      maxTokens,
      offset,
      includeRelated,
      refresh,
    }) => {
      await store.init();
      const allowRefresh = !publicReadOnly && Boolean(refresh);
      const budget =
        maxChars !== undefined
          ? maxChars
          : maxTokens !== undefined
            ? maxTokens * 4
            : DEFAULT_MAX_CHARS;
      const showRelated = includeRelated !== false;

      const requestedList = batchPaths ?? (singlePath ? [singlePath] : []);
      if (requestedList.length === 0) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Provide either `path` or `paths` (for example `getting-started.html` or `core/events.html`). Call `list_docs` to browse available paths.',
            },
          ],
        };
      }

      // Single-page mode
      if (!batchPaths && requestedList.length === 1) {
        const target = requestedList[0]!;
        const lookup = await store.getPage(target, { namespace, refresh: allowRefresh });
        if (!lookup.page) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: formatMissingPageError(
                  target,
                  lookup.resolvedNamespace,
                  lookup.resolvedPath,
                  lookup.suggestions,
                  store,
                ),
              },
            ],
          };
        }

        const page = lookup.page;
        const requestedSections = sections ?? (section ? [section] : lookup.resolvedAnchor ? [lookup.resolvedAnchor] : []);

        let bodyMarkdown = page.markdown;
        if (requestedSections.length > 0) {
          const matchedSlices: string[] = [];
          const missing: string[] = [];
          for (const secQuery of requestedSections) {
            const matched = store.findSection(page, secQuery);
            if (!matched) {
              missing.push(secQuery);
            } else {
              matchedSlices.push(store.readSectionMarkdown(page, matched, true));
            }
          }

          if (matchedSlices.length === 0) {
            const suggestions = store.suggestSections(page, requestedSections[0]!, 8);
            const fallbackList = suggestions.length > 0 ? suggestions : page.sections.slice(0, 12);
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: [
                    `Section(s) [${missing.join(', ')}] not found in \`${page.path}\`.`,
                    '',
                    'Available sections:',
                    ...fallbackList.map((s) => `- \`#${s.id}\` — ${s.title} (${s.charCount} chars)`),
                  ].join('\n'),
                },
              ],
            };
          }

          const missingNote =
            missing.length > 0
              ? `> **Note:** Requested section(s) not found: ${missing.join(', ')}\n\n`
              : '';
          bodyMarkdown = `${missingNote}${matchedSlices.join('\n\n---\n\n')}`;
        }

        const sliced = sliceWithHeadingBoundary(bodyMarkdown, offset ?? 0, budget);
        const parts: string[] = [formatPageHeader(page), '', sliced.content];

        if (sliced.hasMore && sliced.nextOffset !== undefined) {
          parts.push(
            '',
            '---',
            `*[Truncated: returned ${sliced.content.length} of ${sliced.totalChars} chars. Call \`get_doc\` with \`offset: ${sliced.nextOffset}\` to continue, or \`get_doc_sections\` to fetch specific sections.]*`,
          );
        } else if (showRelated && requestedSections.length === 0) {
          const related = formatRelatedPages(page, store);
          if (related) parts.push(related);
        }

        return {
          content: [{ type: 'text', text: parts.join('\n') }],
        };
      }

      // Batch multi-doc mode
      const perPageBudget = budget > 0 ? Math.max(1500, Math.floor(budget / requestedList.length)) : 0;
      const chunks: string[] = [];
      for (const req of requestedList) {
        const lookup = await store.getPage(req, { namespace, refresh: allowRefresh });
        if (!lookup.page) {
          chunks.push(
            formatMissingPageError(
              req,
              lookup.resolvedNamespace,
              lookup.resolvedPath,
              lookup.suggestions,
              store,
            ),
          );
          continue;
        }
        const page = lookup.page;
        let content = page.markdown;
        if (lookup.resolvedAnchor) {
          const matched = store.findSection(page, lookup.resolvedAnchor);
          if (matched) {
            content = store.readSectionMarkdown(page, matched, true);
          }
        }
        const sliced = sliceWithHeadingBoundary(content, 0, perPageBudget);
        const footer =
          sliced.hasMore && sliced.nextOffset !== undefined
            ? `\n\n*[Truncated at ${sliced.nextOffset}/${sliced.totalChars} chars; call \`get_doc\` individually for full text]*`
            : '';
        chunks.push(`${formatPageHeader(page)}\n\n${sliced.content}${footer}`);
      }

      return {
        content: [{ type: 'text', text: chunks.join('\n\n========================================\n\n') }],
      };
    },
  );

  // 4. get_doc_sections
  server.registerTool(
    'get_doc_sections',
    {
      title: 'List Page Headings & Anchors',
      description:
        'List all section headings, #anchor IDs, character sizes, and code-example indicators for a documentation page. Ideal before reading targeted sections of large pages like `core/events.html` or `ui/component.html`.',
      inputSchema: {
        path: z.string().min(1).describe('Documentation page path (e.g. "core/events.html") or full URL.'),
        namespace: z.string().optional().describe('Optional documentation namespace (e.g. "rs").'),
        refresh: z.boolean().optional().describe('Fetch the live page from upstream before listing sections.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path: docPath, namespace, refresh }) => {
      await store.init();
      const lookup = await store.getPage(docPath, {
        namespace,
        refresh: !publicReadOnly && Boolean(refresh),
      });
      if (!lookup.page) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: formatMissingPageError(
                docPath,
                lookup.resolvedNamespace,
                lookup.resolvedPath,
                lookup.suggestions,
                store,
              ),
            },
          ],
        };
      }

      const page = lookup.page;
      const lines = [
        `Sections in **${page.title}** (\`${page.namespace}:${page.path}\`, ${page.markdown.length} total chars):`,
        '',
      ];
      for (const sec of page.sections) {
        const indent = '  '.repeat(Math.max(0, sec.level - 1));
        const codeTag = sec.hasCode ? ', code' : '';
        lines.push(`${indent}- \`#${sec.id}\` — ${sec.title} (${sec.charCount} chars${codeTag})`);
      }

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
      };
    },
  );

  // 5. lookup_api
  server.registerTool(
    'lookup_api',
    {
      title: 'Lookup RuneScape Lua API Symbol',
      description:
        'Fast direct lookup for RuneScape Lua API modules, methods, events, configs, UI components, or cheat commands (e.g. "Player.GetRunEnergy", "Event.NPCEntityAdded", "ui.Button", "config.NPC", "!getcoord"). Returns matching definitions, parameter tables, and Lua examples.',
      inputSchema: {
        symbol: z
          .string()
          .min(1)
          .describe('API symbol, method, event, type, or cheat command name.'),
        namespace: z.string().optional().describe('Optional documentation namespace filter.'),
        includeExamples: z
          .boolean()
          .optional()
          .describe('Include fenced code blocks in returned sections (default true).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(15)
          .optional()
          .describe('Maximum matching definitions to return (default 5).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ symbol, namespace, includeExamples, limit }) => {
      await store.init();
      const { hits, suggestions } = store.lookupApi({
        symbol,
        namespace,
        includeExamples,
        limit,
      });

      if (hits.length === 0) {
        const lines = [`No exact API symbol matched "${symbol}".`];
        if (suggestions.length > 0) {
          lines.push('', `Closest symbols: ${suggestions.map((s) => `\`${s}\``).join(', ')}`);
        }
        lines.push('', 'Tip: try `search_docs` for full-text keyword search.');
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }

      const blocks = hits.map((h) => {
        const target = h.anchor ? `${h.path}#${h.anchor}` : h.path;
        return [
          `## \`${h.symbol}\` — ${h.pageTitle}${h.sectionTitle && h.sectionTitle !== h.pageTitle ? ` > ${h.sectionTitle}` : ''}`,
          `Path: \`${target}\` | URL: ${h.url}`,
          '',
          h.markdown,
        ].join('\n');
      });

      return {
        content: [{ type: 'text', text: blocks.join('\n\n---\n\n') }],
      };
    },
  );

  // 6. refresh_docs (disabled in publicReadOnly mode to protect hosted instances)
  if (!publicReadOnly) {
    server.registerTool(
      'refresh_docs',
      {
        title: 'Refresh Cached Documentation',
        description:
          'Check upstream developer.runescape.com for updated documentation using conditional HTTP (ETag / Last-Modified) and refresh the in-memory index and local cache.',
        inputSchema: {
          namespace: z
            .string()
            .optional()
            .describe('Optional specific namespace to refresh (defaults to all configured namespaces).'),
          force: z
            .boolean()
            .optional()
            .describe('Force re-fetching all pages even when ETag/Last-Modified indicates unchanged.'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ namespace, force }) => {
        const stats = await store.refresh({ namespace, force });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(stats, null, 2),
            },
          ],
        };
      },
    );
  }

  // Resources
  server.registerResource(
    'llms-txt',
    'runescape-docs://llms.txt',
    {
      title: 'RuneScape Developer Docs llms.txt Directory',
      description: 'Concise llms.txt-formatted directory of all namespaces, guides, and API modules.',
      mimeType: 'text/markdown',
    },
    async (uri) => {
      await store.init();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: store.getLlmsTxt(),
          },
        ],
      };
    },
  );

  server.registerResource(
    'docs-index',
    'runescape-docs://index',
    {
      title: 'RuneScape Developer Docs Index',
      description: 'JSON directory of all indexed namespaces and documentation pages.',
      mimeType: 'application/json',
    },
    async (uri) => {
      await store.init();
      const pages = store.listPages().map((p) => ({
        namespace: p.namespace,
        path: p.path,
        url: p.url,
        title: p.title,
        navPath: p.navPath,
        category: p.category,
        description: p.description,
        sectionCount: p.sections.length,
        symbols: p.symbols.slice(0, 10),
      }));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ stats: store.getStats(), pages }, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    'doc-page',
    new ResourceTemplate('runescape-docs://page/{namespace}/{+path}', {
      list: async () => {
        await store.init();
        return {
          resources: store.listPages().map((p) => ({
            uri: `runescape-docs://page/${p.namespace}/${p.path}`,
            name: `${p.namespace}:${p.path}`,
            title: p.title,
            description: p.description,
            mimeType: 'text/markdown',
          })),
        };
      },
      complete: {
        namespace: async (value) => {
          await store.init();
          return store.sources
            .map((s) => s.id)
            .filter((id) => id.startsWith(value.toLowerCase()));
        },
        path: async (value, ctx) => {
          await store.init();
          const ns = ctx?.arguments?.namespace;
          return store
            .listPages({ namespace: ns })
            .map((p) => p.path)
            .filter((p) => p.toLowerCase().includes(value.toLowerCase()))
            .slice(0, 25);
        },
      },
    }),
    {
      title: 'RuneScape Documentation Page',
      description: 'Markdown content for a specific RuneScape developer documentation page.',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      await store.init();
      const nsVal = Array.isArray(variables.namespace)
        ? variables.namespace[0]
        : variables.namespace;
      const pathVal = Array.isArray(variables.path)
        ? variables.path.join('/')
        : variables.path ?? 'index.html';

      const lookup = await store.getPage(pathVal, { namespace: nsVal });
      if (!lookup.page) {
        throw new Error(`Documentation page not found: ${nsVal ?? ''}/${pathVal}`);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: `${formatPageHeader(lookup.page)}\n\n${lookup.page.markdown}`,
          },
        ],
      };
    },
  );

  return server;
}
