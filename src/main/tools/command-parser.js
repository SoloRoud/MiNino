'use strict';
/**
 * Análisis de comandos de terminal SIN shell.
 * - tokenize(): separa argumentos respetando comillas; rechaza sintaxis de shell (| ; & > < ` $( ) etc.).
 * - classify(): decide nivel de permiso (1 autónomo / 2 autorización / 3 confirmación especial) o bloquea.
 */
const path = require('node:path');
const os = require('node:os');

class CommandError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
  }
}

const SHELL_CHARS = new Set([';', '&', '|', '<', '>', '`', '(', ')', '{', '}', '\n', '\r']);

function tokenize(input, { home = os.homedir() } = {}) {
  const s = String(input ?? '');
  if (!s.trim()) throw new CommandError('empty', 'Comando vacío.');
  if (s.length > 4000) throw new CommandError('too_long', 'Comando demasiado largo.');
  if (s.includes('\0')) throw new CommandError('invalid', 'Comando no válido.');
  const args = [];
  let cur = '';
  let started = false;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; started = true; continue; }
    if (c === '\\' && i + 1 < s.length) { cur += s[++i]; started = true; continue; }
    if (/\s/.test(c)) {
      if (SHELL_CHARS.has(c)) throw new CommandError('shell_syntax', 'No acepto varias líneas: un comando por llamada.');
      if (started) { args.push(cur); cur = ''; started = false; }
      continue;
    }
    if (SHELL_CHARS.has(c)) {
      throw new CommandError('shell_syntax', `No uso shell: "${c}" (tuberías, redirecciones, ;, &&, subshells…) no está permitido. Lanza comandos simples, uno por llamada.`);
    }
    if (c === '$') throw new CommandError('shell_syntax', 'No hay expansión de variables ($) porque no se usa shell. Escribe el valor directamente.');
    cur += c;
    started = true;
  }
  if (quote) throw new CommandError('unbalanced', 'Comillas sin cerrar.');
  if (started) args.push(cur);
  if (!args.length) throw new CommandError('empty', 'Comando vacío.');
  return args.map((a, i) => (i > 0 && (a === '~' || a.startsWith('~/')) ? path.join(home, a.slice(1)) : a));
}

const BLOCKED = new Set(['sudo', 'su', 'doas', 'passwd', 'shutdown', 'reboot', 'halt', 'poweroff', 'mkfs', 'fdisk', 'format', 'diskutil', 'dd', 'eval', 'exec', 'source', '.', 'env', 'xargs', 'nohup', 'command', 'builtin', 'security', 'dscl', 'sysadminctl', 'csrutil', 'nvram', 'spctl', 'tmutil', 'visudo', 'chroot', 'diskpart', 'bcdedit', 'runas', 'cipher']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'cmd', 'powershell', 'pwsh', 'wsl']);
const ADMIN = new Set(['osascript', 'launchctl', 'defaults', 'networksetup', 'pmset', 'systemsetup', 'scutil', 'chown', 'chgrp', 'kill', 'killall', 'pkill', 'crontab', 'at', 'hdiutil', 'mount', 'umount', 'ifconfig', 'route', 'pfctl', 'reg', 'sc', 'schtasks', 'taskkill', 'net', 'netsh', 'wmic', 'icacls', 'takeown', 'systemctl', 'usermod', 'useradd', 'userdel']);
const DELETE_CMDS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'trash', 'del', 'erase', 'rd']);
const FILE_CMDS = new Set(['del', 'erase', 'rd', 'move', 'copy', 'xcopy', 'robocopy', 'type', 'rm', 'rmdir', 'unlink', 'shred', 'mv', 'cp', 'ln', 'chmod', 'touch', 'mkdir', 'tee', 'ls', 'cat', 'head', 'tail', 'wc', 'find', 'truncate', 'rsync']);
const PKG = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const INSTALL_SUB = new Set(['install', 'i', 'add', 'ci', 'update', 'upgrade', 'remove', 'uninstall', 'rm', 'link', 'dlx', 'exec', 'create', 'init']);
const VERSION_FLAGS = new Set(['-v', '--version', '-V', 'version', '-version']);
const VERSIONABLE = new Set(['node', 'npm', 'npx', 'python', 'python3', 'pip', 'pip3', 'java', 'javac', 'gcc', 'g++', 'clang', 'git', 'cargo', 'rustc', 'go', 'ruby', 'php', 'tsc', 'yarn', 'pnpm', 'brew', 'make', 'cmake', 'swift', 'deno', 'bun']);
const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'remote', 'ls-files', 'blame', 'tag', 'describe', 'shortlog']);
const SAFE_L1 = new Set(['pwd', 'ls', 'which', 'uname', 'date', 'whoami', 'hostname']);

/** Nombre del programa normalizado: sin carpeta (/ o \\), en minúsculas y sin .exe/.cmd/.bat/.com. */
function binName(arg) {
  return path.win32.basename(String(arg)).toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '');
}

/** Subcomando "significativo" para agrupar permisos (npm install, git push…). */
function scopeOf(argv) {
  const bin = binName(argv[0]);
  const sub = argv.slice(1).find((a) => !a.startsWith('-'));
  const withSub = new Set([...PKG, 'git', 'pip', 'pip3', 'brew', 'cargo', 'go', 'make', 'gem', 'bundle']);
  return `cmd:${bin}${withSub.has(bin) && sub ? ` ${sub}` : ''}`;
}

/**
 * @returns {{level:1|2|3, category:string, label:string, blocked?:boolean, reason?:string, scope:string, pathArgs:string[]}}
 */
function classify(argv) {
  const bin = binName(argv[0]);
  const rest = argv.slice(1);
  const scope = scopeOf(argv);
  const out = (level, category, label, extra = {}) => ({ level, category, label, scope, pathArgs: [], ...extra });
  const blocked = (reason) => out(3, 'blocked', 'Bloqueado', { blocked: true, reason });

  if (bin.includes('=') || argv[0].includes('=')) return blocked('No se permiten asignaciones de variables antes del comando.');
  if (BLOCKED.has(bin)) {
    return blocked(
      ['sudo', 'su', 'doas', 'visudo'].includes(bin)
        ? `"${bin}" es un comando administrativo: no lo ejecuto automáticamente. Si hace falta, ejecútalo tú en la Terminal.`
        : `"${bin}" no está permitido en las herramientas de Nino por seguridad.`
    );
  }
  if (SHELLS.has(bin) && rest.some((a) => /^-[a-zA-Z]*c/.test(a))) return blocked('No lanzo "shell -c": sería una forma de saltarse las comprobaciones. Ejecuta los comandos directamente.');
  if (/^mkfs\./.test(bin)) return blocked('Comando de formateo bloqueado.');
  if (bin === 'find' && rest.some((a) => ['-exec', '-execdir', '-ok', '-okdir'].includes(a))) return blocked('find -exec está bloqueado (ejecuta comandos arbitrarios). Usa search_files o comandos simples.');

  const pathArgs = FILE_CMDS.has(bin) ? rest.filter((a) => !a.startsWith('-') || a === '-') : [];
  const withPaths = (o) => ({ ...o, pathArgs });

  if (DELETE_CMDS.has(bin) || (bin === 'find' && rest.includes('-delete'))) {
    return withPaths(out(3, 'delete', 'Borrado de archivos', {}));
  }
  if (ADMIN.has(bin)) return out(3, 'admin', 'Acción administrativa / del sistema');
  if (bin === 'git') {
    const sub = rest.find((a) => !a.startsWith('-'));
    const destructive =
      (sub === 'clean') ||
      (sub === 'reset' && rest.includes('--hard')) ||
      (sub === 'push' && rest.some((a) => a === '--force' || a === '-f' || a.startsWith('--force'))) ||
      (sub === 'branch' && rest.some((a) => a === '-D')) ||
      (sub === 'checkout' && rest.includes('--') ) ||
      (sub === 'restore') ||
      (sub === 'stash' && rest.some((a) => a === 'drop' || a === 'clear')) ||
      (sub === 'rebase');
    if (destructive) return out(3, 'delete', 'Operación de git que puede descartar trabajo');
    if (GIT_READ.has(sub) && !(sub === 'branch' && rest.some((a) => /^-(d|m|M|c|C)$/.test(a))) && !(sub === 'tag' && rest.some((a) => !a.startsWith('-'))) && !(sub === 'remote' && rest.some((a) => ['add', 'remove', 'rm', 'set-url', 'rename'].includes(a)))) {
      return out(1, 'read', 'Consulta de git (solo lectura)');
    }
    return out(2, 'normal', `git ${sub || ''}`.trim());
  }
  if (rest.length === 1 && VERSIONABLE.has(bin) && VERSION_FLAGS.has(rest[0])) return out(1, 'read', 'Consulta de versión');
  if (SAFE_L1.has(bin) && !(bin === 'ls' && false)) return withPaths(out(1, 'read', 'Consulta del sistema de archivos'));
  if (PKG.has(bin) && INSTALL_SUB.has(rest.find((a) => !a.startsWith('-')) || '')) return out(2, 'install', 'Instalación / cambio de dependencias');
  if (bin === 'npx' || bin === 'bunx' || bin === 'pnpx') return out(2, 'install', 'Ejecución de paquete remoto (npx)');
  if (['pip', 'pip3'].includes(bin) && rest.some((a) => ['install', 'uninstall'].includes(a))) return out(2, 'install', 'Instalación de paquetes Python');
  if (['brew', 'gem', 'cargo', 'go'].includes(bin) && rest.some((a) => ['install', 'uninstall', 'upgrade', 'remove'].includes(a))) return out(2, 'install', 'Instalación de software');
  if (['curl', 'wget'].includes(bin)) return out(2, 'network', 'Descarga desde Internet');
  return withPaths(out(2, 'normal', 'Ejecución de comando'));
}

module.exports = { tokenize, classify, scopeOf, CommandError };
