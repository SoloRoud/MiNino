'use strict';
// Lanza NINO de verdad dentro de un escritorio virtual (xvfb) con un Groq falso. Uso: npm run smoke
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startFakeGroq } = require('./fake-groq');

(async () => {
  const root = path.join(__dirname, '..');
  const electron = require('electron');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nino-data-'));
  const out = process.env.NINO_SMOKE_OUT || path.join(root, 'smoke-out');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.env'), 'GROQ_API_KEY=gsk_smoketestkey_0123456789abcdef\n');
  const fake = await startFakeGroq();
  // Micrófono falso: 5 veces el nombre (para grabarlo), una palabra cualquiera y «nino, qué tiempo hace» (con voz sintética).
  const S = require('../tests/synth');
  const gap = (ms) => S.silence(ms, 0.003, 9);
  const parts = [gap(5000)];
  for (let k = 1; k <= 5; k++) parts.push(S.utterance(['nino'], S.take(k), { lead: 0, tail: 1800 }));
  parts.push(S.utterance(['kasa'], S.take(11), { lead: 0, tail: 2200 }), S.utterance(['nino', 'ketiempoase'], S.take(12), { lead: 0, tail: 2500 }), gap(8000));
  const audio = path.join(dataDir, 'mic-falso.wav');
  fs.writeFileSync(audio, S.wavFile(S.concat(...parts)));
  const env = { ...process.env, NINO_SMOKE_AUDIO: audio, NINO_SMOKE: '1', NINO_DATA_DIR: dataDir, NINO_GROQ_BASE_URL: fake.url, NINO_SMOKE_OUT: out, ELECTRON_ENABLE_LOGGING: '0' };
  const args = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', root];
  const hasDisplay = !!process.env.DISPLAY;
  const useXvfb = !hasDisplay && spawnSync('which', ['xvfb-run']).status === 0;
  const cmd = useXvfb ? 'xvfb-run' : electron;
  const full = useXvfb ? ['-a', '-s', '-screen 0 1600x1000x24', electron, ...args] : args;
  const child = spawn(cmd, full, { env, stdio: 'inherit' });
  const timer = setTimeout(() => { console.error('SMOKE: timeout general'); child.kill('SIGKILL'); }, 240000);
  child.on('exit', async (code) => {
    clearTimeout(timer);
    await fake.close();
    console.log(`\nCapturas y resultados en ${out}`);
    process.exit(code ?? 1);
  });
})();
