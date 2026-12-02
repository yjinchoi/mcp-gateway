#!/usr/bin/env node
/**
 * Builds a Claude Desktop extension (.mcpb) that connects Claude Desktop to an MCP Gateway server.
 * Users install it by double-clicking the file and entering the server URL and API key.
 *
 *   node desktop-extension/build.mjs                                  # generic "MCP Gateway" extension
 *   node desktop-extension/build.mjs --name flextrip --display-name FlexTrip \
 *        --description "FlexTrip 여행 앱" --default-url https://gw.example.ts.net/mcp/flextrip \
 *        --author "FlexTrip" --icon path/to/icon.png --out dist/flextrip.mcpb
 *
 * The extension runs tools/mcp-stdio-bridge.mjs with Claude Desktop's built-in Node.js, so it
 * also works for gateways reachable only inside a private network or tailnet.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), [])
    .filter(([, v]) => v !== undefined),
);
const name = args.name ?? 'mcp-gateway';
if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(name)) throw new Error('--name must be lowercase letters, digits and dashes');
const displayName = args['display-name'] ?? 'MCP Gateway';
const out = path.resolve(args.out ?? path.join(root, 'dist', `${name}.mcpb`));

const manifest = {
  $schema: 'https://raw.githubusercontent.com/anthropics/mcpb/main/schemas/mcpb-manifest-latest.schema.json',
  manifest_version: '0.3',
  name,
  display_name: displayName,
  version: args.version ?? pkg.version,
  description: args.description ?? 'Connects Claude to an MCP server served through MCP Gateway (e.g. an iPhone app).',
  long_description:
    args['long-description'] ??
    [
      `Connects Claude Desktop to ${displayName} through an MCP Gateway.`,
      '',
      'Enter the MCP server URL (`https://<gateway>/mcp/<slug>`) and the agent API key (`mgw_key_…`) issued in the gateway admin UI.',
      'The key is stored by Claude Desktop as a secret and sent only to the gateway as a Bearer token.',
      'Works with gateways that are reachable only from this computer’s network or tailnet.',
    ].join('\n'),
  author: { name: args.author ?? 'MCP Gateway', url: 'https://github.com/yjinchoi/mcp-gateway' },
  repository: { type: 'git', url: 'https://github.com/yjinchoi/mcp-gateway' },
  homepage: 'https://github.com/yjinchoi/mcp-gateway',
  documentation: 'https://github.com/yjinchoi/mcp-gateway#claude-desktop',
  support: 'https://github.com/yjinchoi/mcp-gateway/issues',
  icon: 'icon.png',
  license: 'MIT',
  keywords: ['mcp', 'gateway', 'iphone', 'tailscale'],
  server: {
    type: 'node',
    entry_point: 'server/index.mjs',
    mcp_config: {
      command: 'node',
      args: ['${__dirname}/server/index.mjs', '${user_config.server_url}'],
      env: { MCP_GATEWAY_KEY: '${user_config.api_key}' },
    },
  },
  tools_generated: true,
  prompts_generated: true,
  compatibility: { platforms: ['darwin', 'win32', 'linux'], runtimes: { node: '>=18.0.0' } },
  user_config: {
    server_url: {
      type: 'string',
      title: 'MCP 서버 URL (MCP server URL)',
      description: 'Gateway 관리 UI의 「Agent용 MCP URL」. 예: https://gw.example.com/mcp/my-app',
      required: true,
      ...(args['default-url'] ? { default: args['default-url'] } : {}),
    },
    api_key: {
      type: 'string',
      title: 'API 키 (Agent API key)',
      description: 'Gateway 관리 UI의 「Agent API 키」에서 발급한 mgw_key_… 값',
      required: true,
      sensitive: true,
    },
  },
};

const build = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpb-build-'));
try {
  fs.mkdirSync(path.join(build, 'server'));
  fs.copyFileSync(path.join(root, 'tools', 'mcp-stdio-bridge.mjs'), path.join(build, 'server', 'index.mjs'));
  fs.copyFileSync(path.resolve(args.icon ?? path.join(here, 'icon.png')), path.join(build, 'icon.png'));
  fs.writeFileSync(path.join(build, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const mcpb = path.join(root, 'node_modules', '.bin', 'mcpb');
  execFileSync(mcpb, ['validate', path.join(build, 'manifest.json')], { stdio: 'inherit' });
  execFileSync(mcpb, ['pack', build, out], { stdio: 'inherit' });
  console.log(`\nwrote ${path.relative(process.cwd(), out)}`);
} finally {
  fs.rmSync(build, { recursive: true, force: true });
}
