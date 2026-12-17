'use strict';
/**
 * Herramientas de terminal controlada.
 * - Sin shell: el texto se tokeniza y se ejecuta como argv (tokenize/classify en command-parser).
 * - El directorio de trabajo SIEMPRE está dentro de una carpeta autorizada.
 * - Los argumentos de ruta de los comandos de archivos (ls, cat, cp, mv, rm…) también se validan.
 * - Nivel 1: consultas (ls, pwd, git status, --version). Nivel 2: el resto. Nivel 3: borrados/administración.
 * - Comandos administrativos (sudo, etc.) bloqueados: el usuario los ejecuta él mismo si quiere.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ToolError } = require('./registry');
const { tokenize, classify } = require('./command-parser');

const LONG_RUNNING = [
  /^(npm|pnpm|yarn|bun) (run )?(dev|start|serve|watch)\b/,
  /^npx (vite|next|nodemon|serve|http-server)\b/,
  /^(vite|nodemon|http-server|live-server)\b/,
  /^python3? -m http\.server\b/,
  /^(flask|uvicorn|rails|php -S)\b/,
];

const quoteArg = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
const show = (argv) => argv.map(quoteArg).join(' ');

function registerTerminalTools(tm, { guard, procs, settings }) {
  const S = (description) => ({ type: 'string', description });

  const resolveCwd = (cwd) => {
    const r = guard.resolve(cwd || '.', { mustExist: true });
    if (!fs.statSync(r.abs).isDirectory()) throw new ToolError('El directorio de trabajo no es una carpeta.');
    return r;
  };

  const prepare = (command, cwdArg) => {
    const argv = tokenize(command);
    const c = classify(argv);
    if (c.blocked) throw new ToolError(c.reason, 'blocked');
    const cwd = resolveCwd(cwdArg);
    const mutating = !['ls', 'cat', 'head', 'tail', 'wc', 'find'].includes(path.basename(argv[0]));
    for (const p of c.pathArgs) {
      if (p === '-' || p === '.') continue;
      guard.resolve(p, { cwd: cwd.abs, forWrite: mutating, mustExist: false });
    }
    // Cualquier ruta absoluta suelta (o tras -C / --opcion=) también debe estar autorizada.
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      const val = a.startsWith('--') && a.includes('=') ? a.slice(a.indexOf('=') + 1) : a;
      if (val.startsWith('/') || val === '~' || val.startsWith('~/')) {
        guard.resolve(val, { cwd: cwd.abs, mustExist: false });
      }
      if ((a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--prefix') && argv[i + 1]) {
        guard.resolve(argv[i + 1], { cwd: cwd.abs, mustExist: false });
      }
    }
    return { argv, c, cwd };
  };

  tm.register({
    name: 'run_command',
    group: 'terminal',
    kind: 'command',
    level: 2,
    description:
      'Ejecuta UN comando (sin shell: nada de |, >, &&, ; ni $VAR) en una carpeta autorizada y devuelve su salida. Ej.: "npm install", "git status", "python3 main.py", "npm test". Para servidores que no terminan usa start_process.',
    parameters: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', maxLength: 4000, description: 'Comando completo, p. ej. "npm install express".' },
        cwd: S('Carpeta de trabajo (por defecto la primera carpeta autorizada).'),
        timeout_seconds: { type: 'integer', minimum: 5, maximum: 900 },
      },
    },
    plan(args) {
      const { argv, c, cwd } = prepare(args.command, args.cwd);
      const cmdline = show(argv);
      const hint = LONG_RUNNING.some((re) => re.test(cmdline)) ? '\n\nAviso: parece un proceso que no termina; quizá convenga start_process.' : '';
      return {
        level: c.level,
        group: 'terminal',
        scope: `${c.scope}@${cwd.root}`,
        grantLabel: `Ejecutar "${c.scope.slice(4)}" en ${cwd.root}`,
        summary: `${c.level >= 3 ? '⚠️ ' : ''}Ejecutar: ${cmdline.slice(0, 160)}`,
        preview: { type: 'command', text: `$ ${cmdline}\n\nCarpeta: ${cwd.abs}\nTipo: ${c.label}${hint}` },
        argv,
        cwd,
        category: c.category,
        logArgs: { command: cmdline, cwd: cwd.abs, category: c.category },
      };
    },
    async run(args, plan, ctx) {
      const max = settings.get().tools.maxCommandSeconds;
      const timeoutMs = Math.min(max, args.timeout_seconds || max) * 1000;
      let r;
      try {
        r = await procs.run({ argv: plan.argv, cwd: plan.cwd.abs, timeoutMs, signal: ctx.signal });
      } catch (e) {
        if (e.code === 'ENOENT_BIN' || e.code === 'ENOENT') throw new ToolError(e.message.includes('PATH') ? e.message : `No se pudo lanzar: ${e.message}`);
        throw e;
      }
      if (r.cancelled) throw new ToolError('Operación cancelada.');
      const cmdline = show(plan.argv);
      const status = r.timedOut ? `cortado tras ${Math.round(timeoutMs / 1000)} s (límite de tiempo)` : `código de salida ${r.code}`;
      const combined = `${r.stdout}${r.stderr ? `${r.stdout ? '\n' : ''}[stderr]\n${r.stderr}` : ''}`.trim();
      return {
        summary: `${cmdline.slice(0, 120)} → ${status}`,
        data: { command: cmdline, cwd: plan.cwd.abs, exitCode: r.code, timedOut: r.timedOut, ms: r.ms, ...(r.timedOut ? { hint: 'Si es un servidor o proceso continuo, usa start_process.' } : {}) },
        untrusted: [{ source: `run_command:${cmdline.slice(0, 80)}`, text: combined || '(sin salida)', maxChars: 14000 }],
        log: { command: cmdline, cwd: plan.cwd.abs, exitCode: r.code, timedOut: r.timedOut, ms: r.ms },
      };
    },
  });

  tm.register({
    name: 'start_process',
    group: 'terminal',
    kind: 'command',
    level: 2,
    description: 'Arranca un proceso de larga duración en segundo plano (servidor de desarrollo, watcher…). Devuelve un id y las primeras líneas de salida.',
    parameters: { type: 'object', required: ['command'], properties: { command: { type: 'string', maxLength: 4000 }, cwd: S('Carpeta de trabajo.') } },
    plan(args) {
      const { argv, c, cwd } = prepare(args.command, args.cwd);
      if (c.level >= 3) throw new ToolError('Ese comando requiere confirmación especial: no lo lanzo en segundo plano. Usa run_command.');
      const cmdline = show(argv);
      return {
        level: 2,
        group: 'terminal_bg',
        scope: `${c.scope}@${cwd.root}`,
        grantLabel: `Arrancar "${c.scope.slice(4)}" en segundo plano en ${cwd.root}`,
        summary: `Arrancar en segundo plano: ${cmdline.slice(0, 140)}`,
        preview: { type: 'command', text: `$ ${cmdline}   (segundo plano)\n\nCarpeta: ${cwd.abs}` },
        argv,
        cwd,
        logArgs: { command: cmdline, cwd: cwd.abs },
      };
    },
    async run(args, plan) {
      let p;
      try {
        p = procs.start({ argv: plan.argv, cwd: plan.cwd.abs });
      } catch (e) {
        throw new ToolError(e.message);
      }
      await procs.waitForOutput(p.id, { ms: 5000 });
      const o = procs.output(p.id, { tailChars: 4000 });
      return {
        summary: `Proceso ${p.id} ${o.running ? 'en marcha' : `terminado (código ${o.code})`}: ${p.label.slice(0, 100)}`,
        data: { id: p.id, running: o.running, exitCode: o.code },
        untrusted: [{ source: `start_process:${p.id}`, text: o.output || '(todavía sin salida)' }],
        log: { id: p.id, command: p.label },
      };
    },
  });

  tm.register({
    name: 'process_output',
    group: 'terminal',
    kind: 'command',
    level: 1,
    description: 'Lee la salida reciente de un proceso en segundo plano lanzado con start_process.',
    parameters: { type: 'object', required: ['id'], properties: { id: S('Id del proceso.'), tail_chars: { type: 'integer', minimum: 200, maximum: 20000 } } },
    run(args) {
      const o = procs.output(args.id, { tailChars: args.tail_chars || 6000 });
      if (!o) throw new ToolError('No existe ese proceso.');
      return { summary: `Salida de ${o.id} (${o.running ? 'en marcha' : `terminado, código ${o.code}`})`, data: { id: o.id, running: o.running, exitCode: o.code }, untrusted: [{ source: `process_output:${o.id}`, text: o.output || '(sin salida)' }] };
    },
  });

  tm.register({
    name: 'list_processes',
    group: 'terminal',
    kind: 'command',
    level: 1,
    description: 'Lista los procesos en segundo plano lanzados por Nino.',
    parameters: { type: 'object', properties: {} },
    run() {
      const list = procs.list();
      return { summary: `${list.filter((p) => p.running).length} en marcha de ${list.length}`, data: { processes: list } };
    },
  });

  tm.register({
    name: 'stop_process',
    group: 'terminal',
    kind: 'command',
    level: 1,
    description: 'Detiene un proceso en segundo plano que lanzó Nino.',
    parameters: { type: 'object', required: ['id'], properties: { id: S('Id del proceso.') } },
    run(args) {
      if (!procs.stop(args.id)) throw new ToolError('No existe ese proceso.');
      return { summary: `Deteniendo proceso ${args.id}`, data: { id: args.id } };
    },
  });
}

module.exports = { registerTerminalTools, show };
