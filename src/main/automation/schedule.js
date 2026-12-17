'use strict';
/** Horarios de las automatizaciones (hora local del ordenador). Funciones puras. */

const DAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const MIN_INTERVAL = 15; // minutos: protege el cupo gratuito de Groq

/** Días: 1 = lunes … 7 = domingo (como se dice en español). Devuelve un horario normalizado o lanza Error. */
function normalizeSchedule(s) {
  if (!s || typeof s !== 'object') throw new Error('Falta el horario.');
  const type = s.type;
  if (type === 'daily' || type === 'weekly') {
    const m = TIME_RE.exec(String(s.time || '').trim());
    if (!m) throw new Error('La hora debe tener formato HH:MM (por ejemplo 09:30).');
    const time = `${m[1].padStart(2, '0')}:${m[2]}`;
    if (type === 'daily') return { type, time };
    const days = [...new Set((Array.isArray(s.days) ? s.days : []).map(Number))].filter((d) => Number.isInteger(d) && d >= 1 && d <= 7).sort((a, b) => a - b);
    if (!days.length) throw new Error('Indica al menos un día de la semana (1 = lunes … 7 = domingo).');
    return { type, time, days };
  }
  if (type === 'interval') {
    const every = Number(s.everyMin);
    if (!Number.isFinite(every) || every < MIN_INTERVAL || every > 10080) throw new Error(`El intervalo debe ser de ${MIN_INTERVAL} minutos a 7 días.`);
    return { type, everyMin: Math.round(every) };
  }
  if (type === 'once') {
    const at = Number(s.at);
    if (!Number.isFinite(at) || at < 1e12) throw new Error('Fecha y hora no válidas.');
    return { type, at: Math.round(at) };
  }
  throw new Error('Tipo de horario no válido (daily, weekly, interval u once).');
}

/** Próxima ejecución (ms) estrictamente posterior a `after`; null si ya no hay más. */
function nextRun(schedule, after) {
  if (schedule.type === 'once') return schedule.at > after ? schedule.at : null;
  if (schedule.type === 'interval') return after + schedule.everyMin * 60000;
  const [hh, mm] = schedule.time.split(':').map(Number);
  const base = new Date(after);
  for (let i = 0; i <= 8; i++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i, hh, mm, 0, 0);
    const iso = d.getDay() === 0 ? 7 : d.getDay();
    if (d.getTime() > after && (schedule.type === 'daily' || schedule.days.includes(iso))) return d.getTime();
  }
  return null;
}

function describeSchedule(s) {
  const dayName = (d) => DAYS[d % 7];
  if (s.type === 'daily') return `cada día a las ${s.time}`;
  if (s.type === 'weekly') return `${s.days.length === 5 && s.days.join('') === '12345' ? 'de lunes a viernes' : `los ${s.days.map(dayName).join(', ')}`} a las ${s.time}`;
  if (s.type === 'interval') return s.everyMin % 60 === 0 ? `cada ${s.everyMin / 60} h` : `cada ${s.everyMin} min`;
  return `una vez, el ${new Date(s.at).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' })}`;
}

module.exports = { normalizeSchedule, nextRun, describeSchedule, MIN_INTERVAL, DAYS };
