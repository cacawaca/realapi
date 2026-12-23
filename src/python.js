/** Finds Python and the installed packages, and asks reader.py. No package is ever imported. */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const READER = fileURLToPath(new URL('./reader.py', import.meta.url));
// -I ignores PYTHON* variables and the current folder; -S does not run .pth files, which may contain code of packages.
const ISOLATED = ['-I', '-S'];
const PROBE = 'import sys,json,os,site;assert sys.version_info>=(3,9);print(json.dumps([os.path.dirname(os.__file__),sys.path,site.getsitepackages(),site.getusersitepackages()]))';

export class PythonError extends Error {}

const isFolder = (path) => { try { return statSync(path).isDirectory(); } catch { return false; } };

// Looked up by hand: Windows would otherwise start a python.exe from the current folder first.
function onPath(command) {
  const names = process.platform === 'win32' ? [`${command}.exe`] : [command];
  return (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).flatMap((dir) => names.map((n) => join(dir, n))).filter((p) => existsSync(p));
}

const interpreters = new Map();

/** { exe, stdlib: string[], site: string[] } of the first Python 3.9+ that works. */
function interpreter(explicit) {
  const key = explicit ?? '';
  if (interpreters.has(key)) return interpreters.get(key);
  for (const exe of explicit ? [resolve(explicit)] : [...onPath('python3'), ...onPath('python')]) {
    const run = spawnSync(exe, [...ISOLATED, '-c', PROBE], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
    if (run.status !== 0) continue;
    try {
      const [library, path, site, user] = JSON.parse(run.stdout);
      const found = { exe, stdlib: [library, ...path.filter((p) => !/\.zip$/.test(p) && !/(site|dist)-packages/.test(p))], site: [user, ...site] };
      interpreters.set(key, found);
      return found;
    } catch { /* not a Python that answers as expected */ }
  }
  throw new PythonError(explicit ? `${explicit} is not a working Python 3.9 or newer.` : 'Python 3.9 or newer was not found on PATH; it is needed to read Python packages.');
}

/** The virtual environment in use: --venv, VIRTUAL_ENV, CONDA_PREFIX, or .venv / venv in the folder or above it. */
export function environment(cwd) {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    for (const name of ['.venv', 'venv', 'env']) if (existsSync(join(dir, name, 'pyvenv.cfg'))) return join(dir, name);
    if (dirname(dir) === dir) break;
  }
  return process.env.VIRTUAL_ENV || process.env.CONDA_PREFIX || null;
}

function sitePackages(env) {
  const found = [join(env, 'Lib', 'site-packages')];
  for (const lib of ['lib', 'lib64']) {
    try { for (const d of readdirSync(join(env, lib))) if (/^python\d/.test(d)) found.push(join(env, lib, d, 'site-packages')); } catch { /* the other layout */ }
  }
  return found.filter(isFolder);
}

// Editable installs add folders through .pth files. Only plain paths are read; lines with code are ignored.
function linked(folder) {
  let files = [];
  try { files = readdirSync(folder).filter((f) => f.endsWith('.pth')); } catch { return []; }
  return files.flatMap((f) => {
    try { return readFileSync(join(folder, f), 'utf8').split(/\r?\n/).filter((l) => l.trim() && !/^(?:#|import[ \t])/.test(l)).map((l) => resolve(folder, l.trim())).filter(isFolder); } catch { return []; }
  });
}

export function searchPaths(cwd, explicit) {
  const python = interpreter(explicit);
  const env = explicit ? null : environment(cwd);
  let site = env ? sitePackages(env) : python.site;
  let config = '';
  if (env) {
    try { config = readFileSync(join(env, 'pyvenv.cfg'), 'utf8'); } catch { /* conda */ }
    if (/^include-system-site-packages\s*=\s*true/im.test(config)) site = [...site, ...python.site];
  }
  // Code behind `if sys.version_info ...` depends on the Python of the environment, which need not be the one that reads it.
  const version = env ? /^version(?:_info)?\s*=\s*(\d+)\.(\d+)/m.exec(config)?.slice(1).map(Number) ?? null : undefined;
  return { python, env, version, paths: [...site, ...site.flatMap(linked), ...python.stdlib] };
}

/** Sends one request to reader.py. */
export function askPython(request, { cwd, python: explicit } = {}) {
  const { python, env, version, paths } = searchPaths(cwd, explicit);
  const run = spawnSync(python.exe, [...ISOLATED, READER], {
    input: JSON.stringify({ ...request, paths, version }), encoding: 'utf8', timeout: 120_000, maxBuffer: 256 * 1024 * 1024, windowsHide: true, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (run.status !== 0) throw new PythonError(`The Python reader failed: ${(run.stderr || run.error?.message || `exit code ${run.status}`).trim().split('\n').at(-1)}`);
  return { ...JSON.parse(run.stdout), env, paths };
}
