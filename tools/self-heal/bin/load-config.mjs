#!/usr/bin/env node
// Merge kit defaults with a repo overlay and emit the resolved config as JSON,
// plus a few derived values ("computed") the workflows consume directly.
//
// usage: load-config.mjs <defaults.yml> [overlay.yml] > config.json
// YAML is parsed with `yq` (preinstalled on GitHub runners) or js-yaml as fallback.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// Arrays an overlay APPENDS to instead of replacing: guardrails (so a repo can add rules but never
// drop the kit's), and the firewall allowlist (so a repo adds its endpoints to what the kit needs).
const SAFETY_FLOOR = [
  'guard.protected_paths',
  'guard.forbidden_patterns',
  'guard.test_file_patterns',
  'heal.protected_branches',
  'migrations.protected_paths',
  'sandbox.allowed_endpoints',
];

export function parseYaml(file) {
  try {
    return JSON.parse(execFileSync('yq', ['-o=json', '.', file], { encoding: 'utf8' })) ?? {};
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const yaml = createRequire(`${process.cwd()}/`)('js-yaml');
    return yaml.load(readFileSync(file, 'utf8')) ?? {};
  }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

export function deepMerge(base, over) {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
  return out;
}

const get = (o, path) => path.split('.').reduce((a, k) => a?.[k], o);
const set = (o, path, v) => {
  const keys = path.split('.');
  const last = keys.pop();
  keys.reduce((a, k) => (a[k] ??= {}), o)[last] = v;
};

export function resolve(defaults, overlay = {}) {
  const cfg = deepMerge(defaults, overlay);
  for (const path of SAFETY_FLOOR) {
    set(cfg, path, [...new Set([...(get(defaults, path) ?? []), ...(get(overlay, path) ?? [])])]);
  }
  // Every route inherits route_defaults; a route an overlay adds needs only what differs.
  cfg.routes = Object.fromEntries(
    Object.entries(cfg.routes ?? {}).map(([name, r]) => [name, deepMerge(structuredClone(cfg.route_defaults), r ?? {})]),
  );
  const tools = (extra) => [...new Set([...cfg.agent.base_tools, 'Edit', 'Write', ...extra])].join(',');
  cfg.computed = {
    plugins: cfg.agent.plugins.join('\n'),
    marketplaces: cfg.agent.marketplaces.join('\n'),
    route_tools: Object.fromEntries(Object.entries(cfg.routes).map(([n, r]) => [n, tools(r.allowed_tools)])),
    migrations_tools: tools(cfg.migrations.allowed_tools),
    // Read-only agents still need Write for their verdict file; the hook limits it to that file.
    review_tools: [...new Set([...cfg.agent.base_tools, 'Write'])].join(','),
    triage_tools: [...new Set([...cfg.agent.base_tools, 'Write'])].join(','),
    allowed_endpoints: (cfg.sandbox?.allowed_endpoints ?? []).join(' '),
  };
  return cfg;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [defaultsFile, overlayFile] = process.argv.slice(2);
  const overlay = overlayFile && existsSync(overlayFile) ? parseYaml(overlayFile) : {};
  process.stdout.write(JSON.stringify(resolve(parseYaml(defaultsFile), overlay)));
}
