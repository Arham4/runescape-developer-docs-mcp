import test from 'node:test';
import assert from 'node:assert/strict';
import { DocsStore } from '../src/docs/store.js';
import { tokenizeText } from '../src/docs/search.js';

test('tokenizeText splits dotted, colon, bang, and CamelCase identifiers', () => {
  const tokens = tokenizeText('Player.GetRunEnergy ui.Button:SetPos !getcoord');
  assert.ok(tokens.includes('player.getrunenergy'));
  assert.ok(tokens.includes('player'));
  assert.ok(tokens.includes('get'));
  assert.ok(tokens.includes('run'));
  assert.ok(tokens.includes('energy'));
  assert.ok(tokens.includes('setpos'));
  assert.ok(tokens.includes('!getcoord'));
  assert.ok(tokens.includes('getcoord'));
});

test('DocsStore loads bundled rs snapshot quickly and ranks search and lookup_api accurately', async () => {
  const store = new DocsStore();
  const t0 = performance.now();
  await store.init();
  const initMs = performance.now() - t0;

  const stats = store.getStats();
  assert.ok(stats.totalPages >= 100, `Expected at least 100 pages, got ${stats.totalPages}`);
  assert.ok(initMs < 500, `Expected fast init, took ${initMs.toFixed(1)}ms`);

  const t1 = performance.now();
  const hits = store.search({ query: 'NPCEntityAdded', limit: 5 });
  const firstSearchMs = performance.now() - t1;
  assert.ok(hits.length > 0);
  assert.equal(hits[0]?.path, 'core/events.html');
  assert.equal(hits[0]?.anchor, 'npcentityadded');
  assert.ok(firstSearchMs < 350, `Expected fast index+search, took ${firstSearchMs.toFixed(1)}ms`);

  const t2 = performance.now();
  const warmHits = store.search({ query: 'run energy', limit: 5 });
  const warmSearchMs = performance.now() - t2;
  assert.ok(warmHits.length > 0);
  assert.ok(warmSearchMs < 20, `Expected sub-20ms warm search, took ${warmSearchMs.toFixed(1)}ms`);

  const api = store.lookupApi({ symbol: 'Player.GetRunEnergy', limit: 3 });
  assert.ok(api.hits.length > 0);
  assert.equal(api.hits[0]?.path, 'game/player.html');
  assert.equal(api.hits[0]?.anchor, 'getrunenergy');

  const cheat = store.lookupApi({ symbol: '!getcoord', limit: 3 });
  assert.ok(cheat.hits.length > 0);
  assert.equal(cheat.hits[0]?.path, 'cheats.html');
  assert.equal(cheat.hits[0]?.anchor, 'getcoord');

  // Verify zero-copy section reads and clean article extraction across all 106 pages
  for (const page of store.getAllPages()) {
    assert.ok(page.markdown.length > 0, `Empty markdown for ${page.path}`);
    assert.ok(!page.markdown.includes('<!doctype html'), `Unstripped outer HTML in ${page.path}`);
    assert.ok(!page.markdown.includes('[Skip to content]'), `Navigation chrome leaked into ${page.path}`);
    for (const sec of page.sections) {
      assert.ok(sec.startOffset >= 0 && sec.endOffset >= sec.startOffset);
      assert.ok(sec.fullEndOffset >= sec.endOffset && sec.fullEndOffset <= page.markdown.length);
    }
  }

  const uiComp = await store.getPage('ui/component.html');
  assert.ok(uiComp.page?.sections.some((s) => s.id === 'setxsetysetpos'));
});
