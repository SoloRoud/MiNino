'use strict';
/**
 * Voice Engine (salida): voces integradas de macOS.
 *  - `say -f texto.txt -o frase.aiff` sintetiza (el texto va en un archivo: nunca como argumento de shell).
 *  - `afplay -v <volumen> frase.aiff` reproduce: así hay volumen real e interrupción inmediata.
 *  - Cola por frases: mientras suena una, se sintetiza la siguiente → empieza a hablar antes.
 * Entrada de voz: la graba el panel (solo cuando el usuario pulsa el micro) y se transcribe con Whisper en Groq.
 */
const { spawn, execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

/** Convierte una respuesta (markdown, código, URLs) en texto que suene bien. */
function speakableText(text, { maxChars = 1200 } = {}) {
  let s = String(text || '');
  const hadCode = /```/.test(s);
  s = s.replace(/```[\s\S]*?(```|$)/g, ' ');
  s = s.replace(/`([^`]{1,40})`/g, '$1').replace(/`[^`]*`/g, ' ');
  s = s.replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1');
  s = s.replace(/https?:\/\/\S+/g, 'el enlace');
  s = s.replace(/(^|\s)(\/[\w.-]+){2,}\/?/g, '$1una ruta');
  s = s.replace(/[*_#>~|]+/g, ' ');
  s = s.replace(/^\s*[-•]\s+/gm, '');
  s = s.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (hadCode) s = `${s} Te dejo el código en el panel.`.trim();
  if (s.length > maxChars) {
    const cut = s.slice(0, maxChars);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
    s = `${end > maxChars * 0.5 ? cut.slice(0, end + 1) : cut}… El resto lo tienes en el panel.`;
  }
  return s;
}

/** Divide en frases para hablar de forma progresiva. */
function splitSentences(text) {
  const out = [];
  const re = /[^.!?…]+(?:[.!?…]+|$)/g;
  let m;
  while ((m = re.exec(text))) {
    const t = m[0].trim();
    if (!t) continue;
    if (out.length && (t.length < 14 || out[out.length - 1].length < 14)) out[out.length - 1] += ` ${t}`;
    else out.push(t);
  }
  return out;
}

/** Parsea la salida de `say -v '?'`. */
function parseVoices(out) {
  const list = [];
  for (const line of String(out).split('\n')) {
    const m = /^(.+?)\s{2,}([a-z]{2,3}[_-][A-Za-z0-9_-]+)\s+#\s?(.*)$/.exec(line.trimEnd());
    if (m) list.push({ name: m[1].trim(), lang: m[2].replace('-', '_'), sample: m[3].trim() });
  }
  return list;
}

function pickDefaultVoice(voices) {
  const es = voices.filter((v) => v.lang.toLowerCase().startsWith('es_es'));
  const pref = ['Mónica', 'Monica', 'Jorge', 'Marisol'];
  for (const p of pref) {
    const v = es.find((x) => x.name === p || x.name.startsWith(`${p} (`));
    if (v) return v.name;
  }
  return es[0]?.name || voices.find((v) => v.lang.startsWith('es'))?.name || '';
}

const PS_LIST = "Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name + '|' + $_.VoiceInfo.Culture.Name }";
const PS_SYNTH = 'Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; if ($env:NINO_VOICE) { try { $s.SelectVoice($env:NINO_VOICE) } catch {} }; $s.Rate = [int]$env:NINO_RATE; $s.Volume = [int]$env:NINO_VOL; $s.SetOutputToWaveFile($env:NINO_OUT); $s.Speak([IO.File]::ReadAllText($env:NINO_TXT)); $s.Dispose()';
const PS_PLAY = '$p = New-Object System.Media.SoundPlayer $env:NINO_FILE; $p.PlaySync()';

/** `espeak-ng --voices=es`: «Pty Language Age/Gender VoiceName File Other». */
function parseEspeakVoices(out) {
  const res = [];
  for (const line of String(out || '').split('\n').slice(1)) {
    const c = line.trim().split(/\s+/);
    if (c.length < 4 || !/^[a-z]{2,3}(-[\w-]+)?$/i.test(c[1])) continue;
    res.push({ name: c[1], lang: c[1].replace('-', '_'), sample: c[3] });
  }
  return res;
}

function parseWinVoices(out) {
  return String(out || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l.includes('|')).map((l) => {
    const [name, culture] = l.split('|');
    return { name, lang: String(culture).replace('-', '_') };
  });
}

class VoiceEngine extends EventEmitter {
  constructor({ settings, logger, platform = process.platform, tmpDir = path.join(os.tmpdir(), 'nino-voice'), spawnImpl = spawn, execFileImpl = execFile, existsImpl = fs.existsSync } = {}) {
    super();
    this.settings = settings;
    this.logger = logger;
    this.platform = platform;
    this.tmpDir = tmpDir;
    this.spawn = spawnImpl;
    this.execFile = execFileImpl;
    this.exists = existsImpl;
    this.queue = [];
    this.player = null;
    this.synthProcs = new Set();
    this.speaking = false;
    this.generation = 0;
    this._voices = null;
  }

  /** Busca un ejecutable en el PATH (sin shell). */
  _bin(names) {
    const dirs = [...String(process.env.PATH || '').split(path.delimiter), '/usr/bin', '/usr/local/bin', '/bin'].filter(Boolean);
    for (const n of names) for (const d of dirs) { const f = path.join(d, n); if (this.exists(f)) return f; }
    return null;
  }

  _psExe() {
    const root = process.env.SystemRoot || 'C:\\Windows';
    const f = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return this.exists(f) ? f : null;
  }

  /** Herramientas del sistema que se usan para sintetizar y reproducir en esta plataforma (o null). */
  _tools() {
    if (this._toolsCache !== undefined) return this._toolsCache;
    let t = null;
    if (this.platform === 'darwin') {
      if (this.exists('/usr/bin/say') && this.exists('/usr/bin/afplay')) t = { kind: 'mac', say: '/usr/bin/say', play: '/usr/bin/afplay', ext: 'aiff' };
    } else if (this.platform === 'linux') {
      const say = this._bin(['espeak-ng', 'espeak']);
      const play = this._bin(['paplay', 'aplay', 'play', 'ffplay']);
      if (say && play) t = { kind: 'linux', say, play, ext: 'wav' };
    } else if (this.platform === 'win32') {
      const ps = this._psExe();
      if (ps) t = { kind: 'win', say: ps, play: ps, ext: 'wav' };
    }
    this._toolsCache = t;
    return t;
  }

  available() {
    return !!this._tools();
  }

  async listVoices() {
    const t = this._tools();
    if (!t) return [];
    if (this._voices) return this._voices;
    this._voices = await new Promise((resolve) => {
      if (t.kind === 'mac') this.execFile(t.say, ['-v', '?'], { timeout: 8000 }, (err, stdout) => resolve(err ? [] : parseVoices(stdout)));
      else if (t.kind === 'linux') this.execFile(t.say, ['--voices=es'], { timeout: 8000 }, (err, stdout) => resolve(err ? [] : parseEspeakVoices(stdout)));
      else this.execFile(t.say, ['-NoProfile', '-NonInteractive', '-Command', PS_LIST], { timeout: 15000, windowsHide: true }, (err, stdout) => resolve(err ? [] : parseWinVoices(stdout)));
    });
    return this._voices;
  }

  async _voiceName() {
    const v = this.settings.get().voice.name;
    if (v) return v;
    return pickDefaultVoice(await this.listVoices());
  }

  /** Habla un texto completo (sustituye lo que estuviera diciendo). */
  speak(text) {
    this.stop();
    return this.enqueue(text);
  }

  /** Añade texto a la cola (para hablar mientras llega el streaming). */
  enqueue(text, gen = this.generation) {
    const v = this.settings.get().voice;
    if (gen !== this.generation) return false; // lo ha callado: lo que quedaba de esa respuesta no se dice
    if (!v.enabled || !this.available()) return false;
    const clean = speakableText(text);
    if (!clean) return false;
    for (const s of splitSentences(clean)) this.queue.push({ text: s, gen: this.generation });
    this._pump();
    return true;
  }

  _synthFile(text, gen) {
    return (async () => {
      const t = this._tools();
      fs.mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 });
      const id = crypto.randomBytes(5).toString('hex');
      const txt = path.join(this.tmpDir, `${id}.txt`);
      const out = path.join(this.tmpDir, `${id}.${t.ext}`);
      fs.writeFileSync(txt, text, { mode: 0o600 });
      const v = this.settings.get().voice;
      const voice = await this._voiceName();
      let cmd = t.say;
      let args;
      let opts = { stdio: 'ignore', windowsHide: true };
      if (t.kind === 'mac') {
        args = ['-f', txt, '-o', out, '-r', String(Math.round(v.rate))];
        if (voice) args.unshift('-v', voice);
      } else if (t.kind === 'linux') {
        args = ['-v', voice || 'es', '-s', String(Math.max(80, Math.min(450, Math.round(v.rate)))), '-a', String(Math.round(Math.max(0, Math.min(1, v.volume)) * 100)), '-f', txt, '-w', out];
      } else {
        // El texto y las rutas viajan por variables de entorno: nunca se interpolan en el script.
        args = ['-NoProfile', '-NonInteractive', '-Command', PS_SYNTH];
        opts = {
          ...opts,
          env: { ...process.env, NINO_TXT: txt, NINO_OUT: out, NINO_VOICE: voice || '', NINO_RATE: String(Math.max(-10, Math.min(10, Math.round((v.rate - 175) / 12)))), NINO_VOL: String(Math.round(Math.max(0, Math.min(1, v.volume)) * 100)) },
        };
      }
      await new Promise((resolve) => {
        const p = this.spawn(cmd, args, opts);
        this.synthProcs.add(p);
        const done = () => { this.synthProcs.delete(p); resolve(); };
        p.on('error', done);
        p.on('close', done);
      });
      fs.rm(txt, { force: true }, () => {});
      if (gen !== this.generation) {
        fs.rm(out, { force: true }, () => {});
        return null;
      }
      return fs.existsSync(out) ? out : null;
    })();
  }

  _play(file) {
    return new Promise((resolve) => {
      const t = this._tools();
      const vol = Math.max(0, Math.min(1, this.settings.get().voice.volume));
      let args;
      let opts = { stdio: 'ignore', windowsHide: true };
      if (t.kind === 'mac') args = ['-v', vol.toFixed(2), file];
      else if (t.kind === 'linux') {
        const name = path.basename(t.play);
        args = name === 'ffplay' ? ['-nodisp', '-autoexit', '-loglevel', 'quiet', '-volume', String(Math.round(vol * 100)), file]
          : name === 'aplay' ? ['-q', file]
            : name === 'play' ? ['-q', file]
              : [file];
      } else {
        args = ['-NoProfile', '-NonInteractive', '-Command', PS_PLAY];
        opts = { ...opts, env: { ...process.env, NINO_FILE: file } };
      }
      const p = this.spawn(t.play, args, opts);
      this.player = p;
      const done = () => {
        if (this.player === p) this.player = null;
        fs.rm(file, { force: true }, () => {});
        resolve();
      };
      p.on('error', done);
      p.on('close', done);
    });
  }

  async _pump() {
    if (this._pumping) return;
    this._pumping = true;
    try {
      let pending = null;
      for (;;) {
        let cur = pending;
        pending = null;
        if (!cur) {
          const it = this.queue.shift();
          if (!it) break;
          cur = { gen: it.gen, file: this._synthFile(it.text, it.gen) };
        }
        const file = await cur.file;
        if (cur.gen !== this.generation || !file) {
          if (file) fs.rm(file, { force: true }, () => {});
          continue;
        }
        if (!this.speaking) {
          this.speaking = true;
          this.emit('speaking', true);
        }
        // Sintetiza la siguiente frase mientras suena esta.
        const nx = this.queue.shift();
        if (nx) pending = { gen: nx.gen, file: this._synthFile(nx.text, nx.gen) };
        await this._play(file);
        if (!pending && !this.queue.length) await new Promise((r) => setTimeout(r, 150)); // margen para el streaming
      }
    } catch (e) {
      this.logger?.warn('voz', e.message);
    } finally {
      this._pumping = false;
      if (this.speaking) {
        this.speaking = false;
        this.emit('speaking', false);
      }
    }
  }

  /** Interrumpe inmediatamente. */
  stop() {
    this.generation++;
    this.queue = [];
    for (const p of [this.player, ...this.synthProcs]) {
      try { p?.kill('SIGTERM'); } catch { /* ya terminado */ }
    }
    this.player = null;
    this.synthProcs.clear();
    if (this.speaking) {
      this.speaking = false;
      this.emit('speaking', false);
    }
  }

  /** Para hablar mientras llega el streaming: acumula y suelta frases completas. */
  createStreamer() {
    const gen = this.generation;
    let buf = '';
    let inCode = false;
    const flush = (all) => {
      const re = all ? /^[\s\S]+$/ : /^[\s\S]*?[.!?…](?=\s|$)/;
      for (;;) {
        const m = re.exec(buf);
        if (!m || !m[0].trim()) break;
        const piece = m[0];
        buf = buf.slice(piece.length);
        if (piece.trim().length) this.enqueue(piece, gen);
        if (all) break;
      }
    };
    return {
      push: (chunk) => {
        for (const part of String(chunk).split(/(```)/)) {
          if (part === '```') {
            if (!inCode) { flush(true); buf = ''; } else { buf = ''; }
            inCode = !inCode;
            continue;
          }
          if (!inCode) buf += part;
        }
        if (!inCode) flush(false);
      },
      end: (fullText) => {
        if (!inCode) flush(true);
        if (/```/.test(fullText || '')) this.enqueue('Te dejo el código en el panel.', gen);
        buf = '';
      },
    };
  }
}

/** "calla", "silencio", "vale ya"… dicho solo, sin más: se obedece al momento, sin gastar IA. */
const SILENCE_RE = /^[¡!¿\s]*(?:(?:nino|nini|niño)[,\s]+)?(?:c[aá]llate|calla|silencio|chit[oó]n|shh+|para(?:\s+ya)?|basta(?:\s+ya)?|vale\s+ya|ya\s+vale|c[aá]llate\s+ya|calla\s+ya|c[aá]llate\s+un\s+poco|no\s+hables\s+m[aá]s)(?:[,\s]+(?:por\s+favor|nino|gato|gatito))*[\s.!¡]*$/i;
const isSilenceCommand = (t) => String(t || '').length <= 48 && SILENCE_RE.test(String(t || '').trim());

module.exports = {
  isSilenceCommand, VoiceEngine, speakableText, splitSentences, parseVoices, parseEspeakVoices, parseWinVoices, pickDefaultVoice };
