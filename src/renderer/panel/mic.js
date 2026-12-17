'use strict';
/*
 * Micrófono: pulsar para hablar (con parada automática al callarte) y modo de voz continua.
 * - El micrófono solo está abierto mientras grabas o con el modo continuo activo (indicador siempre visible).
 * - El audio vive en memoria, se envía a transcribir a Groq y se descarta. Nada se guarda en disco.
 * - Mientras Nino habla o piensa no escucha (evita que se oiga a sí mismo).
 */
(function () {
  const { h, toast } = window.UI;

  const TICK_MS = 50;
  const SILENCE_END_MS = 1400; // silencio tras hablar para dar la frase por terminada
  const NO_SPEECH_MS = 9000; // sin voz: se descarta el intento
  const MAX_UTTERANCE_MS = 45000;
  const MIN_SPEECH_MS = 250;
  const CONTINUOUS_IDLE_OFF_MS = 5 * 60 * 1000;
  const RESUME_AFTER_SPEECH_MS = 700;

  let micBtn, recBox, recText, levelBar, contBtn;
  let stream = null;
  let ctx = null;
  let analyser = null;
  let buf = null;
  let timer = null;
  let rec = null; // {mr, chunks, started, speechMs, lastVoice, spoke, cancelled}
  let mode = 'off'; // off | single | continuous
  let floor = 0.008;
  let nninoSpeaking = false;
  let resumeAt = 0;
  let lastActivity = 0;
  let transcribing = false;
  let bargedAt = 0;
  let bargeMs = 0;

  const supportedMime = () => ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'].find((m) => window.MediaRecorder?.isTypeSupported?.(m)) || '';

  function ui() {
    const on = mode !== 'off';
    const recording = !!rec && !transcribing;
    micBtn.classList.toggle('rec', recording);
    micBtn.classList.toggle('cont', mode === 'continuous');
    micBtn.setAttribute('aria-pressed', String(on));
    micBtn.title = mode === 'single' ? 'Parar y enviar' : mode === 'continuous' ? 'Desactivar voz continua' : 'Hablar con Nino';
    recBox.hidden = !on && !transcribing;
    recText.textContent = transcribing ? 'Transcribiendo…'
      : mode === 'continuous' ? (nninoSpeaking || window.Chat.isBusy() ? 'Voz continua · en pausa mientras Nino responde' : rec?.spoke ? 'Te escucho…' : 'Voz continua · habla cuando quieras')
        : recording ? 'Escuchando…' : '';
    contBtn.textContent = mode === 'continuous' ? 'Voz continua: activada' : 'Voz continua: desactivada';
    contBtn.setAttribute('aria-pressed', String(mode === 'continuous'));
    window.Chat.els.hint.hidden = on;
  }

  async function openStream() {
    if (stream) return true;
    const acc = await window.nino.voice.micAccess();
    if (!acc?.ok) {
      toast('Sin permiso de micrófono. Actívalo en Ajustes del Sistema → Privacidad y seguridad → Micrófono.', 'bad');
      return false;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      toast(e?.name === 'NotAllowedError' ? 'Sin permiso de micrófono. Actívalo en Ajustes del Sistema → Privacidad y seguridad → Micrófono.' : 'No encuentro ningún micrófono disponible.', 'bad');
      return false;
    }
    ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    src.connect(analyser);
    buf = new Float32Array(analyser.fftSize);
    floor = 0.008;
    timer = setInterval(tick, TICK_MS);
    return true;
  }

  function closeStream() {
    clearInterval(timer);
    timer = null;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    ctx?.close().catch(() => {});
    ctx = null;
    analyser = null;
    levelBar.style.width = '0';
  }

  function level() {
    analyser.getFloatTimeDomainData(buf);
    let s = 0;
    for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
    return Math.sqrt(s / buf.length);
  }

  function startRecorder() {
    if (!stream || rec) return;
    const mime = supportedMime();
    const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const r = { mr, chunks: [], started: performance.now(), speechMs: 0, lastVoice: 0, spoke: false, cancelled: false, mime: mr.mimeType || mime || 'audio/webm' };
    mr.ondataavailable = (e) => { if (e.data?.size) r.chunks.push(e.data); };
    mr.onstop = () => onRecorderStop(r);
    mr.start(250);
    rec = r;
    ui();
  }

  function stopRecorder({ cancel = false } = {}) {
    if (!rec) return;
    rec.cancelled = cancel;
    if (rec.mr.state !== 'inactive') rec.mr.stop();
    else onRecorderStop(rec);
  }

  async function onRecorderStop(r) {
    if (rec === r) rec = null;
    const usable = !r.cancelled && r.spoke && r.speechMs >= MIN_SPEECH_MS && r.chunks.length;
    const blob = usable ? new Blob(r.chunks, { type: r.mime }) : null;
    r.chunks = []; // el audio no se conserva
    if (!usable) {
      if (!r.cancelled && mode === 'single') toast('No te he oído. Prueba otra vez, un poco más cerca del micrófono.');
      afterUtterance();
      return;
    }
    transcribing = true;
    ui();
    try {
      const data = await blob.arrayBuffer();
      const res = await window.nino.voice.transcribe(data, blob.type);
      if (!res?.ok) toast(res?.error || 'No se pudo transcribir el audio.', 'bad');
      else if (res.text) { lastActivity = performance.now(); await window.Chat.send(res.text, 'voice'); }
      else if (mode === 'single') toast('No he entendido nada. Prueba otra vez.');
    } catch (e) {
      toast('Error al transcribir el audio.', 'bad');
    } finally {
      transcribing = false;
      afterUtterance();
    }
  }

  function afterUtterance() {
    if (mode === 'single') mode = 'off';
    if (mode === 'continuous' && stream) startRecorder();
    else shutdownIfIdle();
    ui();
  }

  function shutdownIfIdle() {
    if (mode === 'off' && !rec) {
      closeStream();
      window.nino.voice.listening(false);
    }
    ui();
  }

  function tick() {
    if (!analyser) return;
    const lv = level();
    levelBar.style.width = `${Math.min(100, Math.round(lv * 600))}%`;
    const now = performance.now();
    const barge = mode === 'continuous' && nninoSpeaking && !!window.Settings.current()?.voice?.bargeIn;
    const paused = mode === 'continuous' && (transcribing || now < resumeAt || (nninoSpeaking ? !barge : window.Chat.isBusy()));
    if (paused) {
      if (rec && !rec.spoke) { rec.started = now; }
      return;
    }
    if (!rec) return;
    // Mientras Nino habla hace falta voz claramente más fuerte y sostenida para considerarla una interrupción.
    const threshold = barge ? Math.max(0.06, floor * 7) : Math.max(0.02, floor * 3.2);
    const voiced = lv > threshold;
    if (barge) {
      bargeMs = voiced ? bargeMs + TICK_MS : 0;
      if (bargeMs >= 350) {
        bargeMs = 0;
        bargedAt = now;
        window.nino.voice.stop();
        rec.spoke = true;
        rec.speechMs = Math.max(rec.speechMs, MIN_SPEECH_MS);
        rec.lastVoice = now;
        lastActivity = now;
      }
      return;
    }
    if (!voiced) floor = floor * 0.97 + lv * 0.03;
    if (voiced) {
      rec.speechMs += TICK_MS;
      rec.lastVoice = now;
      if (!rec.spoke && rec.speechMs >= MIN_SPEECH_MS) { rec.spoke = true; lastActivity = now; ui(); }
    }
    if (rec.spoke && now - rec.lastVoice > SILENCE_END_MS) return stopRecorder();
    if (now - rec.started > MAX_UTTERANCE_MS) return stopRecorder();
    if (!rec.spoke && now - rec.started > NO_SPEECH_MS) {
      if (mode === 'continuous') { stopRecorder({ cancel: true }); } // reinicia el intento descartando el audio
      else { stopRecorder({ cancel: true }); toast('No te he oído. Prueba otra vez.'); }
    }
    if (mode === 'continuous' && now - lastActivity > CONTINUOUS_IDLE_OFF_MS) {
      toast('Voz continua desactivada por inactividad.');
      setMode('off');
    }
  }

  async function setMode(next) {
    if (next === mode) return;
    if (next === 'off') {
      mode = 'off';
      stopRecorder({ cancel: true });
      shutdownIfIdle();
      return;
    }
    if (transcribing) return;
    if (!(await openStream())) { mode = 'off'; ui(); return; }
    window.nino.voice.listening(true);
    mode = next;
    lastActivity = performance.now();
    if (!rec) startRecorder();
    ui();
  }

  function onMicClick() {
    if (mode === 'off') return setMode('single');
    if (mode === 'single') {
      // parar y enviar lo grabado hasta ahora
      if (rec) { rec.spoke = rec.spoke || rec.speechMs >= MIN_SPEECH_MS; stopRecorder(); }
      return;
    }
    return setMode('off');
  }

  function init() {
    ({ micBtn, recBox } = window.Chat.els);
    recText = recBox.querySelector('#rec-text');
    levelBar = recBox.querySelector('#rec-level i');
    contBtn = h('button', { class: 'linkbtn', style: 'margin-left:10px', 'aria-pressed': 'false', onclick: () => setMode(mode === 'continuous' ? 'off' : 'continuous') });
    window.Chat.els.hint.after(contBtn);
    micBtn.addEventListener('click', onMicClick);
    window.nino.on.speaking((on) => {
      nninoSpeaking = !!on;
      if (!on && performance.now() - bargedAt > 1500) resumeAt = performance.now() + RESUME_AFTER_SPEECH_MS;
      ui();
    });
    document.addEventListener('nino:busy', ui);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && mode !== 'off') { setMode('off'); } });
    window.addEventListener('beforeunload', () => closeStream());
    ui();
  }

  window.Mic = { init, stop: () => setMode('off'), isActive: () => mode !== 'off' };
})();
