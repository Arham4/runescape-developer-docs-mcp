import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DocsStore } from '../src/docs/store.js';
import { createMcpServer } from '../src/server.js';
import { startHttpServer } from '../src/transports/http.js';

async function createTestClient(publicReadOnly = false) {
  const store = new DocsStore();
  await store.init();
  const server = createMcpServer(store, { publicReadOnly });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

test('MCP server exposes expected tools and resources', async () => {
  const { client, close } = await createTestClient();
  try {
    const toolsRes = await client.listTools();
    const toolNames = toolsRes.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'get_doc',
      'get_doc_sections',
      'list_docs',
      'lookup_api',
      'refresh_docs',
      'search_docs',
    ]);

    for (const tool of toolsRes.tools) {
      assert.ok(tool.annotations, `Missing annotations on ${tool.name}`);
    }

    const resourcesRes = await client.listResources();
    const uris = resourcesRes.resources.map((r) => r.uri);
    assert.ok(uris.includes('runescape-docs://llms.txt'));
    assert.ok(uris.includes('runescape-docs://index'));

    const llmsTxt = await client.readResource({ uri: 'runescape-docs://llms.txt' });
    const txt = (llmsTxt.contents[0] as { text?: string })?.text ?? '';
    assert.ok(txt.includes('getting-started.html'));

    const pageRes = await client.readResource({ uri: 'runescape-docs://page/rs/getting-started.html' });
    const pageTxt = (pageRes.contents[0] as { text?: string })?.text ?? '';
    assert.ok(pageTxt.includes('Getting started with the API'));
  } finally {
    await close();
  }
});

test('MCP tools support search, batch get_doc, section inspection, lookup_api, and self-correction', async () => {
  const { client, close } = await createTestClient();
  try {
    const listRes = await client.callTool({
      name: 'list_docs',
      arguments: { category: 'core' },
    });
    const listText = (listRes.content[0] as { text: string }).text;
    assert.ok(listText.includes('core/events.html'));
    assert.ok(listText.includes('core/plugin.html'));

    const searchRes = await client.callTool({
      name: 'search_docs',
      arguments: { query: 'HTTPRequest', onlyWithCode: true, limit: 5 },
    });
    const searchText = (searchRes.content[0] as { text: string }).text;
    assert.ok(searchText.includes('core/http.html'));

    const sectionsRes = await client.callTool({
      name: 'get_doc_sections',
      arguments: { path: 'core/events.html' },
    });
    const sectionsText = (sectionsRes.content[0] as { text: string }).text;
    assert.ok(sectionsText.includes('#npcentityadded'));

    const getBatchRes = await client.callTool({
      name: 'get_doc',
      arguments: {
        paths: ['getting-started.html#tutorial', 'core/events.html#logic'],
        maxChars: 12000,
      },
    });
    const batchText = (getBatchRes.content[0] as { text: string }).text;
    assert.ok(batchText.includes('Accessing the API'));
    assert.ok(batchText.includes('50 logic ticks per second'));

    const lookupRes = await client.callTool({
      name: 'lookup_api',
      arguments: { symbol: 'Player.GetRunEnergy' },
    });
    const lookupText = (lookupRes.content[0] as { text: string }).text;
    assert.ok(lookupText.includes('game/player.html#getrunenergy'));

    // Self-correction on missed path
    const missRes = await client.callTool({
      name: 'get_doc',
      arguments: { path: 'player.html' },
    });
    assert.equal(missRes.isError, true);
    const missText = (missRes.content[0] as { text: string }).text;
    assert.ok(missText.includes('game/player.html'));
  } finally {
    await close();
  }
});

test('publicReadOnly hides refresh_docs and HTTP rate limiting spares loopback while throttling remote IPs', async () => {
  const { client, close } = await createTestClient(true);
  try {
    const toolsRes = await client.listTools();
    const names = toolsRes.tools.map((t) => t.name);
    assert.ok(!names.includes('refresh_docs'));
    assert.equal(names.length, 5);
  } finally {
    await close();
  }

  const store = new DocsStore();
  await store.init();
  const closeHttp = await startHttpServer(store, {
    host: '127.0.0.1',
    port: 3199,
    trustProxy: true,
    rateLimitMax: 5,
    rateLimitWindowMs: 60_000,
    rateLimitHourlyMax: 2,
    maxConcurrent: 4,
    publicReadOnly: true,
  });

  try {
    const health = await fetch('http://127.0.0.1:3199/health').then((r) => r.json() as Promise<Record<string, unknown>>);
    assert.equal(health.publicReadOnly, true);
    assert.equal(health.rateLimited, true);

    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'rate-test', version: '1.0.0' },
      },
    });
    const baseHeaders = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };

    // Direct loopback requests should never be throttled even above rateLimitMax
    for (let i = 0; i < 4; i++) {
      const localRes = await fetch('http://127.0.0.1:3199/mcp', {
        method: 'POST',
        headers: baseHeaders,
        body: initBody,
      });
      assert.equal(localRes.status, 200);
    }

    // Proxied external IP requests should be throttled after rateLimitMax (2)
    for (let i = 0; i < 2; i++) {
      const remoteOk = await fetch('http://127.0.0.1:3199/mcp', {
        method: 'POST',
        headers: { ...baseHeaders, 'cf-connecting-ip': '203.0.113.42' },
        body: initBody,
      });
      assert.equal(remoteOk.status, 200);
    }
    const remoteLimited = await fetch('http://127.0.0.1:3199/mcp', {
      method: 'POST',
      headers: { ...baseHeaders, 'cf-connecting-ip': '203.0.113.42' },
      body: initBody,
    });
    assert.equal(remoteLimited.status, 429);
  } finally {
    await closeHttp();
  }
});
