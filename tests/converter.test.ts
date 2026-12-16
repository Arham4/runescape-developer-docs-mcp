import test from 'node:test';
import assert from 'node:assert/strict';
import { convertHtmlToDocPage, decodeHtmlEntities } from '../src/docs/converter.js';
import { BUILTIN_SOURCES } from '../src/docs/sources.js';

const rsSource = BUILTIN_SOURCES[0]!;

test('decodeHtmlEntities decodes named and numeric entities', () => {
  assert.equal(decodeHtmlEntities('a &amp; b &lt; c &gt; &quot;d&quot; &#39;e&#39; &#x2192;'), 'a & b < c > "d" \'e\' →');
});

test('convertHtmlToDocPage handles Zensical tables, </br>, lucide icons, code blocks, and links', () => {
  const html = `
    <!doctype html>
    <html>
      <head>
        <title>Sample API - RuneScape Client API</title>
        <meta name="description" content="Sample description">
      </head>
      <body>
        <article class="md-content__inner md-typeset">
          <a id="__skip" tabindex="-1"></a>
          <h1 id="sample-api">Sample API<a class="headerlink" href="#sample-api">&para;</a></h1>
          <h2 id="overview">Overview<a class="headerlink" href="#overview">&para;</a></h2>
          <p>First line.</br>Second line with <a href="../game/player.html">Player</a>.</p>
          <table>
            <thead>
              <tr><th>Name</th><th>Writeable</th><th>Readable</th><th>Description</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>hp</td>
                <td><span class="twemoji"><svg class="lucide lucide-x"></svg></span></td>
                <td><span class="twemoji"><svg class="lucide lucide-check"></svg></span></td>
                <td>Player health</br>More info | extra</td>
              </tr>
            </tbody>
          </table>
          <div class="admonition example">
            <p class="admonition-title">Example</p>
            <div class="language-lua highlight">
              <span class="filename">plugin.lua</span>
              <pre><span></span><code><span id="__span-0-1"><a id="__codelineno-0-1"></a><span class="kd">local</span> hp = Player.GetHealth()</span></code></pre>
            </div>
          </div>
          <pre class="mermaid"><code>flowchart LR
  A --> B</code></pre>
        </article>
      </body>
    </html>
  `;

  const page = convertHtmlToDocPage({
    html,
    source: rsSource,
    path: 'core/sample.html',
    navPath: ['Core', 'Sample API'],
  });

  assert.equal(page.namespace, 'rs');
  assert.equal(page.id, 'rs:core/sample.html');
  assert.equal(page.title, 'Sample API');
  assert.equal(page.category, 'core');
  assert.equal(page.hasCode, true);
  assert.ok(page.relatedPaths.includes('game/player.html'));

  // No ¶ headerlinks or line-number spans
  assert.ok(!page.markdown.includes('¶'));
  assert.ok(!page.markdown.includes('__codelineno'));

  // Table converted with Yes/No for Lucide SVGs and escaped pipes
  assert.ok(page.markdown.includes('| hp | No | Yes | Player health<br>More info \\| extra |'));

  // Code block converted with filename and clean Lua code
  assert.ok(page.markdown.includes('**plugin.lua**\n```lua\nlocal hp = Player.GetHealth()\n```'));

  // Mermaid preserved
  assert.ok(page.markdown.includes('```mermaid\nflowchart LR\n  A --> B\n```'));

  // Zero-copy section slices match exact substrings
  const overview = page.sections.find((s) => s.id === 'overview');
  assert.ok(overview);
  const slice = page.markdown.slice(overview.startOffset, overview.fullEndOffset);
  assert.ok(slice.startsWith('## Overview'));
  assert.ok(slice.includes('Player.GetHealth()'));
});
