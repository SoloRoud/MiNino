'use strict';
/**
 * PathGuard: toda ruta que toque una herramienta pasa por aquí.
 * - Solo dentro de las carpetas autorizadas (comparando rutas REALES: resuelve symlinks).
 * - Resuelve también rutas que aún no existen (comprueba el ancestro existente más profundo).
 * - Deniega ficheros sensibles (claves, .env…) y el directorio de datos de Nino.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

class PathError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PathError';
    this.code = code;
  }
}

const WIN = process.platform === 'win32';
const fold = (p) => (WIN ? p.toLowerCase() : p); // en Windows las rutas no distinguen mayúsculas
const isInside = (child, parent) => {
  const c = fold(child);
  const p = fold(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
};

function realpathLoose(p) {
  // realpath del ancestro existente más profundo + resto
  let cur = p;
  const rest = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

const SENSITIVE_DIRS = ['.ssh', '.gnupg', '.aws', '.kube', '.docker', path.join('Library', 'Keychains'), path.join('Library', 'Cookies'), path.join('AppData', 'Roaming', 'Microsoft', 'Credentials'), path.join('AppData', 'Roaming', 'Microsoft', 'Protect'), path.join('AppData', 'Local', 'Microsoft', 'Credentials'), path.join('.local', 'share', 'keyrings')];
const SENSITIVE_NAMES = [/^\.env(\..+)?$/i, /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i, /\.(pem|key|p12|pfx|keystore|jks|kdbx)$/i, /^\.netrc$/i, /^\.npmrc$/i, /^\.pypirc$/i, /^credentials(\.json)?$/i, /^secrets?\.(json|ya?ml|toml)$/i];
const ENV_SAMPLE = /^\.env\.(example|sample|template|dist)$/i;

function isSensitive(abs, { write = false } = {}) {
  const parts = abs.split(path.sep);
  const base = path.basename(abs);
  for (const d of SENSITIVE_DIRS) {
    const segs = d.split(path.sep);
    for (let i = 0; i + segs.length <= parts.length; i++) {
      if (segs.every((s, j) => fold(parts[i + j]) === fold(s))) return true;
    }
  }
  if (write) return false; // para escribir solo se protegen los directorios de claves
  if (ENV_SAMPLE.test(base)) return false;
  return SENSITIVE_NAMES.some((re) => re.test(base));
}

class PathGuard {
  /**
   * @param {{getRoots:()=>string[], denyPaths?:string[], home?:string}} opts
   */
  constructor({ getRoots, denyPaths = [], home = os.homedir() }) {
    this.getRoots = getRoots;
    this.denyPaths = denyPaths;
    this.home = home;
  }

  roots() {
    const out = [];
    for (const r of this.getRoots()) {
      try {
        out.push(fs.realpathSync.native(r));
      } catch { /* carpeta que ya no existe */ }
    }
    return out;
  }

  /** Valida que una carpeta pueda autorizarse (no demasiado amplia). */
  validateNewRoot(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) throw new PathError('invalid', 'Ruta no válida.');
    let real;
    try {
      real = fs.realpathSync.native(p);
    } catch {
      throw new PathError('missing', 'La carpeta no existe.');
    }
    if (!fs.statSync(real).isDirectory()) throw new PathError('not_dir', 'Debe ser una carpeta.');
    const home = realpathLoose(this.home);
    const broad = [path.parse(real).root, home, path.dirname(home), '/Users', '/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/var', '/private', '/opt', '/Volumes'];
    if (broad.some((b) => real === b)) throw new PathError('too_broad', 'Esa carpeta es demasiado amplia. Elige una carpeta de proyecto concreta.');
    if (isInside(home, real)) throw new PathError('too_broad', 'Esa carpeta contiene tu carpeta personal entera. Elige una más concreta.');
    if (isSensitive(real)) throw new PathError('sensitive', 'Esa carpeta contiene claves o credenciales.');
    for (const d of this.denyPaths) {
      const dr = realpathLoose(d);
      if (isInside(real, dr) || isInside(dr, real)) throw new PathError('denied', 'Esa carpeta contiene los datos internos de Nino.');
    }
    return real;
  }

  /**
   * @returns {{abs:string, real:string, root:string, exists:boolean}}
   */
  resolve(input, { cwd, mustExist = false, forWrite = false, allowRoot = true } = {}) {
    if (typeof input !== 'string' || !input.trim() || input.includes('\0')) throw new PathError('invalid', 'Ruta vacía o no válida.');
    let p = input.trim();
    if (p === '~' || p.startsWith('~/')) p = path.join(this.home, p.slice(1));
    const roots = this.roots();
    if (!roots.length) throw new PathError('no_roots', 'No hay ninguna carpeta autorizada. Añade una en Ajustes → Permisos (o pídeme acceso con request_folder_access).');
    const base = cwd || roots[0];
    const abs = path.resolve(base, p);
    const real = realpathLoose(abs);
    const root = roots.find((r) => isInside(real, r));
    if (!root) {
      throw new PathError('outside', `La ruta queda fuera de las carpetas autorizadas (${roots.join(', ')}).`);
    }
    if (!allowRoot && real === root) throw new PathError('is_root', 'No se permite operar sobre la carpeta autorizada completa.');
    for (const d of this.denyPaths) {
      if (isInside(real, realpathLoose(d))) throw new PathError('denied', 'Esa ruta pertenece a los datos internos de Nino y no es accesible.');
    }
    if (isSensitive(real, { write: forWrite })) {
      throw new PathError('sensitive', forWrite ? 'Esa ruta es una carpeta de claves/credenciales; no la toco.' : 'Ese archivo parece contener secretos (claves, .env, credenciales); no lo leo para no enviarlo a la nube.');
    }
    const exists = fs.existsSync(abs);
    if (mustExist && !exists) throw new PathError('missing', `No existe: ${p}`);
    return { abs, real, root, exists };
  }
}

module.exports = { PathGuard, PathError, isInside, isSensitive, realpathLoose };
