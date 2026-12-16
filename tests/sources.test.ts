import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDocSources, normalizeDocPath, resolveSourceAndPath } from '../src/docs/sources.js';

test('loadDocSources loads built-in default source and supports RS_DOCS_SOURCES extension', () => {
  const defaults = loadDocSources({});
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0]?.id, 'rs');
  assert.equal(defaults[0]?.baseUrl, 'https://developer.runescape.com/rs/');

  const multi = loadDocSources({
    RS_DOCS_SOURCES: JSON.stringify([
      {
        id: 'alt',
        label: 'Alternate Portal',
        baseUrl: 'https://developer.runescape.com/alt',
      },
    ]),
  });
  assert.equal(multi.length, 2);
  assert.equal(multi[1]?.baseUrl, 'https://developer.runescape.com/alt/');
});

test('resolveSourceAndPath handles bare paths, ns prefixes, fragments, and full URLs', () => {
  const sources = loadDocSources({
    RS_DOCS_SOURCES: JSON.stringify([
      { id: 'alt', label: 'Alt', baseUrl: 'https://developer.runescape.com/alt/' },
    ]),
  });

  const bare = resolveSourceAndPath('core/events#npcentityadded', sources);
  assert.equal(bare.source.id, 'rs');
  assert.equal(bare.path, 'core/events.html');
  assert.equal(bare.anchor, 'npcentityadded');

  const prefixed = resolveSourceAndPath('alt:guides/intro.html', sources);
  assert.equal(prefixed.source.id, 'alt');
  assert.equal(prefixed.path, 'guides/intro.html');

  const slashPrefixed = resolveSourceAndPath('alt/guides/intro', sources);
  assert.equal(slashPrefixed.source.id, 'alt');
  assert.equal(slashPrefixed.path, 'guides/intro.html');

  const fullUrl = resolveSourceAndPath('https://developer.runescape.com/rs/ui/component.html#setpos', sources);
  assert.equal(fullUrl.source.id, 'rs');
  assert.equal(fullUrl.path, 'ui/component.html');
  assert.equal(fullUrl.anchor, 'setpos');

  assert.equal(normalizeDocPath('./getting-started.html', sources[0]), 'getting-started.html');
});
