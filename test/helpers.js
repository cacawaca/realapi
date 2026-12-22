import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Writes files into a new folder that is removed after the test. */
export function project(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'realapi-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

/** A package with one types file. */
export const pkg = (types, more = {}) => ({
  'node_modules/lib/package.json': { name: 'lib', version: '1.2.3', types: 'index.d.ts', ...more },
  'node_modules/lib/index.d.ts': types,
});

export const names = (result) => result.items.map((i) => i.name).sort();

const BIN = fileURLToPath(new URL('../bin/realapi.js', import.meta.url));
export const run = (args, cwd, input) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', input });
