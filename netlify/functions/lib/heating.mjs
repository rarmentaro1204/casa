import { getStore } from '@netlify/blobs';
import { config, command } from './core.mjs';
import { readThermostat } from './meross.mjs';

const store = () => getStore('casa');
const RETRY_MS = 90e3;
export const SMART_MAX = 30; // l'accensione intelligente sposta la partenza al massimo di 30 minuti, prima o dopo

export function romeNow(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' }).formatToParts(d).map((x) => [x.type, x.value]));
  const hhmm = `${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
  const day = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday) + 1; // 1=lun … 7=dom
  return { hhmm, day, date: `${p.year}-${p.month}-${p.day}` };
}
export const toMin = (x) => +x.slice(0, 2) * 60 + +x.slice(3, 5);
export const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// ---------------------------------------------------------------- orari per termosifone
// Ogni termosifone (tranne quelli "sempre al massimo") ha i suoi orari, salvati su Netlify Blobs:
// { temp: 21, low: null | 15, weekdays: [['06:00','08:00'], …], weekend: [...] }
// temp = temperatura nelle fasce; low = fuori fascia (null = spento).
// Se non hai mai salvato nulla valgono gli orari di config/devices.json.
export const scheduledIds = () => config.devices.filter((d) => d.type === 'thermostat' && !config.heating.always.includes(d.id)).map((d) => d.id);

function defaults() {
  const h = config.heating, out = {};
  for (const id of scheduledIds()) {
    const base = h.base.devices.includes(id), grp = h.group.includes(id);
    out[id] = { temp: h.temp, low: base ? h.base.temp : null, weekdays: grp ? h.winter.weekdays : [], weekend: grp ? h.winter.weekend : [] };
    if (h.valves?.[id]) out[id] = { ...out[id], ...h.valves[id] }; // orari iniziali per termosifone (devices.json → heating.valves)
  }
  return out;
}

export async function getSchedule() {
  const s = (await store().get('valveSchedules', { type: 'json' })) || {}, def = defaults(), valves = {};
  for (const id of Object.keys(def)) valves[id] = { ...def[id], ...(s.valves?.[id] || {}) };
  return { valves, smart: { enabled: s.smart?.enabled ?? true, max: SMART_MAX }, saved: !!s.valves };
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function cleanSlots(list) {
  const ok = (Array.isArray(list) ? list : []).map(([a, b]) => [a, b === '00:00' ? '24:00' : b])
    .filter(([a, b]) => HHMM.test(a) && (HHMM.test(b) || b === '24:00') && a < b)
    .sort((x, y) => (x[0] < y[0] ? -1 : 1));
  const out = []; // le fasce che si sovrappongono si uniscono
  for (const s of ok) { const l = out.at(-1); if (l && s[0] <= l[1]) { if (s[1] > l[1]) l[1] = s[1]; } else out.push([...s]); }
  if (out.length > 6) throw new Error('Massimo 6 fasce al giorno');
  return out;
}
const deg = (t) => { const n = Math.round(+t * 2) / 2; if (!(n >= 5 && n <= 30)) throw new Error('Temperatura fuori range (5–30°)'); return n; };

export async function saveSchedule({ valves = {}, smart } = {}) {
  const cur = await getSchedule(), ids = scheduledIds();
  const next = { valves: Object.fromEntries(ids.map((id) => [id, cur.valves[id]])), smart: { enabled: cur.smart.enabled } };
  for (const [id, v] of Object.entries(valves || {})) {
    if (!ids.includes(id)) throw new Error(`Termosifone sconosciuto: ${id}`);
    next.valves[id] = { temp: deg(v.temp), low: v.low == null ? null : deg(v.low), weekdays: cleanSlots(v.weekdays), weekend: cleanSlots(v.weekend) };
  }
  if (typeof smart?.enabled === 'boolean') next.smart.enabled = smart.enabled;
  await store().setJSON('valveSchedules', next);
  await planSmart().catch((e) => console.error('smart', e.message)); // se una fascia parte a breve, decide subito
  return applyHeating({ budget: 7000 });
}

// ---------------------------------------------------------------- accensione intelligente
// Mezz'ora prima di ogni fascia guarda la temperatura della stanza (dalla valvola) e quella esterna (Open-Meteo)
// e decide di quanto spostare l'accensione, una volta sola per fascia:
//   + ogni grado che in stanza manca oltre 2° all'obiettivo → parte 8 minuti prima
//   + ogni grado sotto gli 8° fuori → 1,5 minuti prima (sopra gli 8° → dopo)
// Arrotondato a 5 minuti, al massimo 30 minuti prima o dopo (e mai oltre metà fascia in ritardo).
// Lo spegnimento resta all'orario impostato.
export function computeLead({ tin, tout, target, max = SMART_MAX, len = 120 }) {
  if (tin == null && tout == null) return 0;
  let x = 0;
  if (tin != null) x += 8 * (target - tin - 2);
  if (tout != null) x += 1.5 * (8 - tout);
  const r = Math.round(x / 5) * 5, late = Math.min(max, Math.floor(len / 10) * 5);
  return Math.max(-late, Math.min(max, r)) || 0;
}

const getLeads = async () => (await store().get('smartLeads', { type: 'json' })) || {};
export const heatCtx = async () => { const [sched, leads] = await Promise.all([getSchedule(), getLeads()]); return { sched, leads }; };

async function outdoorTemp() {
  const c = await store().get('outdoor', { type: 'json' });
  if (c && Date.now() - c.at < 15 * 60e3) return c.t;
  const { lat, lon } = config.location || {};
  if (lat == null || lon == null) return null;
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m&timezone=Europe%2FRome`, { signal: AbortSignal.timeout(6000) }).then((x) => x.json());
  const t = r?.current?.temperature_2m;
  if (typeof t !== 'number') return null;
  await store().setJSON('outdoor', { t, at: Date.now() });
  return t;
}

// Chiamata ogni minuto dallo scheduler. Lavora (e legge valvole e meteo) solo quando una fascia parte entro 35 minuti.
export async function planSmart(at = new Date()) {
  const [mode, policy, ctx] = await Promise.all([getMode(), getPolicy(), heatCtx()]);
  if (!ctx.sched.smart.enabled || mode !== 'inverno' || policy !== 'app') return [];
  const now = romeNow(at), m = toMin(now.hhmm), max = ctx.sched.smart.max, todo = [];
  for (const [id, v] of Object.entries(ctx.sched.valves)) {
    for (const [a, b] of now.day <= 5 ? v.weekdays : v.weekend) {
      const key = `${id}|${now.date}|${a}`, until = toMin(a) - m;
      if (until > 0 && until <= max + 5 && !(key in ctx.leads)) todo.push({ id, v, a, b, key });
    }
  }
  if (!todo.length) return [];
  const tout = await outdoorTemp().catch(() => null);
  const leads = Object.fromEntries(Object.entries(ctx.leads).filter(([k]) => k.split('|')[1] >= now.date)); // via i giorni passati
  for (const t of todo) {
    const dev = config.devices.find((d) => d.id === t.id);
    const tin = await readThermostat(dev).then((r) => (r.online && typeof r.current === 'number' ? r.current : null)).catch(() => null);
    const lead = computeLead({ tin, tout, target: t.v.temp, max, len: toMin(t.b) - toMin(t.a) });
    leads[t.key] = { lead, tin, tout, at: at.getTime() };
  }
  await store().setJSON('smartLeads', leads);
  return todo.map((t) => ({ device: t.id, start: t.a, ...leads[t.key] }));
}

// Fasce di oggi con la partenza spostata dall'accensione intelligente: [inizio, fine, anticipo, orario impostato] in minuti.
export function effSlots(id, v, now, ctx) {
  return (now.day <= 5 ? v.weekdays : v.weekend).map(([a, b]) => {
    const l = ctx?.leads?.[`${id}|${now.date}|${a}`]?.lead || 0;
    return [Math.max(0, Math.min(toMin(b) - 15, toMin(a) - l)), toMin(b), l, a];
  });
}
const slotAt = (id, v, now, ctx) => { const m = toMin(now.hhmm); return effSlots(id, v, now, ctx).some(([s, e]) => m >= s && m < e); };

// Termosifoni in fascia adesso (solo "Casa inverno" con orari dell'app).
export function inSlotIds(at, ctx) {
  const now = romeNow(at);
  return Object.entries(ctx.sched.valves).filter(([id, v]) => slotAt(id, v, now, ctx)).map(([id]) => id);
}

// ---------------------------------------------------------------- stato desiderato
// policy 'app': gli orari li fa questa app. policy 'meross': in inverno le valvole restano in "programma"
// e seguono gli orari impostati nell'app Meross (l'app non li tocca).
// boost ("Scalda ora"): finché non scade, le valvole indicate vanno alla sua temperatura, poi tornano allo scenario.
export function desired(mode, now = romeNow(), policy = 'app', boost = null, at = Date.now(), ctx = null) {
  const h = config.heating, out = {}, valves = ctx?.sched?.valves || defaults();
  if (mode) {
    for (const id of h.always) out[id] = { on: true, target: 'max' };
    for (const [id, v] of Object.entries(valves)) {
      if (mode === 'estate') out[id] = { on: false };
      else if (mode === 'fuori') out[id] = { on: true, target: h.away.temp };
      else if (policy === 'meross') out[id] = { on: true, mode: 'auto' };
      else out[id] = slotAt(id, v, now, ctx) ? { on: true, target: v.temp } : v.low != null ? { on: true, target: v.low } : { on: false };
    }
  }
  if (boost && boost.until > at) for (const id of boost.ids) out[id] = { on: true, target: boost.temp };
  return out;
}

// Prossimo cambio di stato (orari dell'app o fine di "Scalda ora"), entro 48 ore.
export function nextChange(mode, policy = 'app', from = new Date(), boost = null, ctx = null) {
  const boosting = boost && boost.until > from.getTime();
  if (!boosting && !(mode === 'inverno' && policy === 'app')) return null;
  const sig = (d) => JSON.stringify(desired(mode, romeNow(d), policy, boost, d.getTime(), ctx));
  const start = sig(from);
  for (let i = 1; i <= 2880; i++) {
    const d = new Date(from.getTime() + i * 60e3);
    if (sig(d) !== start) { const r = romeNow(d); return { at: r.hhmm, day: r.day, inMin: i }; }
  }
  return null;
}

export const getMode = async () => (await store().get('mode', { type: 'json' }))?.id || null;
export const getPolicy = async () => (await store().get('policy', { type: 'json' }))?.id || config.heating.defaultPolicy || 'app';
export async function getBoost() {
  const b = await store().get('boost', { type: 'json' });
  return b && b.until > Date.now() ? b : null;
}

// Manda comandi solo quando qualcosa cambia (le pile delle valvole si consumano a ogni comando).
// Le valvole vanno una alla volta; se il tempo a disposizione finisce, le rimaste le completa lo scheduler entro un minuto.
export async function applyHeating({ force = false, budget = 25000 } = {}) {
  const [mode, policy, boost, ctx] = await Promise.all([getMode(), getPolicy(), getBoost(), heatCtx()]);
  if (!mode && !boost) return [];
  const want = desired(mode, romeNow(), policy, boost, Date.now(), ctx), applied = (await store().get('applied', { type: 'json' })) || {};
  const todo = Object.entries(want).filter(([id, cmd]) => {
    const a = applied[id], w = JSON.stringify(cmd);
    return force || !a || a.want !== w || (!a.ok && Date.now() - a.at > RETRY_MS);
  });
  const out = [], deadline = Date.now() + budget;
  for (const [id, cmd] of todo) {
    if (Date.now() > deadline) { delete applied[id]; out.push({ device: id, ok: null }); continue; }
    try { await command(id, cmd); applied[id] = { want: JSON.stringify(cmd), ok: true, at: Date.now() }; out.push({ device: id, ok: true }); }
    catch (e) { applied[id] = { want: JSON.stringify(cmd), ok: false, at: Date.now(), error: e.message }; out.push({ device: id, ok: false, error: e.message }); }
  }
  await store().setJSON('applied', applied);
  return out;
}

export async function setMode(id) {
  if (!config.modes.some((m) => m.id === id)) throw new Error('Scenario sconosciuto');
  await store().setJSON('mode', { id, at: Date.now() });
  return applyHeating({ force: true, budget: 7000 });
}

export async function setPolicy(id) {
  if (!['app', 'meross'].includes(id)) throw new Error('Opzione sconosciuta');
  await store().setJSON('policy', { id });
  return applyHeating({ force: true, budget: 7000 });
}

// "Scalda ora": ids = 'zona' (zona giorno) oppure elenco di valvole. Durata 15–240 minuti.
export async function setBoost({ ids = 'zona', minutes = 60, temp } = {}) {
  const h = config.heating, valves = config.devices.filter((d) => d.type === 'thermostat').map((d) => d.id);
  const list = ids === 'zona' ? h.group : (Array.isArray(ids) ? ids : []).filter((x) => valves.includes(x));
  if (!list.length) throw new Error('Nessuna valvola da scaldare');
  const m = Math.min(240, Math.max(15, Math.round(+minutes || 60)));
  const t = Math.min(30, Math.max(5, +temp || h.temp));
  await store().setJSON('boost', { ids: list, temp: t, until: Date.now() + m * 60e3, minutes: m });
  return applyHeating({ budget: 7000 });
}
export const clearBoost = () => store().delete('boost');
export async function cancelBoost() {
  await clearBoost();
  return applyHeating({ budget: 7000 });
}

const describe = (c) => (c.mode === 'auto' ? 'programma Meross' : !c.on ? 'spenta' : c.target === 'max' ? 'massimo' : `${c.target}°`);

// Cosa dovrebbero fare adesso le valvole, com'è andata l'ultima applicazione, orari di oggi e decisioni dell'accensione intelligente.
export async function status() {
  const [mode, policy, boost, ctx] = await Promise.all([getMode(), getPolicy(), getBoost(), heatCtx()]);
  const now = romeNow(), at = new Date();
  const today = Object.fromEntries(Object.entries(ctx.sched.valves).map(([id, v]) => [id, effSlots(id, v, now, ctx).map(([s, e, lead, a]) => {
    const d = ctx.leads[`${id}|${now.date}|${a}`];
    return { from: hm(s), to: hm(e), set: a, lead, decided: !!d, tin: d?.tin ?? null, tout: d?.tout ?? null };
  })]));
  const sched = { valves: ctx.sched.valves, smart: ctx.sched.smart };
  const slotOn = mode === 'inverno' && policy === 'app' ? inSlotIds(at, ctx) : [];
  if (!mode && !boost) return { mode: null, policy, boost: null, devices: [], next: null, sched, today, slotOn };
  const applied = (await store().get('applied', { type: 'json' })) || {};
  const devices = Object.entries(desired(mode, now, policy, boost, Date.now(), ctx)).map(([id, c]) => {
    const d = config.devices.find((x) => x.id === id), a = applied[id];
    return { id, name: d?.subName || id, want: describe(c), ok: a ? a.ok : null, error: a?.error, at: a?.at, boost: !!boost?.ids.includes(id) };
  });
  return { mode, policy, boost, devices, next: nextChange(mode, policy, at, boost, ctx), sched, today, slotOn };
}
