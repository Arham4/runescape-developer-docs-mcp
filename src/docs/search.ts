import { ApiLookupHit, DocPage, DocSection, SearchHit } from '../types.js';
import { stripMarkdownToPlainText } from './converter.js';

interface IndexedSection {
  page: DocPage;
  section: DocSection;
  text: string;
  titleLen: number;
  pathLen: number;
  bodyLen: number;
  titleTf: Map<string, number>;
  pathTf: Map<string, number>;
  bodyTf: Map<string, number>;
}

interface Posting {
  docIdx: number;
  titleTf: number;
  pathTf: number;
  bodyTf: number;
}

interface SymbolEntry {
  symbol: string;
  normalized: string;
  fromHeading: boolean;
  page: DocPage;
  section: DocSection;
}

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'are',
  'was',
  'were',
  'will',
  'can',
  'has',
  'have',
  'not',
  'but',
  'into',
  'use',
  'using',
  'used',
]);

/**
 * Splits text and API identifiers into normalized searchable tokens.
 * Preserves qualified identifiers (e.g. `player.getrunenergy`, `!getcoord`)
 * AND emits split sub-tokens (`get`, `run`, `energy`).
 */
export function tokenizeText(input: string, includeStopWords = false): string[] {
  if (!input) return [];
  const tokens: string[] = [];
  const rawChunks = input.match(/!?[A-Za-z0-9_.:/-]+/g);
  if (!rawChunks) return tokens;

  for (const chunk of rawChunks) {
    const cleaned = chunk.replace(/^[./:-]+|[./:-]+$/g, '');
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (lower.length >= 2 && (includeStopWords || !STOP_WORDS.has(lower))) {
      tokens.push(lower);
      if (lower.startsWith('!') && lower.length > 2) {
        tokens.push(lower.slice(1));
      }
    }

    // Split by punctuation separators
    const parts = cleaned.replace(/^!/, '').split(/[._:/-]+/).filter(Boolean);
    for (const part of parts) {
      const partLower = part.toLowerCase();
      if (partLower !== lower && partLower.length >= 2 && (includeStopWords || !STOP_WORDS.has(partLower))) {
        tokens.push(partLower);
      }
      // Only run CamelCase / PascalCase splitting when mixed case is actually present
      if (/[A-Z]/.test(part) && /[a-z]/.test(part)) {
        const camelParts = part
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
          .split(' ');
        if (camelParts.length > 1) {
          for (const cp of camelParts) {
            const cpLower = cp.toLowerCase();
            if (cpLower.length >= 2 && (includeStopWords || !STOP_WORDS.has(cpLower))) {
              tokens.push(cpLower);
            }
          }
        }
      }
    }
  }

  return tokens;
}

function buildTermFreq(tokens: string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const t of tokens) {
    tf.set(t, (tf.get(t) ?? 0) + 1);
  }
  return tf;
}

export function getSectionSlice(page: DocPage, section: DocSection, includeChildren = true): string {
  const end = includeChildren ? section.fullEndOffset : section.endOffset;
  return page.markdown.slice(section.startOffset, end);
}

export function extractSnippet(text: string, queryTerms: string[], maxLen = 280): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;

  const lower = cleaned.toLowerCase();
  let bestPos = -1;
  for (const term of queryTerms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx;
    }
  }

  if (bestPos === -1) {
    return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
  }

  const start = Math.max(0, bestPos - Math.floor(maxLen / 3));
  const end = Math.min(cleaned.length, start + maxLen);
  let slice = cleaned.slice(start, end).trim();
  if (start > 0) slice = `…${slice}`;
  if (end < cleaned.length) slice = `${slice}…`;
  return slice;
}

function trigramSimilarity(a: string, b: string): number {
  const na = a.toLowerCase();
  const nb = b.toLowerCase();
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.78;
  const makeGrams = (s: string) => {
    const padded = `  ${s} `;
    const set = new Set<string>();
    for (let i = 0; i <= padded.length - 3; i++) {
      set.add(padded.slice(i, i + 3));
    }
    return set;
  };
  const ga = makeGrams(na);
  const gb = makeGrams(nb);
  let intersection = 0;
  for (const g of ga) {
    if (gb.has(g)) intersection++;
  }
  return (2 * intersection) / (ga.size + gb.size || 1);
}

export class DocsSearchIndex {
  private docs: IndexedSection[] = [];
  private postings = new Map<string, Posting[]>();
  private symbolTable = new Map<string, SymbolEntry[]>();
  private avgTitleLen = 1;
  private avgPathLen = 1;
  private avgBodyLen = 1;

  constructor(pages: DocPage[] = []) {
    if (pages.length > 0) {
      this.rebuild(pages);
    }
  }

  rebuild(pages: DocPage[]): void {
    this.docs = [];
    this.postings.clear();
    this.symbolTable.clear();

    let totalTitleLen = 0;
    let totalPathLen = 0;
    let totalBodyLen = 0;

    for (const page of pages) {
      const pathTokens = tokenizeText(`${page.navPath.join(' ')} ${page.path.replace('.html', '')}`);
      const pathTf = buildTermFreq(pathTokens);

      const sections =
        page.sections.length > 0
          ? page.sections
          : [
              {
                id: 'top',
                level: 1,
                title: page.title,
                startOffset: 0,
                endOffset: page.markdown.length,
                fullEndOffset: page.markdown.length,
                hasCode: page.hasCode,
                charCount: page.markdown.length,
              },
            ];

      for (const sec of sections) {
        const rawSlice = page.markdown.slice(sec.startOffset, sec.endOffset);
        const plainText = stripMarkdownToPlainText(rawSlice);
        const titleInput = sec.level === 1 ? `${page.title} ${page.symbols.slice(0, 12).join(' ')}` : sec.title;
        const titleTokens = tokenizeText(titleInput);
        const bodyTokens = tokenizeText(plainText);

        const titleTf = buildTermFreq(titleTokens);
        const bodyTf = buildTermFreq(bodyTokens);

        const entry: IndexedSection = {
          page,
          section: sec,
          text: plainText,
          titleLen: Math.max(1, titleTokens.length),
          pathLen: Math.max(1, pathTokens.length),
          bodyLen: Math.max(1, bodyTokens.length),
          titleTf,
          pathTf,
          bodyTf,
        };

        const docIdx = this.docs.length;
        this.docs.push(entry);

        totalTitleLen += entry.titleLen;
        totalPathLen += entry.pathLen;
        totalBodyLen += entry.bodyLen;

        const allTerms = new Set<string>([
          ...titleTf.keys(),
          ...pathTf.keys(),
          ...bodyTf.keys(),
        ]);
        for (const term of allTerms) {
          let list = this.postings.get(term);
          if (!list) {
            list = [];
            this.postings.set(term, list);
          }
          list.push({
            docIdx,
            titleTf: titleTf.get(term) ?? 0,
            pathTf: pathTf.get(term) ?? 0,
            bodyTf: bodyTf.get(term) ?? 0,
          });
        }

        // Index heading & qualified symbols for O(1) lookup_api
        this.registerSectionSymbols(page, sec);
      }

      // Register page-level title symbol as well
      const pageSec = sections[0]!;
      this.addSymbolEntry(page.title, page, pageSec);
    }

    const n = Math.max(1, this.docs.length);
    this.avgTitleLen = totalTitleLen / n;
    this.avgPathLen = totalPathLen / n;
    this.avgBodyLen = totalBodyLen / n;
  }

  private addSymbolEntry(
    symbol: string,
    page: DocPage,
    section: DocSection,
    fromHeading = false,
  ): void {
    const trimmed = symbol.trim();
    if (!trimmed) return;
    const normalized = trimmed.toLowerCase();
    const record: SymbolEntry = { symbol: trimmed, normalized, fromHeading, page, section };

    const addKey = (key: string) => {
      if (!key) return;
      let list = this.symbolTable.get(key);
      if (!list) {
        list = [];
        this.symbolTable.set(key, list);
      }
      const existing = list.find(
        (e) => e.page.id === page.id && e.section.id === section.id && e.normalized === normalized,
      );
      if (!existing) {
        list.push(record);
      } else if (fromHeading && !existing.fromHeading) {
        existing.fromHeading = true;
      }
    };

    addKey(normalized);
    // Also register unqualified short tail (e.g. `GetRunEnergy` for `Player.GetRunEnergy`, `NPCEntityAdded` for `Event.NPCEntityAdded`)
    const tailMatch = normalized.match(/[.:]([a-z0-9_]+)$/);
    if (tailMatch?.[1]) {
      addKey(tailMatch[1]);
    }
    if (normalized.startsWith('!')) {
      addKey(normalized.slice(1));
    }
  }

  private registerSectionSymbols(page: DocPage, sec: DocSection): void {
    if (sec.level >= 2) {
      const parts = sec.title.includes('/') ? sec.title.split('/').map((p) => p.trim()) : [sec.title];
      for (const part of parts) {
        if (!/^[A-Za-z_!][A-Za-z0-9_.:]*$/.test(part)) continue;
        this.addSymbolEntry(part, page, sec, true);
        if (page.path === 'core/events.html' && sec.level === 3 && !part.includes('.')) {
          this.addSymbolEntry(`Event.${part}`, page, sec, true);
        }
        if (page.path === 'cheats.html' && sec.level === 3 && !part.startsWith('!')) {
          this.addSymbolEntry(`!${part}`, page, sec, true);
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(page.title) && sec.level >= 3) {
          this.addSymbolEntry(`${page.title}.${part}`, page, sec, true);
        }
      }
    }

    const slice = page.markdown.slice(sec.startOffset, sec.endOffset);
    const qualifiedMatches = slice.matchAll(
      /\b([A-Za-z_][A-Za-z0-9_]*(?:[.:][A-Za-z_][A-Za-z0-9_]*)+)\b/g,
    );
    for (const qm of qualifiedMatches) {
      if (qm[1]) {
        this.addSymbolEntry(qm[1], page, sec, false);
      }
    }
  }

  search(params: {
    query: string;
    namespace?: string;
    category?: string;
    onlyWithCode?: boolean;
    groupBy?: 'section' | 'page';
    limit?: number;
  }): SearchHit[] {
    const queryClean = params.query.trim();
    if (!queryClean) return [];

    const queryLower = queryClean.toLowerCase();
    const terms = Array.from(new Set(tokenizeText(queryClean, true)));
    if (terms.length === 0) return [];

    const limit = Math.max(1, Math.min(30, params.limit ?? 10));
    const groupBy = params.groupBy ?? 'section';
    const categoryFilter = params.category?.trim().toLowerCase().replace(/^\/+|\/+$/g, '');
    const totalDocs = Math.max(1, this.docs.length);

    const k1 = 1.2;
    const b = 0.65;
    const scores = new Map<number, number>();

    const bm25 = (tf: number, dl: number, avgdl: number) => {
      if (tf <= 0) return 0;
      return (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgdl)));
    };

    for (const term of terms) {
      const list = this.postings.get(term);
      if (!list || list.length === 0) continue;
      const idf = Math.log(1 + (totalDocs - list.length + 0.5) / (list.length + 0.5));

      for (const p of list) {
        const doc = this.docs[p.docIdx]!;
        if (params.namespace && doc.page.namespace !== params.namespace) continue;
        if (categoryFilter && !doc.page.category.startsWith(categoryFilter)) continue;
        if (params.onlyWithCode && !doc.section.hasCode) continue;

        const fieldScore =
          3.5 * bm25(p.titleTf, doc.titleLen, this.avgTitleLen) +
          2.0 * bm25(p.pathTf, doc.pathLen, this.avgPathLen) +
          1.0 * bm25(p.bodyTf, doc.bodyLen, this.avgBodyLen);

        scores.set(p.docIdx, (scores.get(p.docIdx) ?? 0) + idf * fieldScore);
      }
    }

    // Exact phrase & symbol boosts on candidate set
    const rankedCandidates = Array.from(scores.entries())
      .map(([docIdx, baseScore]) => {
        const doc = this.docs[docIdx]!;
        let score = baseScore;
        const secTitleLower = doc.section.title.toLowerCase();
        const pageTitleLower = doc.page.title.toLowerCase();

        if (secTitleLower === queryLower || pageTitleLower === queryLower) {
          score += 12;
        } else if (secTitleLower.includes(queryLower) || pageTitleLower.includes(queryLower)) {
          score += 5;
        }
        if (doc.text.toLowerCase().includes(queryLower)) {
          score += 3;
        }
        const matchedSymbols = doc.page.symbols.filter((sym) =>
          sym.toLowerCase().includes(queryLower),
        );
        if (matchedSymbols.length > 0) {
          score += 4;
        }
        if (doc.section.hasCode) {
          score += 0.4;
        }
        return { doc, score, matchedSymbols };
      })
      .sort((a, b) => b.score - a.score);

    const results: SearchHit[] = [];
    const seenPages = new Set<string>();

    for (const item of rankedCandidates) {
      const { doc, score, matchedSymbols } = item;
      if (groupBy === 'page') {
        if (seenPages.has(doc.page.id)) continue;
        seenPages.add(doc.page.id);
      }

      const isTopSection = doc.section.level === 1;
      const anchor = isTopSection ? undefined : doc.section.id;
      const url = anchor ? `${doc.page.url}#${anchor}` : doc.page.url;
      results.push({
        namespace: doc.page.namespace,
        path: doc.page.path,
        url,
        title: doc.page.title,
        navPath: doc.page.navPath,
        category: doc.page.category,
        anchor,
        sectionTitle: isTopSection ? undefined : doc.section.title,
        hasCode: doc.section.hasCode,
        score: Number(score.toFixed(3)),
        snippet: extractSnippet(doc.text || doc.page.description, terms),
        matchedSymbols: matchedSymbols.length > 0 ? matchedSymbols.slice(0, 6) : undefined,
      });

      if (results.length >= limit) break;
    }

    return results;
  }

  lookupApi(params: {
    symbol: string;
    namespace?: string;
    includeExamples?: boolean;
    limit?: number;
  }): { hits: ApiLookupHit[]; suggestions: string[] } {
    const query = params.symbol.trim();
    if (!query) return { hits: [], suggestions: [] };
    const norm = query.toLowerCase();
    const limit = Math.max(1, Math.min(15, params.limit ?? 5));
    const includeExamples = params.includeExamples ?? true;

    const scored = new Map<string, { entry: SymbolEntry; score: number }>();
    const addCandidate = (entry: SymbolEntry, score: number) => {
      if (params.namespace && entry.page.namespace !== params.namespace) return;
      const key = `${entry.page.id}#${entry.section.id}`;
      const existing = scored.get(key);
      if (!existing || score > existing.score) {
        scored.set(key, { entry, score });
      }
    };

    // 1. Exact key match
    for (const entry of this.symbolTable.get(norm) ?? []) {
      const exactBonus = (entry.normalized === norm ? 100 : 85) + (entry.fromHeading ? 20 : 0);
      addCandidate(entry, exactBonus);
    }

    // 2. Prefix / substring scan across symbol keys
    for (const [key, entries] of this.symbolTable.entries()) {
      if (key === norm) continue;
      let matchScore = 0;
      if (key.startsWith(norm)) {
        matchScore = 70;
      } else if (key.includes(norm)) {
        matchScore = 50;
      }
      if (matchScore > 0) {
        for (const entry of entries) {
          addCandidate(entry, matchScore + (entry.fromHeading ? 12 : 0));
        }
      }
    }

    const sorted = Array.from(scored.values())
      .sort((a, b) => b.score - a.score || a.entry.section.charCount - b.entry.section.charCount)
      .slice(0, limit);

    if (sorted.length > 0) {
      const hits: ApiLookupHit[] = sorted.map(({ entry, score }) => {
        let md = getSectionSlice(entry.page, entry.section, true);
        if (!includeExamples) {
          md = md.replace(/```[\s\S]*?```/g, '').replace(/\n{3,}/g, '\n\n').trim();
        }
        if (md.length > 6000) {
          md = `${md.slice(0, 6000).trimEnd()}\n\n... *(truncated; call \`get_doc\` for full section)*`;
        }
        const anchor = entry.section.level === 1 ? '' : entry.section.id;
        return {
          namespace: entry.page.namespace,
          symbol: entry.symbol,
          path: entry.page.path,
          anchor,
          url: anchor ? `${entry.page.url}#${anchor}` : entry.page.url,
          pageTitle: entry.page.title,
          sectionTitle: entry.section.title,
          hasCode: entry.section.hasCode,
          score,
          markdown: md,
        };
      });
      return { hits, suggestions: [] };
    }

    // 3. Fuzzy suggestions on miss
    const suggestionScores = new Map<string, number>();
    for (const [key, entries] of this.symbolTable.entries()) {
      const filtered = params.namespace
        ? entries.filter((e) => e.page.namespace === params.namespace)
        : entries;
      if (filtered.length === 0) continue;
      const sim = trigramSimilarity(norm, key);
      if (sim >= 0.3) {
        const display = filtered[0]!.symbol;
        const prev = suggestionScores.get(display) ?? 0;
        if (sim > prev) suggestionScores.set(display, sim);
      }
    }

    const suggestions = Array.from(suggestionScores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([sym]) => sym);

    return { hits: [], suggestions };
  }

  suggestPages(pages: DocPage[], rawQuery: string, limit = 5): DocPage[] {
    const clean = rawQuery.toLowerCase().replace(/\.html$/i, '');
    return [...pages]
      .map((page) => {
        const pathSim = trigramSimilarity(clean, page.path.replace(/\.html$/i, ''));
        const titleSim = trigramSimilarity(clean, page.title);
        const suffixBoost = page.path.toLowerCase().endsWith(`/${clean}.html`) || page.path.toLowerCase() === `${clean}.html` ? 0.5 : 0;
        return { page, score: Math.max(pathSim, titleSim) + suffixBoost };
      })
      .filter((x) => x.score >= 0.25)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.page);
  }

  suggestSections(page: DocPage, rawSection: string, limit = 6): DocSection[] {
    const clean = rawSection.toLowerCase().replace(/^#/, '');
    return [...page.sections]
      .map((sec) => ({
        sec,
        score: Math.max(
          trigramSimilarity(clean, sec.id),
          trigramSimilarity(clean, sec.title),
        ),
      }))
      .filter((x) => x.score >= 0.25)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.sec);
  }
}
