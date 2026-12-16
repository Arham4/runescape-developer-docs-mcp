# Contributing

Thank you for contributing to `runescape-developer-docs-mcp`!

## Development Setup

```bash
git clone https://github.com/Arham4/runescape-developer-docs-mcp.git
cd runescape-developer-docs-mcp
npm install
npm run typecheck
npm run build
npm test
```

## Refreshing the Bundled Documentation Snapshot

To fetch the latest pages from upstream (`https://developer.runescape.com/rs/`) and regenerate `data/rs.json.gz`:

```bash
npm run sync-docs -- --force
```

## Adding or Extending Documentation Namespaces

Documentation portals are modeled as `DocSource` entries in `src/docs/sources.ts` (`BUILTIN_SOURCES`). Each namespace maintains its own compressed snapshot under `data/<namespace>.json.gz`, its own cache file, and namespace-scoped search/lookup support.

To add another documentation portal:
1. Add a `DocSource` entry in `src/docs/sources.ts` (or test dynamically via `RS_DOCS_SOURCES`).
2. Run `npm run sync-docs -- --namespace <id> --force` to build `data/<id>.json.gz`.
3. Add or update unit tests in `tests/sources.test.ts` and run `npm test`.

## Commit Style

Use **imperative present tense without prefixes** for all commit messages:
- Good: `Add section pagination metadata to get_doc`
- Good: `Fix relative link resolution in nested UI tables`
- Avoid: `feat: ...`, `fix: ...`, `Added ...`
