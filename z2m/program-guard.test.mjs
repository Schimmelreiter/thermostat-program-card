import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Guard, {parseProgram, expected, normalize} from "./program-guard.mjs";
process.env.ZIGBEE2MQTT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "pg-"));
const prog = {schedule_monday: "06:00/20.0 22:00/16.0", schedule_tuesday: "07:00/21.0 21:00/15.0"};
// expected(): Tuesday 05:00 → Monday's last step 16 °C; Tuesday 08:00 → 21 °C
let w = expected(prog, new Date(2026, 10, 24, 5, 0)); assert.equal(w.temp, 16); assert.equal(new Date(w.since).getHours(), 22);
w = expected(prog, new Date(2026, 10, 24, 8, 0)); assert.equal(w.temp, 21);
assert.equal(expected({}, new Date()), null);
assert.equal(parseProgram("06:00/16.0 08:00/16.0 00:00/16.0 NaN:NaN/NaN").length, 2);
assert.equal(normalize("06:00/12.0 08:00/16.0 18:00/22.0 20:00/20.0 NaN:NaN/NaN NaN:NaN/NaN"), "06:00/12.0 08:00/16.0 18:00/22.0 20:00/20.0 20:00/20.0 20:00/20.0");
assert.equal(normalize("00:00/16 05:22/17"), "00:00/16.0 05:22/17.0");
// extension with a fake bus
const handlers = {}; const emitted = []; const logs = [];
const bus = {onMQTTMessage: (k, f) => (handlers.mqtt = f), onStateChange: (k, f) => (handlers.state = f), onDeviceAnnounce: (k, f) => (handlers.ann = f), removeListeners: () => {}, emitMQTTMessage: (d) => { emitted.push(d); handlers.mqtt(d); }};
const dev = {ieeeAddr: "0x1", name: "Heizung Test", definition: {}, isDevice: () => true, exposes: () => [{name: "schedule_monday"}]};
const other = {ieeeAddr: "0x2", name: "Lampe", definition: {}, isDevice: () => true, exposes: () => [{name: "state"}]};
const zigbee = {resolveEntity: (n) => ([dev, other].find((d) => d.name === n || d.ieeeAddr === n))};
const g = new Guard(zigbee, null, null, null, bus, null, null, null, {get: () => ({mqtt: {base_topic: "z2m"}})}, {info: (m) => logs.push(m), warning: (m) => logs.push(m)});
await g.start();
// the card writes Monday → kept
handlers.mqtt({topic: "z2m/Heizung Test/set", message: JSON.stringify({schedule_monday: "06:00/20.0 22:00/16.0"})});
handlers.mqtt({topic: "z2m/Lampe/set", message: JSON.stringify({state: "ON"})});
// Home Assistant: one key per topic, bare value
handlers.mqtt({topic: "z2m/Heizung Test/set/schedule_sunday", message: "08:00/21.0 23:00/16.0"});
assert.equal(g.data["0x1"].days.schedule_sunday, "08:00/21.0 23:00/16.0");
handlers.mqtt({topic: "z2m/Heizung Test/set/current_heating_setpoint", message: "19"});
assert.ok(g.data["0x1"].manualAt > 0); g.data["0x1"].manualAt = 0; delete g.data["0x1"].days.schedule_sunday;
let saved = JSON.parse(fs.readFileSync(path.join(process.env.ZIGBEE2MQTT_DATA, "program-guard.json")));
assert.deepEqual(Object.keys(saved), ["0x1"]); assert.equal(saved["0x1"].days.schedule_monday, "06:00/20.0 22:00/16.0");
// valve reports another Monday program → resend (fast timers for the test)
const st = (update, to = {system_mode: "auto"}) => handlers.state({entity: dev, to, update});
g.later = function (device, why, delay) { this.lastWhy = why; Object.getPrototypeOf(this).later.call(this, device, why, 1); };
const sleepOrig = globalThis.setTimeout;
st({schedule_monday: "06:00/16.0 08:00/16.0 18:00/16.0 20:00/16.0"});
await new Promise((r) => sleepOrig(r, 2200));
assert.ok(logs.some((l) => l.includes("reports another program for monday")), logs.join("|"));
assert.equal(emitted.length, 1); assert.equal(JSON.parse(emitted[0].message).schedule_monday, "06:00/20.0 22:00/16.0");
// own resend did not count as manual and is kept unchanged
saved = JSON.parse(fs.readFileSync(path.join(process.env.ZIGBEE2MQTT_DATA, "program-guard.json")));
assert.equal(saved["0x1"].manualAt, 0);
// contradicting setpoint: blocked for 6 h after a resend
g.lastWhy = null;
g.now = () => new Date(2026, 10, 23, 12, 0); // Monday 12:00 → 20 °C wanted
st({current_heating_setpoint: 16});
assert.equal(g.lastWhy, "setpoint 16 °C instead of 20 °C"); assert.equal(g.timers.size, 0); // gap active → no timer
g.data["0x1"].sentAt = 0;
st({current_heating_setpoint: 16});
assert.equal(g.timers.size, 1);
clearTimeout([...g.timers.values()][0]); g.timers.clear();
// manual setpoint after the last step → no resend
handlers.mqtt({topic: "z2m/Heizung Test/set", message: JSON.stringify({current_heating_setpoint: 16})});
g.lastWhy = null; st({current_heating_setpoint: 16});
assert.equal(g.lastWhy, null);
// matching setpoint or mode heat → nothing
g.data["0x1"].manualAt = 0; g.lastWhy = null;
st({current_heating_setpoint: 20}); st({current_heating_setpoint: 16}, {system_mode: "heat"});
assert.equal(g.lastWhy, null);
// near a step (12:01 Tuesday 07:00 step → at 07:02) → nothing
handlers.mqtt({topic: "z2m/Heizung Test/set", message: JSON.stringify({schedule_tuesday: "07:00/21.0 21:00/15.0"})}); g.data["0x1"].manualAt = 0;
g.now = () => new Date(2026, 10, 24, 7, 2); st({current_heating_setpoint: 15});
assert.equal(g.lastWhy, null);
// heating state right after a restart for estimated valves
const pubs = [];
g.publishEntityState = (d, p) => pubs.push([d.name, p]);
const sw = {ieeeAddr: "0x3", name: "Saswell", type: "EndDevice", definition: {externalConverterName: "saswell-schedule.mjs"}};
const sw2 = {ieeeAddr: "0x4", name: "Saswell2", type: "EndDevice", definition: {externalConverterName: "saswell-schedule.mjs"}};
g.zigbee = {devicesIterator: function* (p) { for (const d of [dev, sw, sw2, {type: "Coordinator"}]) if (p(d)) yield d; }};
g.state = {get: (d) => ({Saswell: {local_temperature: 18.8, current_heating_setpoint: 18, system_mode: "auto"}, Saswell2: {local_temperature: 15, current_heating_setpoint: 18, running_state: "heat"}})[d.name]};
g.initialHeating();
assert.deepEqual(pubs, [["Saswell", {running_state: "idle", heating: "OFF"}]]);
// program changed for today → setpoint for now sent (auto only), own message not counted as manual
g.zigbee = zigbee; emitted.length = 0;
g.now = () => new Date(2026, 10, 27, 6, 40); // Friday
g.state = {get: () => ({system_mode: "auto", current_heating_setpoint: 18})};
const realST = globalThis.setTimeout;
globalThis.setTimeout = (f, ms) => realST(f, 1);
handlers.mqtt({topic: "z2m/Heizung Test/set/schedule_friday", message: "00:00/17.0 05:00/20.0 21:00/17.0"});
await new Promise((r) => realST(r, 20));
assert.deepEqual(emitted.map((x) => JSON.parse(x.message)), [{current_heating_setpoint: 20}]);
assert.equal(g.data["0x1"].manualAt, 0);
// same temperature for now → nothing; mode heat → nothing
emitted.length = 0;
handlers.mqtt({topic: "z2m/Heizung Test/set/schedule_friday", message: "00:00/17.0 06:00/20.0 21:00/17.0"});
g.state = {get: () => ({system_mode: "heat", current_heating_setpoint: 18})};
handlers.mqtt({topic: "z2m/Heizung Test/set/schedule_friday", message: "00:00/17.0 06:00/22.0 21:00/17.0"});
await new Promise((r) => realST(r, 20));
assert.equal(emitted.length, 0);
// driven valves: the step temperature is sent once per step (auto only, not after a manual change)
const sas = {ieeeAddr: "0x9", name: "Sas", type: "EndDevice", definition: {externalConverterName: "saswell-schedule.mjs"}, isDevice: () => true, exposes: () => [{name: "schedule_monday"}]};
g.zigbee = {resolveEntity: (n) => (n === "Sas" || n === "0x9" ? sas : zigbee.resolveEntity(n)), devicesIterator: function* (p) { for (const d of [sas, dev]) if (p(d)) yield d; }};
g.data["0x9"] = {days: {schedule_friday: "00:00/17.0 12:00/22.0 20:00/17.0"}, manualAt: 0, sentAt: Date.now()};
let sasState = {system_mode: "auto", current_heating_setpoint: 20};
g.state = {get: (d) => (d === sas ? sasState : {})};
emitted.length = 0;
g.now = () => new Date(2026, 10, 27, 8, 13);
g.steps(); await new Promise((r) => realST(r, 20));
assert.deepEqual(emitted.map((x) => [x.topic, JSON.parse(x.message)]), [["z2m/Sas/set", {current_heating_setpoint: 17}]]);
emitted.length = 0; g.steps(); await new Promise((r) => realST(r, 20));
assert.equal(emitted.length, 0); // same step: once
g.now = () => new Date(2026, 10, 27, 12, 0, 20); sasState = {system_mode: "auto", current_heating_setpoint: 17};
g.steps(); await new Promise((r) => realST(r, 20));
assert.deepEqual(emitted.map((x) => JSON.parse(x.message)), [{current_heating_setpoint: 22}]);
emitted.length = 0; g.data["0x9"].manualAt = new Date(2026, 10, 27, 12, 5).getTime();
g.now = () => new Date(2026, 10, 27, 20, 0, 10); sasState = {system_mode: "heat", current_heating_setpoint: 25};
g.steps(); await new Promise((r) => realST(r, 20));
assert.equal(emitted.length, 0); // mode heat: nothing
globalThis.setTimeout = realST;
await g.stop();
console.log("all guard tests passed");
