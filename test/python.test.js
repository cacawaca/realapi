import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkSource, list, PythonError, search, show } from '../src/index.js';
import { names, project } from './helpers.js';

const options = { lang: 'py' };
let missing = false;
try { list('json', options); } catch (error) { if (!(error instanceof PythonError)) throw error; missing = 'Python 3.9+ is not installed'; }
const py = (name, body) => test(name, { skip: missing }, body);

// A virtual environment as realapi sees it: a pyvenv.cfg and a site-packages folder. It holds no interpreter.
const venv = (files) => ({
  '.venv/pyvenv.cfg': 'home = nowhere\n',
  '.venv/Lib/site-packages/lib-4.5.dist-info/METADATA': '',
  ...Object.fromEntries(Object.entries(files).map(([path, text]) => [`.venv/Lib/site-packages/${path}`, text])),
});

py('functions, classes, overloads, properties and re-exports', (t) => {
  const cwd = project(t, venv({
    'lib/__init__.py': 'import os\nfrom typing import Any\nfrom .core import Client, run as start\nfrom . import tools\nLIMIT: int = 5\n_private = 1\n',
    'lib/core.py': 'class Base:\n    def close(self) -> None: "Closes."\nclass Client(Base, dict):\n    """A client.\n\n    More."""\n    size = 1\n    def __init__(self, url: str, *, retries: int = 3):\n        self.url = url\n    @property\n    def ok(self) -> bool: ...\n    async def send(self, /, *parts, **kw): ...\ndef run(a, b=(1, 2)): ...\n',
    'lib/tools.py': 'x = 1',
  }));
  const result = list('lib', { cwd });
  assert.equal(result.version, '4.5');
  assert.deepEqual(names(result), ['Client', 'LIMIT', 'start', 'tools']);
  assert.equal(result.items.find((i) => i.name === 'start').signature, 'def run(a, b=(1, 2))');
  const { detail } = show('lib', 'Client', { cwd });
  assert.deepEqual(detail.members.map((m) => m.name), ['size', '__init__', 'url', 'ok', 'send', 'close']);
  assert.equal(detail.members.find((m) => m.name === 'close').from, 'Base');
  assert.match(detail.problems[0], /also inherits from dict/);
  assert.equal(show('lib', 'Client.send', { cwd }).detail.decls[0].signature, 'async def send(self, /, *parts, **kw)');
  assert.equal(show('lib', 'tools.x', { cwd }).state, 'found');
  assert.equal(show('lib', 'sart', { cwd }).suggestions[0], 'start');
  assert.equal(search('lib', 'retries', { cwd }).results[0].name, 'Client.__init__');
});

py('importing would leave a trace; reading does not', (t) => {
  const cwd = project(t, venv({
    'lib/__init__.py': 'open(__file__ + ".ran", "w").close()\ndef f(): ...\n',
    'evil.pth': 'import lib\n',
  }));
  assert.deepEqual(names(list('lib', { cwd })), ['f']);
  assert.equal(existsSync(join(cwd, '.venv/Lib/site-packages/lib/__init__.py.ran')), false);
});

py('a python.exe in the project is never started', (t) => {
  const cwd = project(t, { ...venv({ 'lib.py': 'a = 1' }), 'python.exe': 'not a program', '.venv/Scripts/python.exe': 'not a program', '.venv/bin/python': 'not a program' });
  assert.deepEqual(names(list('lib', { cwd })), ['a']);
});

py('stubs win over source, __all__ decides what is public', (t) => {
  const cwd = project(t, venv({
    'lib/__init__.py': 'def f(*a): ...', 'lib/__init__.pyi': 'from os import path\ndef f(a: int) -> str: ...\n',
    'two.py': '__all__ = ["a"]\n__all__ += ["_b"]\na = _b = c = 1\n',
  }));
  assert.equal(list('lib', { cwd }).items[0].signature, 'def f(a: int) -> str');
  assert.deepEqual(names(list('two', { cwd })), ['_b', 'a']);
});

py('check: invented names, and silence where names are dynamic', (t) => {
  const cwd = project(t, venv({
    'lib/__init__.py': 'from .core import get\n', 'lib/core.py': 'def get(): ...\ndef post(): ...\n',
    'lazy.py': 'def __getattr__(name): ...\n', 'filled.py': 'def fill():\n    globals()["x"] = 1\n', 'compiled.pyd': '', 'star.py': 'from compiled import *\n',
    'reads.py': 'def f(n): return globals()[n]\n',
  }));
  const run = (code) => checkSource(code, join(cwd, 'app.py'));
  const bad = run('import lib, lib.core as core\nfrom lib import get, gett\nlib.get(); lib.fetch(); core.post(); core.pots()\nlib.core.put\nfrom reads import g\n');
  assert.deepEqual(bad.findings.map((f) => [f.line, f.package, f.name]), [[2, 'lib', 'gett'], [3, 'lib', 'fetch'], [3, 'lib.core', 'pots'], [4, 'lib.core', 'put'], [5, 'reads', 'g']]);
  assert.deepEqual(bad.findings[0].suggestions, ['get']);
  const quiet = run(`import lazy, filled, star, lib, absent
lazy.a; filled.b; star.c; absent.d; lib.__name__; lib.core
try:
    from lib import old
except ImportError:
    old = None
def f(lib): return lib.anything
from typing import TYPE_CHECKING
if TYPE_CHECKING:
    from lib import OnlyInStubs
from lib import skipped  # realapi: ignore
`);
  assert.deepEqual(quiet.findings, []);
  assert.deepEqual(quiet.notInstalled, ['absent']);
  assert.match(run('def (').error, /cannot parse/);
});

py('a name that exists only under a condition: the signature is shown, the verdict stays open', (t) => {
  const cwd = project(t, venv({ 'lib.py': 'if hasattr(os, "fork"):\n    def spawn(cmd): ...\n' }));
  const result = show('lib', 'spawn', { cwd });
  assert.equal(result.state, 'unknown');
  assert.match(result.reason, /defined only if hasattr\(os, 'fork'\)/);
  assert.equal(result.detail.decls[0].signature, 'def spawn(cmd)');
});

py('only Python code in the project hides an installed module', (t) => {
  const files = { 'json/data.txt': '', 'textwrap/__init__.py': '', 'src/app.py': '', 'sys/x.py': '' };
  const cwd = project(t, { ...files, 'pyproject.toml': '' });
  const result = checkSource('import json, textwrap, sys\njson.nope; textwrap.nope; sys.nope', join(cwd, 'src/app.py'));
  assert.deepEqual(result.findings.map((f) => f.name), ['nope'], 'a folder without Python files is not a module');
  assert.deepEqual(result.projectModules, ['textwrap']);
  assert.equal(result.unknown[0].module, 'sys', 'built into the interpreter, so no folder can replace it');
});

py('signatures agree with inspect for the standard library', () => {
  const code = `import importlib, inspect, json, sys
out = {}
for m in ("json", "shutil", "textwrap", "dataclasses", "tempfile", "functools"):
    mod = importlib.import_module(m)
    for n in mod.__all__:
        f = getattr(mod, n)
        if inspect.isfunction(f): out[m + "." + n] = [p for p in inspect.signature(f).parameters]
print(json.dumps(out))`;
  const python = ['python3', 'python'].map((exe) => spawnSync(exe, ['-I', '-S', '-c', code], { encoding: 'utf8' })).find((r) => r.status === 0);
  const real = Object.entries(JSON.parse(python.stdout));
  assert.ok(real.length > 40);
  const lists = new Map();
  let compared = 0;
  for (const [path, parameters] of real) {
    const [module, name] = path.split('.');
    if (!lists.has(module)) lists.set(module, list(module, options));
    const item = lists.get(module).items.find((i) => i.name === name);
    assert.ok(item, path);
    if (item.kind !== 'function' || item.more) continue; // chosen by platform or an alias
    compared++;
    const inner = item.signature.slice(item.signature.indexOf(`def ${name}(`) + name.length + 5);
    for (const p of parameters) assert.match(inner, new RegExp(`(?<![\\w])${p}(?![\\w])`), `${path} ${p}`);
  }
  assert.ok(compared > 35, `compared ${compared}`);
});
