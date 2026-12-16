<div align="center">
  <img src="assets/banner.png" alt="RuneScape Developer Docs MCP" width="100%" />

  <p>
    <a href="#quick-start-docker"><strong>Docker Setup</strong></a> ·
    <a href="#quick-start-npx--nodejs"><strong>Local npx Setup</strong></a> ·
    <a href="#public-evaluation-endpoint-strictly-limited-capacity"><strong>Hosted Endpoint</strong></a> ·
    <a href="#mcp-tools--resources"><strong>Tools &amp; Resources</strong></a> ·
    <a href="#configuration"><strong>Configuration</strong></a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/MCP-stdio%20%7C%20Streamable%20HTTP-C89457?style=flat-square&labelColor=1B1815" alt="MCP Transports" />
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A520-F0C572?style=flat-square&labelColor=1B1815" alt="Node.js 20+" />
    <img src="https://img.shields.io/badge/Docker-Alpine%20Multi--Arch-3C6D82?style=flat-square&labelColor=101d23" alt="Docker Ready" />
    <img src="https://img.shields.io/badge/License-MIT-C89457?style=flat-square&labelColor=1B1815" alt="MIT License" />
  </p>
</div>

A fast, lightweight [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for the official **RuneScape developer documentation** ([developer.runescape.com/rs](https://developer.runescape.com/rs/getting-started.html)), providing fast search, section navigation, and clean Markdown retrieval across the entire documentation portal.

---

## Why This Server?

- **Instant Cold Start & Fast In-Memory Search**: Ships a compact pre-indexed, gzipped Markdown snapshot (`data/rs.json.gz`) with zero-copy section offsets and an in-memory BM25 + symbol index. No startup crawling required.
- **Zero-Install Docker Support**: Run directly in an isolated Alpine container over `stdio` (`docker run -i --rm`) or as a shared Streamable HTTP service (`docker compose up`), even offline.
- **Cross-Platform `npx` Setup**: Pure JavaScript/TypeScript runtime dependencies (no native C++ addons) for identical setup on Windows, macOS, and Linux.
- **High-Signal Markdown Conversion**: Converts Zensical HTML into clean Markdown—preserving Lua/JSON syntax fences with filenames, Mermaid diagrams, GFM tables (translating SVG checkmarks/crosses into `Yes`/`No`), admonitions, and resolved cross-links.
- **Token-Efficient & Self-Correcting**: Supports section-level TOCs (`get_doc_sections`), multi-page batch reads (`paths`), character/token budgets with heading-boundary slicing, automatic related-page suggestions, and fuzzy suggestions when a path or symbol misses.
- **Always Updatable**: Conditional HTTP (`ETag` / `Last-Modified`) concurrent sync via `refresh_docs`, live `get_doc(..., refresh: true)`, or optional TTL background refresh.
- **Namespace-Extensible**: Documentation portals are modeled as configurable `DocSource` namespaces (`rs` by default, extensible via `RS_DOCS_SOURCES` or `src/docs/sources.ts`).

---

## Public Evaluation Endpoint (Strictly Limited Capacity)

> **Evaluation Only — Very Limited Capacity:** A tiny demo endpoint is hosted at `https://runescape-docs.arhamjs.com/mcp` solely for **quick evaluation and light testing**—not for active development, CI, or heavy usage. It runs on shared personal hardware with strict limits (**`8` requests/minute**, **`60` requests/hour** per IP, max **`4` concurrent requests**, and read-only cached docs with `refresh_docs` disabled). For regular coding sessions, offline speed, and zero rate limits, please run your own local instance via [Docker](#quick-start-docker) or [`npx`](#quick-start-npx--nodejs).

Add to any HTTP-capable MCP client (see [examples/mcp.hosted.json](examples/mcp.hosted.json)):

```json
{
  "mcpServers": {
    "runescape-docs": {
      "type": "http",
      "url": "https://runescape-docs.arhamjs.com/mcp"
    }
  }
}
```

---

## Quick Start: Docker

Ideal if you don't want to install Node.js or manage dependencies locally.

### Option A: `stdio` Container (Recommended for Desktop & IDE MCP Clients)

Build locally once (or use the published GHCR image):

```bash
git clone https://github.com/Arham4/runescape-developer-docs-mcp.git
cd runescape-developer-docs-mcp
docker build -t runescape-developer-docs-mcp .
```

Add to your MCP client config (see [examples/mcp.docker.json](examples/mcp.docker.json)):

```json
{
  "mcpServers": {
    "runescape-docs": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "runescape-developer-docs-mcp"]
    }
  }
}
```

> **Tip:** To persist `refresh_docs` updates across ephemeral container runs, mount a Docker volume:
> `["run", "-i", "--rm", "-v", "rs-docs-cache:/data/cache", "runescape-developer-docs-mcp"]`

To sync the freshest live docs into the image at build time:

```bash
docker build --build-arg SYNC_DOCS=true -t runescape-developer-docs-mcp .
```

### Option B: Docker Compose (Stateless Streamable HTTP)

```bash
docker compose up -d
```

- **MCP endpoint**: `http://localhost:3000/mcp`
- **Health endpoint**: `http://localhost:3000/health`

Configure any HTTP-capable MCP client (see [examples/mcp.http.json](examples/mcp.http.json)):

```json
{
  "mcpServers": {
    "runescape-docs": {
      "type": "http",
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

---

## Quick Start: `npx` / Node.js

Requires **Node.js 20+**.

### Directly via `npx` (Zero Manual Clone)

```json
{
  "mcpServers": {
    "runescape-docs": {
      "command": "npx",
      "args": ["-y", "github:Arham4/runescape-developer-docs-mcp"]
    }
  }
}
```

### From a Local Clone

```bash
git clone https://github.com/Arham4/runescape-developer-docs-mcp.git
cd runescape-developer-docs-mcp
npm install
npm run build
```

Then point your MCP client to `node /absolute/path/to/runescape-developer-docs-mcp/dist/cli.js`.

<details>
<summary><strong>Client-specific setup snippets (Claude Desktop, Claude Code, Cursor, VS Code, Antigravity)</strong></summary>

- **Claude Code**:
  ```bash
  claude mcp add runescape-docs -- npx -y github:Arham4/runescape-developer-docs-mcp
  # or with Docker:
  claude mcp add runescape-docs -- docker run -i --rm runescape-developer-docs-mcp
  ```
- **Claude Desktop** (`claude_desktop_config.json`): paste [examples/mcp.npx.json](examples/mcp.npx.json) or [examples/mcp.docker.json](examples/mcp.docker.json).
- **Cursor** (`.cursor/mcp.json`): paste [examples/mcp.npx.json](examples/mcp.npx.json) or [examples/mcp.docker.json](examples/mcp.docker.json).
- **VS Code** (`.vscode/mcp.json`):
  ```json
  {
    "servers": {
      "runescape-docs": {
        "type": "stdio",
        "command": "npx",
        "args": ["-y", "github:Arham4/runescape-developer-docs-mcp"]
      }
    }
  }
  ```

</details>

---

## MCP Tools & Resources

### Tools

| Tool | Read-Only | Purpose |
| --- | --- | --- |
| `list_docs` | Yes | Browse all pages grouped by category (`core`, `game/config`, `ui`, `math`, `tutorial`, etc.) with section counts and top API symbols. |
| `search_docs` | Yes | BM25 + symbol search across all pages/sections. Splits `CamelCase`, `Dot.Notation`, and `!cheats`. Supports `category`, `onlyWithCode`, `groupBy`, and `limit`. |
| `get_doc` | Yes | Fetch clean Markdown for a single page (`path`, optional `section` or `sections[]`) or batch (`paths[]`, supporting `path#anchor`). Enforces `maxChars`/`maxTokens` with heading-boundary slicing, `offset` pagination, `relatedPaths`, and live `refresh`. |
| `get_doc_sections` | Yes | Instant Table of Contents (`#anchor`, heading level, char count, code indicator) for navigating large pages like `core/events.html` or `ui/component.html`. |
| `lookup_api` | Yes | Direct O(1) lookup for Lua modules, methods, events, configs, UI components, or cheat commands (e.g. `Player.GetRunEnergy`, `Event.NPCEntityAdded`, `ui.Button`, `!getcoord`). |
| `refresh_docs` | Sync | Checks upstream `developer.runescape.com` using conditional HTTP (`ETag` / `Last-Modified`) and updates the in-memory index and local cache. |

### Resources

| URI | MIME Type | Description |
| --- | --- | --- |
| `runescape-docs://llms.txt` | `text/markdown` | Concise `llms.txt` directory of all namespaces, guides, and API modules. |
| `runescape-docs://index` | `application/json` | Structured JSON catalog of indexed namespaces and pages. |
| `runescape-docs://page/{namespace}/{+path}` | `text/markdown` | Direct Markdown read for any page (e.g. `runescape-docs://page/rs/getting-started.html`). |

---

## Direct CLI Usage

You can also query the docs directly from your terminal:

```bash
# List pages in a category
node dist/cli.js list core

# Full-text search
node dist/cli.js search "NPCEntityAdded"

# Read a page or specific section
node dist/cli.js get getting-started.html
node dist/cli.js get core/events.html --section npcentityadded

# Direct API symbol lookup
node dist/cli.js lookup Player.GetRunEnergy

# Sync local cache from upstream
node dist/cli.js sync

# Run Streamable HTTP server
node dist/cli.js --transport http --host 127.0.0.1 --port 3000
```

---

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `MCP_TRANSPORT` | `stdio` | Transport mode: `stdio` or `http`. |
| `HOST` | `127.0.0.1` | Bind host for HTTP transport (`0.0.0.0` in Docker Compose). |
| `PORT` | `3000` | Listen port for HTTP transport. |
| `MCP_ALLOWED_HOSTS` | `localhost` (loopback) | Comma-separated allowed `Host` headers for HTTP DNS-rebinding protection. |
| `MCP_TRUST_PROXY` | `false` | Express `trust proxy` setting (e.g. `1`) when running behind Cloudflare/Nginx/Caddy. |
| `MCP_RATE_LIMIT_MAX` | `0` (disabled) | Max `/mcp` requests per window per non-loopback IP (`0` disables rate limiting for local instances). |
| `MCP_RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window length in milliseconds. |
| `MCP_RATE_LIMIT_HOURLY_MAX` | `0` (disabled) | Optional hourly `/mcp` request cap per non-loopback IP. |
| `MCP_MAX_CONCURRENT` | `0` (unlimited) | Optional global cap on concurrent in-flight `/mcp` requests. |
| `RS_DOCS_PUBLIC_READONLY` | `false` | Set `true` on public endpoints to disable `refresh_docs` and client-triggered `refresh=true`. |
| `RS_DOCS_CACHE_DIR` | OS cache dir | Writable directory for persisted `.json.gz` doc caches (`/data/cache` in Docker). |
| `RS_DOCS_BASE_URL` | `https://developer.runescape.com/rs/` | Override the default `rs` portal base URL. |
| `RS_DOCS_SOURCES` | Built-in `rs` | JSON array of `DocSource` definitions to extend or override namespaces. |
| `RS_DOCS_AUTO_REFRESH_TTL_SECONDS` | `0` | Optional non-blocking background refresh TTL in seconds (`86400` recommended for HTTP daemons). |

For the hardened public deployment override (`127.0.0.1` loopback port binding, rate limiting, and `RS_DOCS_PUBLIC_READONLY=true`), see [docker-compose.hosted.yml](docker-compose.hosted.yml):

```bash
docker compose -f docker-compose.yml -f docker-compose.hosted.yml up -d
```

See [.env.example](.env.example) for a complete template.

---

## Development

```bash
npm run typecheck   # Strict TypeScript check
npm run build       # Compile src/ -> dist/
npm test            # Run unit & MCP integration tests
npm run sync-docs   # Refresh data/rs.json.gz from developer.runescape.com
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines on adding namespaces and submitting changes.

## License

[MIT](LICENSE)
