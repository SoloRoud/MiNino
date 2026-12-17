'use strict';
/**
 * ProcessManager: ejecuta procesos SIN shell (spawn con argv), con:
 *  - entorno saneado (sin claves ni tokens del entorno de Nino),
 *  - límite de tiempo, límite de salida y cancelación (mata el grupo de procesos completo),
 *  - procesos en segundo plano (servidores de desarrollo) con búfer circular de salida.
 * En macOS una app lanzada desde Finder recibe un PATH mínimo; resolveLoginPath() recupera
 * el PATH del shell de inicio de sesión del usuario (un comando fijo, nunca texto del modelo).
 */
const { spawn, execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const SECRET_ENV = /(KEY|TOKEN|SECRET|PASSW|CREDENTIAL|COOKIE|SESSION|PRIVATE)/i;
const DROP_ENV = new Set(['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'NODE_OPTIONS', 'GROQ_API_KEY']);
const EXTRA_PATHS = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

function safeEnv(base = process.env, pathValue) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (v == null || DROP_ENV.has(k) || SECRET_ENV.test(k) || k.startsWith('npm_')) continue;
    env[k] = v;
  }
  if (pathValue) env.PATH = pathValue;
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  env.TERM = 'dumb';
  return env;
}

function mergePath(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const p of String(list || '').split(path.delimiter)) {
      if (p && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  }
  return out.join(path.delimiter);
}

/** PATH del shell de login del usuario (macOS/Linux). Nunca lanza: en el peor caso devuelve el PATH actual + rutas típicas. */
function resolveLoginPath({ timeoutMs = 4000 } = {}) {
  const fallback = mergePath(process.env.PATH, EXTRA_PATHS.join(path.delimiter), path.join(os.homedir(), '.local', 'bin'));
  if (process.platform === 'win32') return Promise.resolve(process.env.PATH || '');
  const shell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh';
  return new Promise((resolve) => {
    execFile(shell, ['-ilc', 'printf "__NINO_PATH__%s__END__" "$PATH"'], { timeout: timeoutMs, env: { ...process.env, TERM: 'dumb' } }, (err, stdout) => {
      const m = /__NINO_PATH__(.*?)__END__/s.exec(String(stdout || ''));
      resolve(m ? mergePath(m[1], fallback) : fallback);
    });
  });
}

/** Busca un ejecutable en el PATH dado (sin shell). */
function which(bin, pathValue) {
  if (bin.includes('/') || bin.includes('\\')) return fs.existsSync(bin) ? bin : null;
  // Windows: solo ejecutables .exe/.com. Los .cmd/.bat necesitan un shell (cmd.exe) y aquí no se usa ninguno.
  const exts = process.platform === 'win32' ? ['.exe', '.com'] : [''];
  const hasExt = process.platform === 'win32' && /\.(exe|com)$/i.test(bin);
  for (const dir of String(pathValue || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of hasExt ? [''] : exts) {
      const full = path.join(dir, bin + ext);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        if (fs.statSync(full).isFile()) return full;
      } catch { /* sigue */ }
    }
  }
  return null;
}

/** Búfer de texto acotado: conserva el principio y el final si se pasa del límite. */
class OutputBuffer {
  constructor(max = 64 * 1024) {
    this.max = max;
    this.head = '';
    this.tail = '';
    this.dropped = 0;
    this.total = 0;
  }

  push(chunk) {
    const s = String(chunk);
    this.total += s.length;
    const half = Math.floor(this.max / 2);
    if (this.head.length < half) {
      const take = Math.min(half - this.head.length, s.length);
      this.head += s.slice(0, take);
      const rest = s.slice(take);
      if (rest) this._pushTail(rest, half);
      return;
    }
    this._pushTail(s, half);
  }

  _pushTail(s, half) {
    this.tail += s;
    if (this.tail.length > half) {
      this.dropped += this.tail.length - half;
      this.tail = this.tail.slice(this.tail.length - half);
    }
  }

  toString() {
    if (!this.dropped) return this.head + this.tail;
    return `${this.head}\n[… ${this.dropped} caracteres omitidos …]\n${this.tail}`;
  }
}

function killTree(child, sig = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    try { child.kill(sig); } catch { /* ya terminado */ }
  }
}

class ProcessManager extends EventEmitter {
  constructor({ getPath = () => process.env.PATH, maxBackground = 5, logger } = {}) {
    super();
    this.getPath = getPath;
    this.maxBackground = maxBackground;
    this.logger = logger;
    this.bg = new Map();
    this.active = new Set();
  }

  _spawn(argv, cwd) {
    const pathValue = this.getPath();
    const exe = which(argv[0], pathValue);
    if (!exe) {
      const err = new Error(`No encuentro el programa "${argv[0]}" en este ordenador (PATH). ¿Está instalado?`);
      err.code = 'ENOENT_BIN';
      throw err;
    }
    const child = spawn(exe, argv.slice(1), {
      cwd,
      env: safeEnv(process.env, pathValue),
      shell: false,
      detached: process.platform !== 'win32', // grupo propio → se puede matar entero
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return child;
  }

  /**
   * Ejecuta y espera.
   * @returns {Promise<{code:number|null, signal:string|null, stdout:string, stderr:string, timedOut:boolean, cancelled:boolean, ms:number}>}
   */
  run({ argv, cwd, timeoutMs = 120000, maxOutput = 64 * 1024, signal }) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this._spawn(argv, cwd);
      } catch (e) {
        reject(e);
        return;
      }
      this.active.add(child);
      const t0 = Date.now();
      const out = new OutputBuffer(maxOutput);
      const err = new OutputBuffer(Math.floor(maxOutput / 2));
      let timedOut = false;
      let cancelled = false;
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => out.push(d));
      child.stderr.on('data', (d) => err.push(d));
      const stop = () => {
        killTree(child, 'SIGTERM');
        const k = setTimeout(() => killTree(child, 'SIGKILL'), 2000);
        k.unref?.();
      };
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
      timer.unref?.();
      const onAbort = () => { cancelled = true; stop(); };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      child.on('error', (e) => {
        clearTimeout(timer);
        this.active.delete(child);
        signal?.removeEventListener?.('abort', onAbort);
        reject(e);
      });
      child.on('close', (code, sig) => {
        clearTimeout(timer);
        this.active.delete(child);
        signal?.removeEventListener?.('abort', onAbort);
        resolve({ code, signal: sig, stdout: out.toString(), stderr: err.toString(), timedOut, cancelled, ms: Date.now() - t0 });
      });
    });
  }

  /** Lanza un proceso de larga duración (p. ej. "npm run dev"). */
  start({ argv, cwd, label }) {
    const alive = [...this.bg.values()].filter((p) => p.running);
    if (alive.length >= this.maxBackground) {
      const e = new Error(`Ya hay ${alive.length} procesos en segundo plano. Para alguno antes (stop_process).`);
      e.code = 'TOO_MANY';
      throw e;
    }
    const child = this._spawn(argv, cwd);
    const id = crypto.randomBytes(3).toString('hex');
    const entry = { id, argv, cwd, label: label || argv.join(' '), pid: child.pid, startedAt: Date.now(), running: true, code: null, buf: '', total: 0, child };
    const push = (d) => {
      entry.buf += d;
      entry.total += d.length;
      if (entry.buf.length > 200 * 1024) entry.buf = entry.buf.slice(entry.buf.length - 150 * 1024);
      this.emit('output', { id, chunk: d });
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (e) => { push(`\n[error] ${e.message}\n`); });
    child.on('close', (code, sig) => {
      entry.running = false;
      entry.code = code;
      entry.signal = sig;
      entry.endedAt = Date.now();
      this.emit('exit', { id, code, signal: sig });
    });
    this.bg.set(id, entry);
    this.emit('started', this.view(entry));
    return this.view(entry);
  }

  view(e) {
    return { id: e.id, label: e.label, cwd: e.cwd, pid: e.pid, running: e.running, code: e.code, startedAt: e.startedAt, endedAt: e.endedAt || null };
  }

  list() {
    return [...this.bg.values()].map((e) => this.view(e));
  }

  output(id, { tailChars = 6000 } = {}) {
    const e = this.bg.get(id);
    if (!e) return null;
    return { ...this.view(e), output: e.buf.slice(-tailChars), totalChars: e.total };
  }

  /** Espera a que aparezca salida (útil para ver si un servidor arrancó). */
  async waitForOutput(id, { ms = 4000, pattern = /listening|ready|started|localhost:\d+|http:\/\/|error/i } = {}) {
    const e = this.bg.get(id);
    if (!e) return;
    const t0 = Date.now();
    while (Date.now() - t0 < ms && e.running && !pattern.test(e.buf)) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  stop(id) {
    const e = this.bg.get(id);
    if (!e) return false;
    if (e.running) {
      killTree(e.child, 'SIGTERM');
      const k = setTimeout(() => killTree(e.child, 'SIGKILL'), 2500);
      k.unref?.();
    }
    return true;
  }

  /** Al cerrar Nino: no dejar procesos huérfanos. */
  shutdown() {
    for (const e of this.bg.values()) if (e.running) killTree(e.child, 'SIGTERM');
    for (const c of this.active) killTree(c, 'SIGTERM');
  }
}

module.exports = { ProcessManager, safeEnv, resolveLoginPath, which, OutputBuffer, mergePath };
