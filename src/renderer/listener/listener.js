'use strict';
/*
 * Ventana oculta que escucha el micrófono. Todo el análisis ocurre aquí, en memoria:
 *  - modo "listen": corta el audio en frases; solo las que empiezan por el nombre (o llegan durante la ventana de
 *    conversación) se envían al proceso principal. Las demás se descartan sin salir de esta ventana.
 *  - modo "enroll": de cada frase solo se envían coeficientes MFCC del nombre, nunca el audio.
 */
(function () {
  const D = window.WakeDSP;
  const L = window.ninoListener;
  const MAX_SEND_MS = 12000;

  let cfg = { mode: 'listen', templates: [], ref: 0, sensitivity: 3 };
  let templates = [];
  let paused = false;
  let followUntil = 0;
  let stream = null;
  let ctx = null;
  let node = null;
  let seg = null;
  let starting = null;
  let lastLevel = 0;
  const count = { sent: 0, dropped: 0, log: [] };

  function onSegment(s) {
    if (paused) return;
    if (cfg.mode === 'enroll') {
      L.sample(s.ms >= 250 && s.ms <= 3500 ? D.pack(D.makeTemplate(s.samples, s.onset)) : null);
      return;
    }
    const follow = performance.now() < followUntil;
    if (!follow) {
      if (!templates.length || !cfg.ref) return;
      const m = D.matches(s.samples, s.onset, { templates, ref: cfg.ref, sensitivity: cfg.sensitivity });
      count.log.push(`${s.ms}ms ${(m.cost / cfg.ref).toFixed(2)}x ${m.ok ? 'ok' : 'no'}`);
      if (count.log.length > 20) count.log.shift();
      if (!m.ok) { count.dropped++; return; } // no era para el gato: se descarta aquí mismo
    }
    if (s.ms > MAX_SEND_MS) return;
    followUntil = 0;
    count.sent++;
    L.heard(D.toWav(s.samples), follow);
  }

  function resampler(from, to) {
    if (from === to) return (x) => x;
    const ratio = from / to;
    let pos = 0;
    return (x) => {
      const out = [];
      for (; pos < x.length - 1; pos += ratio) { const i = Math.floor(pos); const f = pos - i; out.push(x[i] * (1 - f) + x[i + 1] * f); }
      pos -= x.length;
      return Float32Array.from(out);
    };
  }

  async function startCapture() {
    if (stream) return true;
    if (starting) return starting;
    starting = (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
        ctx = new AudioContext({ sampleRate: D.SR });
        const src = ctx.createMediaStreamSource(stream);
        node = ctx.createScriptProcessor(4096, 1, 1);
        seg = new D.Segmenter();
        const rs = resampler(ctx.sampleRate, D.SR);
        node.onaudioprocess = (ev) => {
          const x = rs(new Float32Array(ev.inputBuffer.getChannelData(0)));
          if (paused) { seg.reset(); return; }
          for (const s of seg.push(x)) onSegment(s);
        };
        const mute = ctx.createGain();
        mute.gain.value = 0; // el procesador necesita estar conectado, pero no queremos oír nada
        src.connect(node); node.connect(mute); mute.connect(ctx.destination);
        L.state({ ok: true });
        return true;
      } catch (e) {
        stop();
        L.state({ ok: false, error: e?.name === 'NotAllowedError' ? 'Sin permiso de micrófono. Actívalo en Ajustes del Sistema → Privacidad y seguridad → Micrófono.' : 'No encuentro ningún micrófono disponible.' });
        return false;
      } finally { starting = null; }
    })();
    return starting;
  }

  function stop() {
    try { node && (node.onaudioprocess = null); node?.disconnect(); } catch { /* */ }
    stream?.getTracks().forEach((t) => t.stop());
    ctx?.close().catch(() => {});
    stream = null; ctx = null; node = null; seg = null;
  }

  L.onConfig((c) => {
    cfg = { ...cfg, ...c };
    templates = (c.templates || []).map(D.unpack);
    followUntil = 0;
    seg?.reset();
    startCapture();
  });
  L.onPause((p) => { paused = !!p; seg?.reset(); });
  L.onFollow((ms) => { followUntil = ms > 0 ? performance.now() + ms : 0; seg?.reset(); });
  window.addEventListener('beforeunload', stop);
  // Estado interno de solo lectura, para las pruebas de humo (no abre ninguna puerta: la página no tiene más permisos que su preload).
  window.__wake = { stats: () => ({ capturing: !!stream, mode: cfg.mode, templates: templates.length, paused, follow: performance.now() < followUntil, lastLevel, ...count }) };
})();
