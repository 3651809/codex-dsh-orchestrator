#!/usr/bin/env node
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SERVER_NAME = 'dsh-orchestrator';

// Explicit allowlist of shared content copied into the standalone plugin.
const ALLOWED_TREES = ['src', 'skills/dsh-orchestrate', 'rules'];
const ALLOWED_FILES = [
  ['LICENSE', 'LICENSE'],
  ['codex/.codex-plugin/plugin.json', '.codex-plugin/plugin.json'],
];

const DENY_NAMES = new Set(['.git', 'node_modules', '.DS_Store']);
const DENY_SUFFIXES = ['.log', '.tmp', '.ndjson', '.pem', '.key', '.p12', '.pfx'];
const DENY_PATTERNS = [/^\.env($|\.)/i, /^id_(rsa|dsa|ecdsa|ed25519)/i];

function isDenied(name) {
  return (
    DENY_NAMES.has(name) ||
    DENY_PATTERNS.some((pattern) => pattern.test(name)) ||
    DENY_SUFFIXES.some((suffix) => name.toLowerCase().endsWith(suffix))
  );
}

function assertInsideRepo(sourcePath) {
  const relative = path.relative(repoRoot, sourcePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Refusing to copy path outside repository: ${sourcePath}`);
  }
}

function isWithin(basePath, targetPath) {
  const relative = path.relative(basePath, targetPath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

// Reject symlinks on the base directory and every existing path component down to
// the target before writing into or cleaning a generated path.
function assertNoSymlinkPath(basePath, targetPath, label) {
  const base = path.resolve(basePath);
  const target = path.resolve(targetPath);
  if (!isWithin(base, target)) {
    throw new Error(`Refusing ${label} path outside expected root: ${target}`);
  }

  const relative = path.relative(base, target);
  const segments = relative ? relative.split(path.sep) : [];

  let current = base;
  const checkComponent = (candidate) => {
    if (!existsSync(candidate)) return false;
    const stats = lstatSync(candidate);
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing symlinked ${label} path: ${candidate}`);
    }
    return true;
  };

  if (!checkComponent(current)) return;
  for (const segment of segments) {
    current = path.join(current, segment);
    if (!checkComponent(current)) break;
  }
}

function readJson(relativePath) {
  const filePath = path.join(repoRoot, relativePath);
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in ${relativePath}: ${error.message}`);
  }
}

function writeJson(filePath, data, safetyBase, label) {
  assertNoSymlinkPath(safetyBase, filePath, label);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function copyTree(sourceDir, destDir) {
  assertInsideRepo(sourceDir);
  if (!existsSync(sourceDir)) {
    throw new Error(`Missing allowlisted directory: ${path.relative(repoRoot, sourceDir)}`);
  }
  const sourceStat = lstatSync(sourceDir);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new Error(`Expected a real directory: ${path.relative(repoRoot, sourceDir)}`);
  }

  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (isDenied(entry.name)) continue;
    const from = path.join(sourceDir, entry.name);
    const to = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink: ${path.relative(repoRoot, from)}`);
    }
    if (entry.isDirectory()) {
      copyTree(from, to);
    } else if (entry.isFile()) {
      copyFileSync(from, to);
    }
  }
}

function copyFile(relativeSource, relativeDest, pluginOut) {
  const source = path.join(repoRoot, relativeSource);
  const dest = path.join(pluginOut, relativeDest);
  assertInsideRepo(source);
  if (!existsSync(source)) {
    throw new Error(`Missing allowlisted file: ${relativeSource}`);
  }
  const sourceStat = lstatSync(source);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error(`Expected a real file: ${relativeSource}`);
  }
  if (relativeSource.endsWith('.json')) {
    JSON.parse(readFileSync(source, 'utf8'));
  }
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(source, dest);
}

function buildMcpConfig(pluginOut) {
  const template = readJson('codex/.mcp.json');
  const server = template?.mcpServers?.[MCP_SERVER_NAME];
  if (!server || typeof server !== 'object' || Array.isArray(server)) {
    throw new Error(`codex/.mcp.json must define mcpServers.${MCP_SERVER_NAME}`);
  }
  if (typeof server.command !== 'string' || server.command.length === 0) {
    throw new Error(`codex/.mcp.json must define a command for ${MCP_SERVER_NAME}`);
  }

  // Codex CLI does not expand plugin placeholders in MCP args, so embed the
  // absolute generated server path at build time.
  const built = JSON.parse(JSON.stringify(template));
  built.mcpServers[MCP_SERVER_NAME].args = [path.join(pluginOut, 'src', 'server.mjs')];
  return built;
}

function buildMarketplace() {
  const marketplace = readJson('codex/marketplace.json');
  if (
    !marketplace ||
    typeof marketplace !== 'object' ||
    typeof marketplace.name !== 'string' ||
    !Array.isArray(marketplace.plugins)
  ) {
    throw new Error('codex/marketplace.json must define a name and a plugins array');
  }
  return marketplace;
}

function main() {
  const flags = process.argv.slice(2);
  for (const flag of flags) {
    if (flag !== '--user') {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  const userMode = flags.includes('--user');

  const codexHome = path.resolve(
    process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
  );
  const safetyBase = userMode ? codexHome : path.join(repoRoot, 'dist');
  const destRoot = userMode
    ? path.join(codexHome, 'dsh-marketplace')
    : path.join(repoRoot, 'dist', 'codex');
  const pluginOut = path.join(destRoot, 'plugins', MCP_SERVER_NAME);
  const marketplaceDest = path.join(destRoot, '.agents', 'plugins', 'marketplace.json');

  // Validate every generated location before touching the filesystem.
  assertNoSymlinkPath(safetyBase, destRoot, 'marketplace output');
  assertNoSymlinkPath(safetyBase, pluginOut, 'plugin output');
  assertNoSymlinkPath(safetyBase, marketplaceDest, 'marketplace manifest');

  const marketplace = buildMarketplace();
  const mcpConfig = buildMcpConfig(pluginOut);

  // Only the generated plugin directory is replaced; never delete destRoot or
  // any unrelated directory in the user's marketplace.
  if (existsSync(pluginOut)) {
    const pluginStats = lstatSync(pluginOut);
    if (!pluginStats.isDirectory()) {
      throw new Error(`Expected generated plugin directory: ${pluginOut}`);
    }
    rmSync(pluginOut, { recursive: true, force: true });
  }
  mkdirSync(pluginOut, { recursive: true });

  for (const tree of ALLOWED_TREES) {
    copyTree(path.join(repoRoot, tree), path.join(pluginOut, tree));
  }
  for (const [relativeSource, relativeDest] of ALLOWED_FILES) {
    copyFile(relativeSource, relativeDest, pluginOut);
  }
  writeJson(path.join(pluginOut, '.mcp.json'), mcpConfig, safetyBase, 'plugin MCP config');
  writeJson(marketplaceDest, marketplace, safetyBase, 'marketplace manifest');

  const displayPlugin = userMode ? pluginOut : path.relative(repoRoot, pluginOut);
  const displayMarketplace = userMode
    ? marketplaceDest
    : path.relative(repoRoot, marketplaceDest);
  console.log(`Built Codex plugin at ${displayPlugin}`);
  console.log(`Wrote marketplace manifest at ${displayMarketplace}`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
