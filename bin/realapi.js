#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkFiles, formatCheck, formatList, formatSearch, formatShow, list, NotFound, PythonError, search, show } from '../src/index.js';
import { serve } from '../src/mcp.js';

const USAGE = `realapi - the API of the package version that is really installed

Usage:
  realapi list <package>                 exports with signatures, file and line
  realapi show <package> <symbol>        one symbol: signature, docs, members (also Class.member, namespace.name)
  realapi search <package> <words>...    exports and class members that match all words
  realapi check <file|folder>...         names your code imports that the installed packages do not have
  realapi mcp                            the same as an MCP server on stdin/stdout

<package> is what you would import: zod, zod/v4, @scope/name, node:fs, requests, os.path.
npm packages are looked up first, then Python. Force one with --lang, npm:name or py:name.

Options:
  --dir <folder>     look for packages from this folder (default: the current one)
  --lang js|py       only npm or only Python
  --python <exe>     use this Python and its packages instead of .venv or the Python on PATH
  --all              list: signatures for everything, also types
  --verbose          check: also list the names that could not be decided
  --json             machine-readable output
  --version, --help

Packages are only read, never imported or run. No network.

Exit codes: 0 ok, 1 not found or problems found, 2 bad usage or unreadable input.
`;

class UsageError extends Error {}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: 'string' }, lang: { type: 'string' }, python: { type: 'string' }, all: { type: 'boolean' }, verbose: { type: 'boolean' },
      json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.version) { console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version); return 0; }
  if (values.help) { process.stdout.write(USAGE); return 0; }
  const [command, ...args] = positionals;
  if (values.lang && !['js', 'py'].includes(values.lang)) throw new UsageError('--lang must be js or py.');
  const options = { cwd: resolve(values.dir ?? '.'), lang: values.lang, python: values.python };
  if (!statSync(options.cwd).isDirectory()) throw new UsageError(`--dir: ${values.dir} is not a folder.`);
  const print = (result, format) => console.log(values.json ? JSON.stringify(result, null, 2) : format(result, values));
  const need = (count, usage) => { if (count) throw new UsageError(`Usage: realapi ${usage}`); };

  switch (command) {
    case 'list': need(args.length !== 1, 'list <package>'); print(list(args[0], options), formatList); return 0;
    case 'show': {
      need(args.length !== 2, 'show <package> <symbol>');
      const result = show(args[0], args[1], options);
      print(result, formatShow);
      return result.state === 'found' ? 0 : 1;
    }
    case 'search': {
      need(args.length < 2, 'search <package> <words>...');
      const result = search(args[0], args.slice(1).join(' '), options);
      print(result, formatSearch);
      return result.results.length ? 0 : 1;
    }
    case 'check': {
      need(!args.length, 'check <file|folder>...');
      const result = checkFiles(args, options);
      print(result, formatCheck);
      if (result.files.some((f) => f.error)) return 2;
      return result.files.some((f) => f.findings.length) ? 1 : 0;
    }
    case 'mcp': need(args.length, 'mcp'); await serve(options); return 0;
    case undefined: process.stderr.write(USAGE); return 2;
    default: throw new UsageError(`Unknown command "${command}". See realapi --help.`);
  }
}

// `realapi list x | head` closes the pipe early.
process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; process.exit(); });

try {
  process.exitCode = await main();
} catch (error) {
  if (error.code?.startsWith?.('ERR_PARSE_ARGS')) console.error(`${error.message}\n\n${USAGE}`);
  else if (error instanceof UsageError || error instanceof PythonError) console.error(error.message);
  else if (error instanceof NotFound) console.error(error.message);
  else if (error.code === 'ENOENT') console.error(`No such file or folder: ${error.path}`);
  else if (error.path) console.error(`Cannot read ${error.path}: ${error.code}`);
  else console.error(error);
  process.exitCode = error instanceof NotFound ? 1 : 2;
}
