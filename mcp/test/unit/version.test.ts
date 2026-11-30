import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Installed plugins only update when plugin.json's version changes, and the server reports its own version,
// so every copy of the version string has to move together.
const MCP = path.resolve(import.meta.dirname, '../..');
const PLUGIN_JSON = path.resolve(MCP, '../plugins/defold/.claude-plugin/plugin.json');
const MARKETPLACE_JSON = path.resolve(MCP, '../.claude-plugin/marketplace.json');

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

describe('version strings', () => {
  const pluginVersion: string = readJson(PLUGIN_JSON).version;

  it('plugin.json has a semver version', () => {
    expect(pluginVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('package.json and package-lock.json match plugin.json', () => {
    const lock = readJson(path.join(MCP, 'package-lock.json'));
    expect(readJson(path.join(MCP, 'package.json')).version).toBe(pluginVersion);
    expect(lock.version).toBe(pluginVersion);
    expect(lock.packages[''].version).toBe(pluginVersion);
  });

  it('SERVER_VERSION matches plugin.json', () => {
    const source = fs.readFileSync(path.join(MCP, 'src/server.ts'), 'utf8');
    expect(/export const SERVER_VERSION = '([^']+)'/.exec(source)?.[1]).toBe(pluginVersion);
  });

  it('the marketplace entry does not set its own version', () => {
    // plugin.json wins; a second copy here only drifts and makes `claude plugin validate` report a mismatch.
    const entry = readJson(MARKETPLACE_JSON).plugins.find((p: { name: string }) => p.name === 'defold');
    expect(entry).toBeDefined();
    expect(entry.version).toBeUndefined();
  });
});
