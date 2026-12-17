'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { redactSecrets } = require('../memory/redact');

/** Registro de diagnóstico a fichero (rotación simple) y consola. Nunca escribe secretos. */
class Logger {
  constructor({ file, maxBytes = 1_000_000, console: con = console } = {}) {
    this.file = file;
    this.maxBytes = maxBytes;
    this.con = con;
    if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  _write(level, args) {
    const msg = args
      .map((a) => (a instanceof Error ? `${a.message}\n${a.stack || ''}` : typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ');
    const line = `${new Date().toISOString()} [${level}] ${redactSecrets(msg)}\n`;
    if (level !== 'debug') (level === 'error' ? this.con.error : this.con.log)(line.trimEnd());
    if (!this.file) return;
    try {
      const st = fs.existsSync(this.file) ? fs.statSync(this.file) : null;
      if (st && st.size > this.maxBytes) fs.renameSync(this.file, `${this.file}.1`);
      fs.appendFileSync(this.file, line, { mode: 0o600 });
    } catch {
      /* el log nunca debe romper la app */
    }
  }

  info(...a) { this._write('info', a); }
  warn(...a) { this._write('warn', a); }
  error(...a) { this._write('error', a); }
  debug(...a) { this._write('debug', a); }
}

module.exports = { Logger };
