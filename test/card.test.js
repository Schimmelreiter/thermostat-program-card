const assert = require('assert');
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><body></body>');
global.window = dom.window; global.document = dom.window.document; global.HTMLElement = dom.window.HTMLElement; global.customElements = dom.window.customElements;
const { parseProgram, formatProgram, validRows, activeRow } = require('../thermostat-program-card.js');
// AVATTO text with padding
let p = parseProgram('06:00/12.0 08:00/16.0 18:00/22.0 20:00/20.0 NaN:NaN/NaN NaN:NaN/NaN');
assert.deepStrictEqual(p.rows.map((r) => r.min), [360, 480, 1080, 1200]); assert.strictEqual(p.slots, 6);
p = parseProgram('06:00/16.0 08:00/16.0 18:00/16.0 20:00/16.0 00:00/16.0 00:00/16.0');
assert.strictEqual(p.rows.length, 4);
assert.strictEqual(formatProgram(p.rows.slice(0, 2), 6), '06:00/16.0 08:00/16.0 08:00/16.0 08:00/16.0 08:00/16.0 08:00/16.0');
assert.strictEqual(formatProgram([{ min: 0, temp: 16 }, { min: 322, temp: 16.5 }], 2), '00:00/16.0 05:22/16.5');
assert.strictEqual(parseProgram('').rows.length, 0);
assert.ok(validRows([{ min: 1, temp: 20 }, { min: 2, temp: 5 }]) && !validRows([{ min: 2, temp: 20 }, { min: 2, temp: 20 }]) && !validRows([]));
assert.strictEqual(activeRow([{ min: 360 }, { min: 1320 }], 100), 1);
assert.strictEqual(activeRow([{ min: 360 }, { min: 1320 }], 400), 0);
// card
(async () => {
  const calls = [];
  const st = {
    'climate.heizung_bad': { state: 'auto', attributes: { friendly_name: 'Heizung Bad', current_temperature: 17.7, temperature: 17, hvac_action: 'heating' } },
    'climate.heizung_kuche': { state: 'heat', attributes: { friendly_name: 'Heizung Küche', current_temperature: 18, temperature: 16, hvac_action: 'idle' } },
    'climate.wohnzimmer': { state: 'off', attributes: {} },
  };
  for (const d of ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']) {
    st[`text.heizung_bad_schedule_${d}`] = { state: d === 'monday' ? '06:00/20.0 22:00/16.0' : '' };
    st[`text.heizung_kuche_schedule_${d}`] = { state: '06:00/16.0 08:00/16.0 18:00/16.0 20:00/16.0 00:00/16.0 00:00/16.0' };
  }
  const hass = { states: st, language: 'de', callService: async (...a) => calls.push(a) };
  const c = document.createElement('thermostat-program-card');
  document.body.appendChild(c);
  c.setConfig({ title: 'Heizprogramm' });
  c.hass = hass;
  const r = c.shadowRoot;
  assert.strictEqual(r.querySelectorAll('.chip').length, 2); // wohnzimmer has no program
  assert.ok(r.querySelector('.chip.on').textContent.includes('Bad'));
  r.querySelector('[data-day="0"]').click();
  assert.strictEqual(r.querySelectorAll('.row').length, 2);
  assert.ok(r.querySelector('[data-a="save"]').disabled);
  r.querySelector('[data-dt="0:1"]').click();
  assert.ok(r.querySelector('.temp').textContent.startsWith('20.5'));
  assert.ok(!r.querySelector('[data-a="save"]').disabled);
  assert.ok(r.querySelector('.day.dirty'));
  r.querySelector('[data-a="add"]').click();
  assert.strictEqual(r.querySelectorAll('.row').length, 3);
  const tm = r.querySelectorAll('input.tm')[2]; tm.value = '12:00'; tm.dispatchEvent(new window.Event('change'));
  assert.deepStrictEqual([...r.querySelectorAll('input.tm')].map((x) => x.value), ['06:00', '12:00', '22:00']);
  r.querySelector('[data-a="save"]').click();
  await new Promise((s) => setTimeout(s, 0));
  assert.deepStrictEqual(calls.pop(), ['text', 'set_value', { entity_id: 'text.heizung_bad_schedule_monday', value: '06:00/20.5 12:00/16.0 22:00/16.0' }]);
  // copy Monday of Bad to Küche Tue + Wed (Küche needs 6 entries)
  st['text.heizung_bad_schedule_monday'] = { state: '06:00/20.5 12:00/16.0 22:00/16.0' }; c.hass = { ...hass, states: { ...st } };
  r.querySelector('[data-a="copy"]').click();
  r.querySelector('[data-cd="1"]').click(); r.querySelector('[data-cd="2"]').click();
  r.querySelector('[data-cv="0"]').click(); // untick Bad
  r.querySelector('[data-cv="1"]').click(); // tick Küche
  r.querySelector('[data-a="copygo"]').click();
  await new Promise((s) => setTimeout(s, 0));
  assert.deepStrictEqual(calls.slice(-2), [
    ['text', 'set_value', { entity_id: 'text.heizung_kuche_schedule_tuesday', value: '06:00/20.5 12:00/16.0 22:00/16.0 22:00/16.0 22:00/16.0 22:00/16.0' }],
    ['text', 'set_value', { entity_id: 'text.heizung_kuche_schedule_wednesday', value: '06:00/20.5 12:00/16.0 22:00/16.0 22:00/16.0 22:00/16.0 22:00/16.0' }]]);
  // Küche not in auto → hint and button
  r.querySelector('[data-sel="1"]').click();
  assert.ok(r.querySelector('.hint'));
  r.querySelector('[data-a="auto"]').click();
  await new Promise((s) => setTimeout(s, 0));
  assert.deepStrictEqual(calls.pop(), ['climate', 'set_hvac_mode', { entity_id: 'climate.heizung_kuche', hvac_mode: 'auto' }]);
  console.log('all card tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
// dialog card
(async () => {
  const calls = [];
  const st = { 'climate.dg_bad': { state: 'auto', attributes: { friendly_name: 'DG Bad', hvac_modes: ['auto', 'heat', 'off'], current_temperature: 12, temperature: 15 } },
    'climate.kueche': { state: 'heat', attributes: { friendly_name: 'Küche', hvac_modes: ['auto', 'heat', 'off'] } } };
  for (const d of ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']) { st[`text.dg_bad_schedule_${d}`] = { state: '06:00/15.0 22:00/15.0' }; st[`text.kueche_schedule_${d}`] = { state: '06:00/16.0 08:00/16.0 18:00/16.0 20:00/16.0 00:00/16.0 00:00/16.0' }; }
  window.loadCardHelpers = async () => ({ createCardElement: async (c) => { const e = document.createElement('div'); e.className = 'fake-thermo'; e.dataset.cfg = JSON.stringify(c); return e; } });
  const hass = { states: st, language: 'de', entities: { 'climate.dg_bad': { device_id: 'dev1' } }, callService: async (...a) => calls.push(a) };
  const c = document.createElement('thermostat-dialog-card');
  c.setConfig({ entity: 'climate.dg_bad' });
  document.body.appendChild(c);
  c.hass = hass;
  await new Promise((r) => setTimeout(r, 5));
  const r = c.shadowRoot;
  assert.strictEqual(JSON.parse(r.querySelector('.fake-thermo').dataset.cfg).entity, 'climate.dg_bad');
  assert.deepStrictEqual([...r.querySelectorAll('[data-mode]')].map((b) => b.dataset.mode), ['auto', 'heat', 'off']);
  assert.ok(r.querySelector('.mb.on').dataset.mode === 'auto');
  assert.ok(r.querySelector('.prog').hidden);
  r.querySelector('[data-mode="heat"]').click();
  assert.deepStrictEqual(calls.pop(), ['climate', 'set_hvac_mode', { entity_id: 'climate.dg_bad', hvac_mode: 'heat' }]);
  r.querySelector('[data-pen]').click();
  assert.ok(!r.querySelector('.prog').hidden);
  const pc = r.querySelector('thermostat-program-card').shadowRoot;
  assert.strictEqual(pc.querySelectorAll('.chip').length, 0);
  assert.strictEqual(pc.querySelectorAll('.row').length, 2);
  pc.querySelector('[data-a="copy"]').click();
  assert.strictEqual(pc.querySelectorAll('[data-cv]').length, 2); // all thermostats as copy targets
  r.querySelector('[data-pen]').click();
  assert.ok(r.querySelector('.prog').hidden);
  console.log('dialog tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
