import { createHash } from 'node:crypto';
import { parse, HTMLElement, Node, NodeType, TextNode } from 'node-html-parser';
import { DocPage, DocSection, DocSource } from '../types.js';
import { DocAdapter, PageParseInput } from './adapters/types.js';
import { categoryFromPath, normalizeDocPath } from './sources.js';

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  para: '¶',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  rarr: '→',
  larr: '←',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

export function decodeHtmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[entity] ?? full;
  });
}

export function slugifyHeading(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s_-]/g, '')
    .replace(/\s+/g, '-');
}

export function resolveRelativeLink(
  href: string,
  currentDocPath: string,
  source: DocSource,
  relatedCollector?: Set<string>,
): string {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('mailto:')) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    if (trimmed.startsWith(source.baseUrl)) {
      const rel = trimmed.slice(source.baseUrl.length);
      const docPart = rel.split('#')[0]?.split('?')[0] ?? '';
      if (docPart.endsWith('.html')) {
        const normalized = normalizeDocPath(docPart, source);
        if (relatedCollector && normalized !== currentDocPath) {
          relatedCollector.add(normalized);
        }
      }
      return rel;
    }
    return trimmed;
  }
  try {
    const base = new URL(currentDocPath, source.baseUrl);
    const resolved = new URL(trimmed, base);
    if (resolved.href.startsWith(source.baseUrl)) {
      const rel = resolved.href.slice(source.baseUrl.length);
      const docPart = rel.split('#')[0]?.split('?')[0] ?? '';
      if (docPart.endsWith('.html')) {
        const normalized = normalizeDocPath(docPart, source);
        if (relatedCollector && normalized !== currentDocPath) {
          relatedCollector.add(normalized);
        }
      }
      return rel;
    }
    return resolved.href;
  } catch {
    return trimmed;
  }
}

export function resolveAssetUrl(src: string, currentDocPath: string, source: DocSource): string {
  const trimmed = src.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  try {
    const base = new URL(currentDocPath, source.baseUrl);
    return new URL(trimmed, base).href;
  } catch {
    return trimmed;
  }
}

function isElement(node: Node): node is HTMLElement {
  return node.nodeType === NodeType.ELEMENT_NODE;
}

function isText(node: Node): node is TextNode {
  return node.nodeType === NodeType.TEXT_NODE;
}

function hasClass(el: HTMLElement, className: string): boolean {
  return el.classList.contains(className);
}

function extractLucideIcon(el: HTMLElement): string | null {
  const svg = el.tagName?.toLowerCase() === 'svg' ? el : el.querySelector('svg');
  if (!svg) return null;
  const cls = svg.getAttribute('class') ?? '';
  if (cls.includes('lucide-check')) return 'Yes';
  if (cls.includes('lucide-x')) return 'No';
  const match = cls.match(/lucide-([a-z0-9-]+)/i);
  if (match?.[1]) return `[${match[1]}]`;
  return null;
}

function formatInlineCode(codeText: string): string {
  const cleaned = codeText.replace(/\r?\n/g, ' ').trim();
  if (!cleaned) return '';
  if (!cleaned.includes('`')) return `\`${cleaned}\``;
  return `\`\` ${cleaned} \`\``;
}

function collectCodeText(node: Node): string {
  if (isText(node)) {
    return decodeHtmlEntities(node.rawText);
  }
  if (!isElement(node)) return '';
  const tag = node.rawTagName?.toLowerCase();
  if (tag === 'br') return '\n';
  let out = '';
  for (const child of node.childNodes) {
    out += collectCodeText(child);
  }
  return out;
}

function collapseInlineSpaces(text: string): string {
  return text.replace(/[ \t\r\n]+/g, ' ');
}

interface RenderContext {
  docPath: string;
  source: DocSource;
  relatedPaths: Set<string>;
}

function renderInline(nodes: Node[], ctx: RenderContext, inTableCell = false): string {
  let out = '';
  for (const node of nodes) {
    if (isText(node)) {
      out += collapseInlineSpaces(decodeHtmlEntities(node.rawText));
      continue;
    }
    if (!isElement(node)) continue;

    const tag = node.rawTagName?.toLowerCase() ?? '';
    if (tag === 'script' || tag === 'style') continue;
    if (hasClass(node, 'headerlink')) continue;

    if (tag === 'br') {
      out += inTableCell ? '<br>' : '  \n';
      continue;
    }

    if (tag === 'svg' || hasClass(node, 'twemoji')) {
      const icon = extractLucideIcon(node);
      if (icon) {
        out += icon;
        continue;
      }
      if (tag === 'svg') continue;
    }

    if (tag === 'code') {
      const text = decodeHtmlEntities(collectCodeText(node));
      out += formatInlineCode(text);
      continue;
    }

    if (tag === 'strong' || tag === 'b') {
      const inner = renderInline(node.childNodes, ctx, inTableCell).trim();
      if (inner) out += `**${inner}**`;
      continue;
    }

    if (tag === 'em' || tag === 'i') {
      const inner = renderInline(node.childNodes, ctx, inTableCell).trim();
      if (inner) out += `*${inner}*`;
      continue;
    }

    if (tag === 'del' || tag === 's') {
      const inner = renderInline(node.childNodes, ctx, inTableCell).trim();
      if (inner) out += `~~${inner}~~`;
      continue;
    }

    if (tag === 'a') {
      const href = node.getAttribute('href') ?? '';
      const inner = renderInline(node.childNodes, ctx, inTableCell).trim();
      if (!inner && !href) continue;
      if (!href) {
        out += inner;
      } else {
        const resolved = resolveRelativeLink(href, ctx.docPath, ctx.source, ctx.relatedPaths);
        out += `[${inner || resolved}](${resolved})`;
      }
      continue;
    }

    if (tag === 'img') {
      const src = node.getAttribute('src') ?? '';
      const alt = decodeHtmlEntities(node.getAttribute('alt') ?? '').trim();
      if (src) {
        const resolved = resolveAssetUrl(src, ctx.docPath, ctx.source);
        out += `![${alt}](${resolved})`;
      }
      continue;
    }

    out += renderInline(node.childNodes, ctx, inTableCell);
  }
  return out;
}

function renderHeadingText(headingEl: HTMLElement): string {
  const parts: string[] = [];
  for (const child of headingEl.childNodes) {
    if (isElement(child) && hasClass(child, 'headerlink')) continue;
    if (isText(child)) {
      parts.push(decodeHtmlEntities(child.rawText));
    } else if (isElement(child)) {
      parts.push(decodeHtmlEntities(collectCodeText(child)));
    }
  }
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function renderCodeContainer(el: HTMLElement): string | null {
  if (el.rawTagName?.toLowerCase() === 'pre' && hasClass(el, 'mermaid')) {
    const codeEl = el.querySelector('code') ?? el;
    const raw = collectCodeText(codeEl).replace(/\r\n/g, '\n').trimEnd();
    return `\`\`\`mermaid\n${raw}\n\`\`\``;
  }

  const cls = el.getAttribute('class') ?? '';
  const langMatch = cls.match(/\blanguage-([a-z0-9_+-]+)\b/i);
  const lang = langMatch?.[1] && langMatch[1] !== 'text' ? langMatch[1] : '';
  const filenameEl = el.querySelector(':scope > span.filename');
  const filename = filenameEl ? decodeHtmlEntities(filenameEl.text).trim() : '';

  const preEl = el.rawTagName?.toLowerCase() === 'pre' ? el : el.querySelector('pre');
  if (!preEl) return null;

  const codeEl = preEl.querySelector('code') ?? preEl;
  const code = collectCodeText(codeEl).replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
  const fence = code.includes('```') ? '````' : '```';
  const header = filename ? `**${filename}**\n` : '';
  return `${header}${fence}${lang}\n${code}\n${fence}`;
}

function renderTable(tableEl: HTMLElement, ctx: RenderContext): string {
  const rows: string[][] = [];
  const headRows = tableEl.querySelectorAll('thead > tr');
  const bodyRows = tableEl.querySelectorAll('tbody > tr');
  const allDirectRows =
    headRows.length === 0 && bodyRows.length === 0
      ? tableEl.querySelectorAll('tr')
      : [...headRows, ...bodyRows];

  for (const tr of allDirectRows) {
    const cells = tr.childNodes.filter(
      (n): n is HTMLElement =>
        isElement(n) && ['th', 'td'].includes(n.rawTagName?.toLowerCase() ?? ''),
    );
    if (cells.length === 0) continue;
    rows.push(
      cells.map((cell) =>
        renderInline(cell.childNodes, ctx, true)
          .replace(/\r?\n/g, ' ')
          .replace(/\s+/g, ' ')
          .replace(/\|/g, '\\|')
          .replace(/^(?:<br>)+|(?:<br>)+$/g, '')
          .trim(),
      ),
    );
  }

  if (rows.length === 0) return '';
  const colCount = Math.max(...rows.map((r) => r.length));
  const normalizeRow = (r: string[]) => {
    const padded = [...r];
    while (padded.length < colCount) padded.push('');
    return `| ${padded.join(' | ')} |`;
  };

  const header = normalizeRow(rows[0]!);
  const separator = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const body = rows.slice(1).map(normalizeRow);
  return [header, separator, ...body].join('\n');
}

function renderList(listEl: HTMLElement, ctx: RenderContext, ordered: boolean, depth = 0): string {
  const indent = '  '.repeat(depth);
  const items = listEl.childNodes.filter(
    (n): n is HTMLElement => isElement(n) && n.rawTagName?.toLowerCase() === 'li',
  );
  const lines: string[] = [];

  items.forEach((li, index) => {
    const prefix = ordered ? `${index + 1}. ` : '- ';
    const inlineParts: Node[] = [];
    const nestedBlocks: string[] = [];

    const flushInline = () => {
      if (inlineParts.length === 0) return;
      const text = renderInline(inlineParts, ctx, false).trim();
      inlineParts.length = 0;
      if (text) nestedBlocks.push(text);
    };

    for (const child of li.childNodes) {
      if (isElement(child)) {
        const ctag = child.rawTagName?.toLowerCase() ?? '';
        if (ctag === 'ul' || ctag === 'ol') {
          flushInline();
          nestedBlocks.push(renderList(child, ctx, ctag === 'ol', depth + 1));
          continue;
        }
        if (
          ctag === 'p' ||
          ctag === 'div' ||
          ctag === 'pre' ||
          ctag === 'blockquote' ||
          ctag === 'table'
        ) {
          flushInline();
          const rendered = renderBlock(child, ctx, depth + 1);
          if (rendered) nestedBlocks.push(rendered);
          continue;
        }
      }
      inlineParts.push(child);
    }
    flushInline();

    if (nestedBlocks.length === 0) return;
    const [first, ...rest] = nestedBlocks;
    const firstLines = first!.split('\n');
    lines.push(`${indent}${prefix}${firstLines[0]}`);
    for (const extra of firstLines.slice(1)) {
      lines.push(extra ? `${indent}  ${extra}` : '');
    }
    for (const block of rest) {
      if (block.startsWith(`${indent}  - `) || block.startsWith(`${indent}  1.`)) {
        lines.push(block);
      } else {
        for (const bl of block.split('\n')) {
          lines.push(bl ? `${indent}  ${bl}` : '');
        }
      }
    }
  });

  return lines.join('\n');
}

function renderAdmonition(el: HTMLElement, ctx: RenderContext): string {
  const titleEl = el.querySelector(':scope > p.admonition-title');
  const title = titleEl ? decodeHtmlEntities(titleEl.text).trim() : 'Note';
  const bodyNodes = el.childNodes.filter((n) => n !== titleEl);
  const blocks: string[] = [];
  for (const child of bodyNodes) {
    if (isElement(child)) {
      const rendered = renderBlock(child, ctx);
      if (rendered) blocks.push(rendered);
    } else if (isText(child)) {
      const txt = decodeHtmlEntities(child.rawText).trim();
      if (txt) blocks.push(txt);
    }
  }
  const body = blocks.join('\n\n').trim();
  if (!body) return `> **${title}**`;

  if (body.includes('```')) {
    return `> **${title}**\n\n${body}`;
  }
  const quoted = body
    .split('\n')
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n');
  return `> **${title}:**\n${quoted}`;
}

function renderBlock(node: Node, ctx: RenderContext, listDepth = 0): string {
  if (isText(node)) {
    return decodeHtmlEntities(node.rawText).trim();
  }
  if (!isElement(node)) return '';

  const tag = node.rawTagName?.toLowerCase() ?? '';
  if (tag === 'script' || tag === 'style' || tag === 'noscript') return '';
  if (node.getAttribute('id') === '__skip') return '';
  if (
    hasClass(node, 'headerlink') ||
    hasClass(node, 'md-source-file') ||
    hasClass(node, 'md-content__button')
  ) {
    return '';
  }

  if (/^h[1-6]$/.test(tag)) {
    const level = Number.parseInt(tag.slice(1), 10);
    const title = renderHeadingText(node);
    if (!title) return '';
    return `${'#'.repeat(level)} ${title}`;
  }

  if (tag === 'p') {
    return renderInline(node.childNodes, ctx, false)
      .split('\n')
      .map((l) => l.trim())
      .join('\n')
      .trim();
  }

  if (tag === 'hr') return '---';

  if (tag === 'pre') {
    return renderCodeContainer(node) ?? '';
  }

  if (tag === 'div') {
    if (hasClass(node, 'admonition')) {
      return renderAdmonition(node, ctx);
    }
    if (
      hasClass(node, 'highlight') ||
      Array.from(node.classList.values()).some((c) => c.startsWith('language-'))
    ) {
      return renderCodeContainer(node) ?? '';
    }
    const parts: string[] = [];
    for (const child of node.childNodes) {
      const b = renderBlock(child, ctx, listDepth);
      if (b) parts.push(b);
    }
    return parts.join('\n\n');
  }

  if (tag === 'table') {
    return renderTable(node, ctx);
  }

  if (tag === 'ul' || tag === 'ol') {
    return renderList(node, ctx, tag === 'ol', listDepth);
  }

  if (tag === 'blockquote') {
    const innerParts: string[] = [];
    for (const child of node.childNodes) {
      const b = renderBlock(child, ctx);
      if (b) innerParts.push(b);
    }
    return innerParts
      .join('\n\n')
      .split('\n')
      .map((line) => (line.trim() ? `> ${line}` : '>'))
      .join('\n');
  }

  if (tag === 'iframe') {
    const src = node.getAttribute('src') ?? '';
    return src ? `[Embedded interactive view](${src})` : '';
  }

  if (tag === 'details') {
    const summaryEl = node.querySelector(':scope > summary');
    const summary = summaryEl ? decodeHtmlEntities(summaryEl.text).trim() : 'Details';
    const body = node.childNodes
      .filter((n) => n !== summaryEl)
      .map((n) => renderBlock(n, ctx))
      .filter(Boolean)
      .join('\n\n');
    return body ? `**${summary}**\n\n${body}` : `**${summary}**`;
  }

  if (tag === 'dl') {
    const parts: string[] = [];
    for (const child of node.childNodes) {
      if (!isElement(child)) continue;
      const ctag = child.rawTagName?.toLowerCase();
      if (ctag === 'dt') {
        parts.push(`**${renderInline(child.childNodes, ctx).trim()}**`);
      } else if (ctag === 'dd') {
        parts.push(`: ${renderInline(child.childNodes, ctx).trim()}`);
      }
    }
    return parts.join('\n');
  }

  if (['a', 'img', 'span', 'code', 'strong', 'em', 'b', 'i'].includes(tag)) {
    return renderInline([node], ctx, false).trim();
  }

  const fallbackParts: string[] = [];
  for (const child of node.childNodes) {
    const b = renderBlock(child, ctx, listDepth);
    if (b) fallbackParts.push(b);
  }
  return fallbackParts.join('\n\n');
}

interface RawBlockEntry {
  kind: 'heading' | 'content';
  level?: number;
  id?: string;
  title?: string;
  markdown: string;
}

export function stripMarkdownToPlainText(md: string): string {
  let out = md;
  if (out.includes('|')) {
    out = out.replace(/^\|(?:\s*:?-{2,}:?\s*\|)+\s*$/gm, '').replace(/\|/g, ' ');
  }
  if (out.includes('<br')) {
    out = out.replace(/<br\s*\/?>/gi, ' ');
  }
  if (out.includes('```')) {
    out = out.replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1');
  }
  if (out.includes('`')) {
    out = out.replace(/`([^`]+)`/g, '$1');
  }
  if (out.includes('[')) {
    out = out
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  }
  if (out.includes('#') || out.includes('>')) {
    out = out.replace(/^#{1,6}\s+|^>\s?/gm, '');
  }
  if (out.includes('*') || out.includes('_') || out.includes('~')) {
    out = out.replace(/\*{1,3}|_{1,3}|~~/g, '');
  }
  return out.replace(/\s+/g, ' ').trim();
}

function extractSymbolsFromPage(
  docPath: string,
  title: string,
  markdown: string,
  sections: DocSection[],
): string[] {
  const symbols = new Set<string>();

  const add = (val: string) => {
    const cleaned = val.trim();
    if (cleaned.length >= 2 && cleaned.length <= 80) {
      symbols.add(cleaned);
    }
  };

  if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(title)) {
    add(title);
  }

  const isEventsPage = docPath === 'core/events.html';
  const isCheatsPage = docPath === 'cheats.html';

  for (const sec of sections) {
    if (sec.level >= 2) {
      const parts = sec.title.includes('/') ? sec.title.split('/').map((p) => p.trim()) : [sec.title];
      for (const part of parts) {
        if (/^[A-Za-z_][A-Za-z0-9_.:]*$/.test(part)) {
          add(part);
          if (isEventsPage && sec.level === 3 && !part.includes('.')) {
            add(`Event.${part}`);
          }
          if (isCheatsPage && sec.level === 3 && !part.startsWith('!')) {
            add(`!${part}`);
          }
        }
      }
    }
  }

  const codePattern = /`([^`\n]+)`|```[a-z]*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = codePattern.exec(markdown)) !== null) {
    const sample = match[1] ?? match[2] ?? '';
    const qualifiedMatches = sample.matchAll(
      /\b([A-Za-z_][A-Za-z0-9_]*(?:[.:][A-Za-z_][A-Za-z0-9_]*)+)\b/g,
    );
    for (const qm of qualifiedMatches) {
      if (qm[1]) add(qm[1]);
    }
    const cheatMatches = sample.matchAll(/(?:^|\s)(![a-z][a-z0-9_]+)/g);
    for (const cm of cheatMatches) {
      if (cm[1]) add(cm[1]);
    }
  }

  return Array.from(symbols);
}

function assembleMarkdownAndSections(
  rawEntries: RawBlockEntry[],
  fallbackTitle: string,
): { markdown: string; sections: DocSection[] } {
  const entries = rawEntries.filter((e) => e.markdown.trim().length > 0);
  if (entries.length === 0) {
    return { markdown: '', sections: [] };
  }

  const entryStart: number[] = [];
  const entryEnd: number[] = [];
  let cursor = 0;
  for (let i = 0; i < entries.length; i++) {
    if (i > 0) cursor += 2; // "\n\n"
    entryStart.push(cursor);
    cursor += entries[i]!.markdown.length;
    entryEnd.push(cursor);
  }
  const markdown = entries.map((e) => e.markdown).join('\n\n');

  const headingIndices: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]?.kind === 'heading') headingIndices.push(i);
  }

  if (headingIndices.length === 0) {
    return {
      markdown,
      sections: [
        {
          id: slugifyHeading(fallbackTitle),
          level: 1,
          title: fallbackTitle,
          startOffset: 0,
          endOffset: markdown.length,
          fullEndOffset: markdown.length,
          hasCode: markdown.includes('```'),
          charCount: markdown.length,
        },
      ],
    };
  }

  const sections: DocSection[] = [];
  const usedIds = new Set<string>();

  for (let hIdxPos = 0; hIdxPos < headingIndices.length; hIdxPos++) {
    const startIdx = headingIndices[hIdxPos]!;
    const hEntry = entries[startIdx]!;
    const level = hEntry.level ?? 2;
    const title = hEntry.title ?? fallbackTitle;
    let id = hEntry.id || slugifyHeading(title);
    if (usedIds.has(id)) {
      let n = 2;
      while (usedIds.has(`${id}-${n}`)) n++;
      id = `${id}-${n}`;
    }
    usedIds.add(id);

    const nextAnyHeadingIdx = headingIndices[hIdxPos + 1] ?? entries.length;
    let nextSameOrHigherIdx = entries.length;
    for (let j = hIdxPos + 1; j < headingIndices.length; j++) {
      const candIdx = headingIndices[j]!;
      const candLevel = entries[candIdx]?.level ?? 6;
      if (candLevel <= level) {
        nextSameOrHigherIdx = candIdx;
        break;
      }
    }

    const startOffset = entryStart[startIdx]!;
    const endOffset = entryEnd[nextAnyHeadingIdx - 1] ?? entryEnd[startIdx]!;
    const fullEndOffset = entryEnd[nextSameOrHigherIdx - 1] ?? entryEnd[startIdx]!;
    const fullSlice = markdown.slice(startOffset, fullEndOffset);

    sections.push({
      id,
      level,
      title,
      startOffset,
      endOffset,
      fullEndOffset,
      hasCode: fullSlice.includes('```'),
      charCount: fullEndOffset - startOffset,
    });
  }

  return { markdown, sections };
}

export function convertHtmlToDocPage(input: PageParseInput): DocPage {
  const { source } = input;
  const docPath = normalizeDocPath(input.path, source);
  // Zensical output contains malformed `</br>` closing tags inside tables/paragraphs.
  const normalizedHtml = input.html.replace(/<\/br\s*>/gi, '<br />');

  // Extract <head> metadata and <article> body directly before DOM parsing:
  // 1) Avoids parsing ~55 KB of sidebar nav HTML per page (3-5x faster)
  // 2) Prevents outer nav/checkbox tag quirks from breaking <article> matching
  const titleMatch = normalizedHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const headTitle = decodeHtmlEntities(titleMatch?.[1] ?? '')
    .replace(/\s*-\s*RuneScape Client API\s*$/i, '')
    .trim();

  const metaDescMatch =
    normalizedHtml.match(/<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i) ??
    normalizedHtml.match(/<meta\s+content=["']([^"']*)["']\s+name=["']description["']/i);
  const metaDescription = decodeHtmlEntities(metaDescMatch?.[1] ?? '').trim();

  const articleMatch =
    normalizedHtml.match(/<article\b[^>]*class=["'][^"']*md-content__inner[^"']*["'][^>]*>([\s\S]*?)<\/article>/i) ??
    normalizedHtml.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i) ??
    normalizedHtml.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);

  const articleHtml = articleMatch ? articleMatch[1]! : normalizedHtml;
  const article = parse(articleHtml, {
    blockTextElements: {
      script: true,
      noscript: true,
      style: true,
    },
  });

  const h1El = article.querySelector('h1');
  const h1Title = h1El ? renderHeadingText(h1El) : '';
  const title = h1Title || headTitle || docPath;

  const ctx: RenderContext = {
    docPath,
    source,
    relatedPaths: new Set<string>(),
  };

  const entries: RawBlockEntry[] = [];
  for (const child of article.childNodes) {
    if (!isElement(child)) {
      if (isText(child)) {
        const txt = decodeHtmlEntities(child.rawText).trim();
        if (txt) entries.push({ kind: 'content', markdown: txt });
      }
      continue;
    }
    const tag = child.rawTagName?.toLowerCase() ?? '';
    if (/^h[1-6]$/.test(tag)) {
      const level = Number.parseInt(tag.slice(1), 10);
      const headingTitle = renderHeadingText(child);
      if (headingTitle) {
        const id = child.getAttribute('id') || slugifyHeading(headingTitle);
        entries.push({
          kind: 'heading',
          level,
          id,
          title: headingTitle,
          markdown: `${'#'.repeat(level)} ${headingTitle}`,
        });
      }
      continue;
    }

    const md = renderBlock(child, ctx).trim();
    if (md) {
      entries.push({ kind: 'content', markdown: md });
    }
  }

  const { markdown, sections } = assembleMarkdownAndSections(entries, title);
  const symbols = extractSymbolsFromPage(docPath, title, markdown, sections);

  const firstBodySection = sections.find((s) => s.level >= 2 && s.endOffset > s.startOffset) ?? sections[0];
  let conciseProse = '';
  if (firstBodySection) {
    const rawSec = markdown.slice(firstBodySection.startOffset, firstBodySection.endOffset);
    const stripped = stripMarkdownToPlainText(rawSec.replace(/^#{1,6}\s+[^\n]*\n?/, ''));
    conciseProse = stripped.slice(0, 200).trim();
  }
  const description =
    conciseProse && conciseProse.length > 20
      ? conciseProse
      : metaDescription || `${title} documentation`;

  const contentHash = createHash('sha256').update(markdown).digest('hex').slice(0, 16);

  return {
    namespace: source.id,
    id: `${source.id}:${docPath}`,
    path: docPath,
    url: `${source.baseUrl}${docPath}`,
    title,
    navPath: input.navPath && input.navPath.length > 0 ? input.navPath : [title],
    category: categoryFromPath(docPath),
    description,
    markdown,
    sections,
    symbols,
    relatedPaths: Array.from(ctx.relatedPaths).slice(0, 24),
    hasCode: markdown.includes('```'),
    contentHash,
    etag: input.etag,
    lastModified: input.lastModified,
    fetchedAt: input.fetchedAt ?? new Date().toISOString(),
  };
}

export function extractSiteLinksFromHtml(
  html: string,
  source: DocSource,
  currentDocPath = 'index.html',
): string[] {
  const root = parse(html);
  const paths = new Set<string>();
  for (const anchor of root.querySelectorAll('a[href]')) {
    const href = (anchor.getAttribute('href') ?? '').trim();
    if (!href || href.startsWith('#') || href.startsWith('mailto:')) continue;
    if (/^https?:\/\//i.test(href) && !href.startsWith(source.baseUrl)) continue;
    const resolved = resolveRelativeLink(href, currentDocPath, source);
    const base = resolved.split('#')[0]?.split('?')[0] ?? '';
    if (!base.endsWith('.html')) continue;
    paths.add(normalizeDocPath(base, source));
  }
  return Array.from(paths).sort();
}

export const zensicalAdapter: DocAdapter = {
  kind: 'zensical',
  parsePage: convertHtmlToDocPage,
  extractLinks: extractSiteLinksFromHtml,
};

export function getDocAdapter(kind: DocSource['adapter']): DocAdapter {
  switch (kind) {
    case 'zensical':
      return zensicalAdapter;
    default:
      return zensicalAdapter;
  }
}
