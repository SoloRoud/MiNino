'use strict';
/**
 * Comprobación de errores de sintaxis (nivel 1: solo lectura, comandos FIJOS, nunca texto del modelo).
 * JS (node --check), JSON (en proceso), Python (ast.parse), C/C++ (-fsyntax-only).
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ToolError } = require('./registry');
const { which } = require('./process-manager');

function jsonError(text) {
  try {
    JSON.parse(text);
    return null;
  } catch (e) {
    const m = /position (\d+)/.exec(e.message);
    if (m) {
      const pos = Number(m[1]);
      const before = text.slice(0, pos);
      const line = before.split('\n').length;
      const col = pos - before.lastIndexOf('\n');
      return `${e.message} (línea ${line}, columna ${col})`;
    }
    return e.message;
  }
}

function registerCodeTools(tm, { guard, procs }) {
  tm.register({
    name: 'check_syntax',
    group: 'file',
    kind: 'file',
    level: 1,
    description: 'Comprueba errores de sintaxis de un archivo (JavaScript, JSON, Python, C, C++) sin ejecutarlo ni modificar nada.',
    parameters: { type: 'object', required: ['path'], properties: { path: { type: 'string', description: 'Archivo a comprobar.' } } },
    plan(args) {
      const r = guard.resolve(args.path, { mustExist: true });
      if (!fs.statSync(r.abs).isFile()) throw new ToolError('No es un archivo.');
      return { r, summary: `Comprobar sintaxis de ${path.basename(r.abs)}` };
    },
    async run(args, plan, ctx) {
      const file = plan.r.abs;
      const ext = path.extname(file).toLowerCase();
      const runFixed = async (argv) => {
        if (!which(argv[0], procs.getPath())) return null;
        const res = await procs.run({ argv, cwd: path.dirname(file), timeoutMs: 20000, signal: ctx.signal });
        return { ok: res.code === 0, output: `${res.stdout}${res.stderr}`.trim() };
      };
      let res;
      if (['.js', '.cjs', '.mjs'].includes(ext)) {
        res = await runFixed(['node', '--check', file]);
        if (!res) {
          try {
            new vm.Script(fs.readFileSync(file, 'utf8'), { filename: file }); // eslint-disable-line no-new
            res = { ok: true, output: '' };
          } catch (e) {
            res = { ok: false, output: `${e.name}: ${e.message}` };
          }
        }
      } else if (ext === '.json') {
        const err = jsonError(fs.readFileSync(file, 'utf8'));
        res = { ok: !err, output: err || '' };
      } else if (ext === '.py') {
        res = await runFixed(['python3', '-c', 'import ast,sys; ast.parse(open(sys.argv[1],encoding="utf-8").read(), sys.argv[1])', file]);
      } else if (['.c', '.h'].includes(ext)) {
        res = await runFixed(['cc', '-fsyntax-only', file]);
      } else if (['.cpp', '.cc', '.cxx', '.hpp'].includes(ext)) {
        res = await runFixed(['c++', '-fsyntax-only', '-std=c++17', file]);
      } else {
        throw new ToolError(`No sé comprobar la sintaxis de "${ext || 'sin extensión'}" directamente. Para TypeScript usa run_command con "npx tsc --noEmit"; para Java, "javac".`);
      }
      if (!res) throw new ToolError('No encuentro el compilador/intérprete necesario en este ordenador.');
      return {
        summary: `${path.basename(file)}: ${res.ok ? 'sin errores de sintaxis' : 'tiene errores'}`,
        data: { path: file, valid: res.ok },
        untrusted: res.output ? [{ source: `check_syntax:${path.basename(file)}`, text: res.output, maxChars: 6000 }] : [],
      };
    },
  });
}

module.exports = { registerCodeTools, jsonError };
