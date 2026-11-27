// Thermostat Program Card – the weekly program of radiator thermostats, as simple as in the vendor apps:
// per day up to 4 times with a temperature. Works with every thermostat that Zigbee2MQTT exposes with
// schedule_monday … schedule_sunday text entities ("06:00/20.0 08:00/16.0 …"), e.g. Tuya/AVATTO ME167 or
// Saswell SEA801 with the external converter of this repository.
const TPC_VERSION = '0.1.0';
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const MAX_ROWS = 4;
const I18N = {
  de: {
    days: ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'], daysLong: ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'],
    save: 'Speichern', discard: 'Verwerfen', add: 'Zeit hinzufügen', copy: 'Kopieren nach …', copyGo: 'Übernehmen', cancel: 'Abbrechen',
    toDays: 'Tage', toDevices: 'Thermostate', heating: 'heizt', idle: 'untätig', noProgram: 'Kein Programm gelesen – Zeiten eintragen und speichern.',
    notAuto: 'Das Programm wirkt nur im Modus „Auto“.', setAuto: 'Auf Auto stellen', saved: 'Gespeichert', order: 'Zeiten müssen aufsteigend und verschieden sein',
    none: 'Keine Thermostate mit Wochenprogramm gefunden.', now: 'jetzt', remove: 'Zeile entfernen', unsaved: 'nicht gespeichert',
  },
  en: {
    days: ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'], daysLong: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
    save: 'Save', discard: 'Discard', add: 'Add time', copy: 'Copy to …', copyGo: 'Apply', cancel: 'Cancel',
    toDays: 'Days', toDevices: 'Thermostats', heating: 'heating', idle: 'idle', noProgram: 'No program read – enter times and save.',
    notAuto: 'The program only runs in mode “Auto”.', setAuto: 'Switch to auto', saved: 'Saved', order: 'Times must be ascending and different',
    none: 'No thermostats with a weekly program found.', now: 'now', remove: 'Remove row', unsaved: 'not saved',
  },
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };
const fmtMin = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const fmtT = (t) => (Math.round(t * 10) / 10).toFixed(1);

// "06:00/20.0 08:00/16.0 … NaN:NaN/NaN 00:00/16.0" → rows [{min, temp}] (only the ascending, valid start) + slot count
function parseProgram(text) {
  const toks = String(text || '').trim().split(/\s+/).filter(Boolean);
  const rows = [];
  for (const tok of toks) {
    const m = /^(\d{1,2}):(\d{2})\/(\d+(?:\.\d+)?)$/.exec(tok);
    if (!m) break;
    const min = Number(m[1]) * 60 + Number(m[2]), temp = Number(m[3]);
    if (rows.length && min <= rows[rows.length - 1].min) break; // padding (repeated or 00:00) ends the program
    rows.push({ min, temp });
    if (rows.length === MAX_ROWS) break;
  }
  return { rows, slots: toks.length };
}
// rows → text with exactly `slots` entries (the valve expects a fixed count; extra entries repeat the last one)
function formatProgram(rows, slots) {
  const out = rows.map((r) => `${fmtMin(r.min)}/${fmtT(r.temp)}`);
  const n = slots > rows.length ? slots : out.length;
  while (out.length < n) out.push(out[out.length - 1]);
  return out.join(' ');
}
function validRows(rows) {
  if (!rows.length || rows.length > MAX_ROWS) return false;
  for (let i = 0; i < rows.length; i++) {
    if (!(rows[i].min >= 0 && rows[i].min < 1440) || !(rows[i].temp >= 5 && rows[i].temp <= 30)) return false;
    if (i && rows[i].min <= rows[i - 1].min) return false;
  }
  return true;
}
// index of the row active at minute `now` (the last one before it; before the first: the day's last row)
function activeRow(rows, now) {
  let a = rows.length - 1;
  for (let i = 0; i < rows.length; i++) if (rows[i].min <= now) a = i;
  return a;
}

class ThermostatProgramCard extends HTMLElement {
  static getStubConfig(hass) {
    return { title: 'Heizprogramm' };
  }
  setConfig(config) {
    this._config = Object.assign({ title: '', step: 0.5, min_temp: 5, max_temp: 30 }, config || {});
    this._sel = 0;
    this._day = (new Date().getDay() + 6) % 7;
    this._draft = {};
    this._copy = null;
    this._msg = '';
    if (this._hass) this._render(true);
  }
  set hass(h) {
    this._hass = h;
    this._render(false);
  }
  getCardSize() { return 6; }
  _t(k) { const l = ((this._hass && (this._hass.locale?.language || this._hass.language)) || 'en').slice(0, 2); return (I18N[l] || I18N.en)[k]; }

  // thermostats: configured, else every climate entity that has text.<object>_schedule_monday
  _devices() {
    const st = this._hass.states;
    const list = this._config.entities && this._config.entities.length ? this._config.entities
      : Object.keys(st).filter((e) => e.startsWith('climate.') && st[`text.${e.slice(8)}_schedule_monday`]).sort();
    return list.map((x) => {
      const c = typeof x === 'string' ? { entity: x } : x;
      const obj = c.entity.replace(/^climate\./, '');
      const prefix = c.schedule_prefix || `text.${obj}_schedule_`;
      const s = st[c.entity] || { attributes: {}, state: 'unavailable' };
      return { entity: c.entity, prefix, name: c.name || s.attributes.friendly_name || obj, state: s };
    }).filter((d) => st[`${d.prefix}monday`]);
  }
  _key(d, day) { return `${d.entity}|${day}`; }
  _program(d, day) {
    const s = this._hass.states[`${d.prefix}${DAYS[day]}`];
    return parseProgram(s ? s.state : '');
  }
  _rows(d, day) {
    const k = this._key(d, day);
    return this._draft[k] ? this._draft[k] : this._program(d, day).rows;
  }

  _render(force) {
    if (!this._config || !this._hass) return;
    const devs = this._devices();
    if (this._sel >= devs.length) this._sel = 0;
    const d = devs[this._sel];
    const sig = JSON.stringify([devs.map((x) => [x.entity, x.state.state, x.state.attributes.current_temperature, x.state.attributes.temperature, x.state.attributes.hvac_action,
      DAYS.map((_, i) => (this._hass.states[`${x.prefix}${DAYS[i]}`] || {}).state)]), this._sel, this._day, this._draft, this._copy, this._msg, new Date().getMinutes()]);
    if (!force && sig === this._sig) return;
    this._sig = sig;
    if (!this.shadowRoot) this.attachShadow({ mode: 'open' });
    const t = (k) => this._t(k);
    let body;
    if (!d) body = `<div class="empty">${esc(t('none'))}</div>`;
    else {
      const a = d.state.attributes;
      const chips = devs.map((x, i) => {
        const act = x.state.attributes.hvac_action;
        return `<button class="chip${i === this._sel ? ' on' : ''}" data-sel="${i}"><span class="dot ${act === 'heating' ? 'heat' : act === 'idle' ? 'idle' : ''}"></span>${esc(x.name.replace(/^Heizung\s+/i, ''))}</button>`;
      }).join('');
      const today = (new Date().getDay() + 6) % 7;
      const days = DAYS.map((_, i) => `<button class="day${i === this._day ? ' on' : ''}${i === today ? ' today' : ''}${this._draft[this._key(d, i)] ? ' dirty' : ''}" data-day="${i}">${t('days')[i]}</button>`).join('');
      const rows = this._rows(d, this._day);
      const now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes();
      const act = this._day === today && rows.length ? activeRow(rows, nowMin) : -1;
      const list = rows.map((r, i) => `<div class="row${i === act ? ' act' : ''}">
          <input type="time" class="tm" data-i="${i}" value="${fmtMin(r.min)}" step="60">
          <button class="pm" data-dt="${i}:-1" aria-label="−">−</button><span class="temp">${fmtT(r.temp)} °C</span><button class="pm" data-dt="${i}:1" aria-label="+">+</button>
          ${i === act ? `<span class="now">${esc(t('now'))}</span>` : '<span class="now"></span>'}
          <button class="x" data-del="${i}" title="${esc(t('remove'))}" ${rows.length < 2 ? 'disabled' : ''}>×</button></div>`).join('');
      const dirty = !!this._draft[this._key(d, this._day)];
      const ok = validRows(rows);
      const mode = d.state.state;
      const copy = this._copy ? `<div class="copy"><div class="cl">${esc(t('toDays'))}</div><div class="cg">${DAYS.map((_, i) => `<label><input type="checkbox" data-cd="${i}"${this._copy.days.includes(i) ? ' checked' : ''}>${t('days')[i]}</label>`).join('')}</div>
          <div class="cl">${esc(t('toDevices'))}</div><div class="cg">${devs.map((x, i) => `<label><input type="checkbox" data-cv="${i}"${this._copy.devs.includes(i) ? ' checked' : ''}>${esc(x.name.replace(/^Heizung\s+/i, ''))}</label>`).join('')}</div>
          <div class="btns"><button class="b" data-a="copygo">${esc(t('copyGo'))}</button><button class="b ghost" data-a="copyx">${esc(t('cancel'))}</button></div></div>` : '';
      body = `<div class="chips">${chips}</div>
        <div class="state"><b>${esc(d.name)}</b> · ${a.current_temperature ?? '–'} °C → ${a.temperature ?? '–'} °C${a.hvac_action ? ` · <span class="${a.hvac_action === 'heating' ? 'heat' : ''}">${esc(t(a.hvac_action === 'heating' ? 'heating' : 'idle'))}</span>` : ''}</div>
        ${mode !== 'auto' && mode !== 'unavailable' ? `<div class="hint">${esc(t('notAuto'))} <button class="b small" data-a="auto">${esc(t('setAuto'))}</button></div>` : ''}
        <div class="days">${days}</div>
        <div class="dname">${esc(t('daysLong')[this._day])}${dirty ? ` · <i>${esc(t('unsaved'))}</i>` : ''}</div>
        <div class="list">${rows.length ? list : `<div class="empty">${esc(t('noProgram'))}</div>`}</div>
        ${!ok && rows.length ? `<div class="err">${esc(t('order'))}</div>` : ''}
        <div class="btns">
          <button class="b ghost" data-a="add" ${rows.length >= MAX_ROWS ? 'disabled' : ''}>+ ${esc(t('add'))}</button>
          <span class="sp"></span>
          ${dirty ? `<button class="b ghost" data-a="discard">${esc(t('discard'))}</button>` : ''}
          <button class="b" data-a="save" ${dirty && ok ? '' : 'disabled'}>${esc(t('save'))}</button>
          <button class="b ghost" data-a="copy" ${ok ? '' : 'disabled'}>${esc(t('copy'))}</button>
        </div>${copy}${this._msg ? `<div class="msg">${esc(this._msg)}</div>` : ''}`;
    }
    this.shadowRoot.innerHTML = `<style>${CSS}</style><ha-card>${this._config.title ? `<div class="head">${esc(this._config.title)}</div>` : ''}<div class="body">${body}</div></ha-card>`;
    this._wire(devs, d);
  }

  _edit(d, fn) {
    const k = this._key(d, this._day);
    const rows = this._rows(d, this._day).map((r) => ({ ...r }));
    fn(rows);
    const orig = this._program(d, this._day).rows;
    this._draft = { ...this._draft };
    if (JSON.stringify(rows) === JSON.stringify(orig)) delete this._draft[k]; else this._draft[k] = rows;
    this._msg = '';
    this._render(true);
  }
  async _write(d, day, rows) {
    const slots = Math.max(this._program(d, day).slots, rows.length);
    await this._hass.callService('text', 'set_value', { entity_id: `${d.prefix}${DAYS[day]}`, value: formatProgram(rows, slots > MAX_ROWS ? slots : rows.length) });
  }
  _wire(devs, d) {
    const r = this.shadowRoot;
    r.querySelectorAll('[data-sel]').forEach((b) => b.addEventListener('click', () => { this._sel = Number(b.dataset.sel); this._copy = null; this._msg = ''; this._render(true); }));
    r.querySelectorAll('[data-day]').forEach((b) => b.addEventListener('click', () => { this._day = Number(b.dataset.day); this._msg = ''; this._render(true); }));
    if (!d) return;
    const step = Number(this._config.step) || 0.5;
    r.querySelectorAll('[data-dt]').forEach((b) => b.addEventListener('click', () => {
      const [i, dir] = b.dataset.dt.split(':').map(Number);
      this._edit(d, (rows) => { rows[i].temp = Math.min(this._config.max_temp, Math.max(this._config.min_temp, Math.round((rows[i].temp + dir * step) / step) * step)); });
    }));
    r.querySelectorAll('input.tm').forEach((inp) => inp.addEventListener('change', () => {
      const m = toMin(inp.value);
      if (Number.isNaN(m)) return;
      this._edit(d, (rows) => { rows[Number(inp.dataset.i)].min = m; rows.sort((a, b) => a.min - b.min); });
    }));
    r.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => this._edit(d, (rows) => rows.splice(Number(b.dataset.del), 1))));
    r.querySelectorAll('[data-cd]').forEach((c) => c.addEventListener('change', () => { const i = Number(c.dataset.cd); this._copy.days = c.checked ? [...this._copy.days, i] : this._copy.days.filter((x) => x !== i); }));
    r.querySelectorAll('[data-cv]').forEach((c) => c.addEventListener('change', () => { const i = Number(c.dataset.cv); this._copy.devs = c.checked ? [...this._copy.devs, i] : this._copy.devs.filter((x) => x !== i); }));
    r.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', async () => {
      const a = b.dataset.a, rows = this._rows(d, this._day);
      try {
        if (a === 'add') this._edit(d, (rs) => { const last = rs[rs.length - 1]; rs.push({ min: last ? Math.min(1439, last.min + 60) : 360, temp: last ? last.temp : 20 }); });
        else if (a === 'discard') { this._draft = { ...this._draft }; delete this._draft[this._key(d, this._day)]; this._render(true); }
        else if (a === 'save') {
          await this._write(d, this._day, rows);
          this._draft = { ...this._draft }; delete this._draft[this._key(d, this._day)];
          this._msg = this._t('saved'); this._render(true);
        } else if (a === 'copy') { this._copy = { days: [], devs: [this._sel] }; this._render(true); }
        else if (a === 'copyx') { this._copy = null; this._render(true); }
        else if (a === 'copygo') {
          const days = this._copy.days.length ? this._copy.days : [this._day];
          let n = 0;
          for (const vi of this._copy.devs) for (const day of days) {
            if (vi === this._sel && day === this._day && !this._draft[this._key(d, day)]) continue;
            await this._write(devs[vi], day, rows);
            n++;
          }
          this._copy = null; this._msg = `${this._t('saved')} (${n})`; this._render(true);
        } else if (a === 'auto') await this._hass.callService('climate', 'set_hvac_mode', { entity_id: d.entity, hvac_mode: 'auto' });
      } catch (e) { this._msg = String(e.message || e); this._render(true); }
    }));
  }
}

const CSS = `
:host { display: block; color: var(--primary-text-color); }
.head { padding: 16px 16px 0; font-size: 1.25em; font-weight: 500; }
.body { padding: 12px 16px 16px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
.chip { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--divider-color); background: transparent; color: var(--primary-text-color); border-radius: 16px; padding: 4px 12px; font: inherit; cursor: pointer; }
.chip.on { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: transparent; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--disabled-text-color, #888); }
.dot.heat { background: var(--state-climate-heat-color, #ff8100); }
.dot.idle { background: var(--disabled-text-color, #888); }
.state { color: var(--secondary-text-color); margin-bottom: 8px; }
.state b { color: var(--primary-text-color); font-weight: 500; }
.heat { color: var(--state-climate-heat-color, #ff8100); }
.hint { padding: 8px 10px; border-radius: 8px; background: var(--secondary-background-color); margin-bottom: 8px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.days { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; margin-bottom: 6px; }
.day { border: 1px solid var(--divider-color); background: transparent; color: var(--primary-text-color); border-radius: 8px; padding: 6px 0; font: inherit; font-weight: 500; cursor: pointer; position: relative; }
.day.on { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: transparent; }
.day.today:not(.on) { border-color: var(--primary-color); }
.day.dirty::after { content: ''; position: absolute; top: 3px; right: 4px; width: 6px; height: 6px; border-radius: 50%; background: var(--warning-color, #ffa600); }
.dname { color: var(--secondary-text-color); font-size: .9em; margin: 4px 0 6px; }
.list { display: flex; flex-direction: column; gap: 4px; }
.row { display: grid; grid-template-columns: minmax(90px, 1fr) 36px auto 36px 44px 32px; align-items: center; gap: 6px; padding: 6px 8px; border-radius: 10px; background: var(--secondary-background-color); }
.row.act { outline: 2px solid var(--primary-color); }
.tm { color-scheme: inherit; font: inherit; font-size: 1.1em; padding: 4px 6px; border: 1px solid var(--divider-color); border-radius: 6px; background: var(--card-background-color); color: var(--primary-text-color); min-width: 0; }
.pm { width: 36px; height: 36px; border-radius: 50%; border: 1px solid var(--divider-color); background: var(--card-background-color); color: var(--primary-text-color); font-size: 1.3em; line-height: 1; cursor: pointer; }
.temp { font-size: 1.15em; font-weight: 500; text-align: center; min-width: 70px; }
.now { font-size: .8em; color: var(--primary-color); }
.x { width: 32px; height: 32px; border: 0; background: transparent; color: var(--secondary-text-color); font-size: 1.3em; cursor: pointer; }
.x:disabled { opacity: .3; cursor: default; }
.btns { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 10px; }
.sp { flex: 1; }
.b { border: 0; background: var(--primary-color); color: var(--text-primary-color, #fff); border-radius: 18px; padding: 7px 14px; font: inherit; cursor: pointer; }
.b.small { padding: 4px 10px; }
.b.ghost { background: transparent; color: var(--primary-color); border: 1px solid var(--divider-color); }
.b:disabled { opacity: .45; cursor: default; }
.copy { margin-top: 10px; padding: 10px; border: 1px solid var(--divider-color); border-radius: 10px; }
.cl { font-size: .85em; color: var(--secondary-text-color); margin: 4px 0; }
.cg { display: flex; flex-wrap: wrap; gap: 4px 12px; }
.cg label { display: inline-flex; gap: 4px; align-items: center; }
.err { color: var(--error-color, #db4437); margin-top: 6px; }
.msg { margin-top: 8px; color: var(--secondary-text-color); }
.empty { color: var(--secondary-text-color); padding: 8px 0; }
@media (max-width: 420px) { .row { grid-template-columns: minmax(80px, 1fr) 32px auto 32px 0 28px; } .now { display: none; } .pm { width: 32px; height: 32px; } }
`;

if (!customElements.get('thermostat-program-card')) customElements.define('thermostat-program-card', ThermostatProgramCard);
window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === 'thermostat-program-card')) {
  window.customCards.push({ type: 'thermostat-program-card', name: 'Thermostat Program Card', description: 'Weekly program of radiator thermostats: per day up to 4 times with a temperature.' });
}
console.info(`%c THERMOSTAT-PROGRAM-CARD %c ${TPC_VERSION} `, 'background:#ff8100;color:#fff', 'background:#444;color:#fff');
if (typeof module !== 'undefined') module.exports = { parseProgram, formatProgram, validRows, activeRow };
