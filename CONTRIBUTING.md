# Contributing

Thanks for contributing to `codex-dsh-orchestrator` (Codex distribution of `dsh-orchestrator`)!

## Local Setup

Requires **Node.js ≥ 22**, **Git**, the **Codex CLI**, and `dsh` on PATH for manual runs. No `npm install` is needed; the plugin has zero runtime dependencies.

```bash
# Run unit & mock-DSH end-to-end tests, including the isolated Codex marketplace build
npm test

# Check your local environment (Node, Git, dsh, API key, Docker)
npm run doctor
```

Build and inspect the Codex marketplace output locally:

```bash
# Repository-local output under dist/codex
npm run build:codex

# User-level output under $CODEX_HOME/dsh-marketplace (default ~/.codex)
node scripts/build-codex.mjs --user
```

`dist/` is generated and must not be committed. The repository-local build embeds an absolute `src/server.mjs` path in `.mcp.json`, so rebuild after moving the checkout.

## Before Publishing Your Fork

1. Update Codex package metadata in `codex/.codex-plugin/plugin.json` with your own `author`, `repository`, and `homepage` (`https://` URLs only, no placeholders).
2. Keep the plugin server name `dsh-orchestrator` in `codex/.mcp.json` and the matching entry in `codex/marketplace.json`.
3. Keep `skills/<name>/SKILL.md` `name` matching its directory name and body under 24 KB.
4. Never commit API keys, credentials, machine-specific local paths, logs, `.env` files, or generated `dist/` output.
5. Run `npm test` and `npm run build:codex` before submitting.

## Adding New Runners (Phase 2/3)

Implement the `runTask(options)` contract documented in `src/runners/interface.mjs` (for example `src/runners/sdk.mjs` targeting `dsh --profile sdk` / `sdk-minimal`) without breaking the existing MCP tool schemas.
