import assert from "node:assert";
import def, {parseSchedule, formatSchedule, schedulePayload, scheduleFromReport, estimate} from "./saswell-schedule.mjs";
import * as zhc from "zigbee-herdsman-converters";
import {setLogger} from "zigbee-herdsman-converters/lib/logger";
setLogger({debug: () => {}, info: (m, n) => console.log("INFO", n, m), warning: console.warn, error: console.error});
// parse / format
assert.equal(formatSchedule(parseSchedule("6:00/20 08:00/16.5  18:00/20,0 22:00/16")), "06:00/20.0 08:00/16.5 18:00/20.0 22:00/16.0");
for (const bad of ["", "06:00/20 05:00/16", "25:00/20", "06:00/31", "06:00/20.3", "a b c d e", "06:00/20 07:00/20 08:00/20 09:00/20 10:00/20"]) assert.throws(() => parseSchedule(bad), bad);
// payload: Monday = bit 0, Sunday = bit 6
assert.deepEqual([...schedulePayload(0, parseSchedule("06:00/20 22:00/16"))], [1, 4, 1, 104, 0, 200, 5, 40, 0, 160, 5, 40, 0, 160, 5, 40, 0, 160]);
assert.equal(formatSchedule(scheduleFromReport([4, 1, 104, 0, 200, 5, 40, 0, 160, 5, 40, 0, 160, 5, 40, 0, 160])), "06:00/20.0 22:00/16.0");
assert.equal(estimate("idle", 16.5, 17, "heat"), "heat");
assert.equal(estimate("heat", 16.9, 17, "auto"), "heat");
assert.equal(estimate("idle", 16.9, 17, "auto"), "idle");
assert.equal(estimate("heat", 17, 17, "heat"), "idle");
assert.equal(estimate("heat", 10, 17, "off"), "idle");
// definition through zhc like Z2M
def.externalConverterName = "saswell-schedule.mjs";
zhc.addExternalDefinition(def);
const dev = {ieeeAddr: "0x1", modelID: "TS0601", manufacturerName: "_TZE200_yw7cahqs", endpoints: [], getEndpoint: () => null, type: "EndDevice"};
const found = await zhc.findByDevice(dev);
assert.equal(found.model, "SEA801-Zigbee/SEA802-Zigbee");
assert.ok(found.description.includes("weekly program"));
const exps = typeof found.exposes === "function" ? found.exposes(dev, {}) : found.exposes;
const names = exps.map((x) => x.name || x.type);
assert.ok(names.includes("schedule_monday") && names.includes("schedule_sunday") && names.includes("climate"), names.join());
// fromZigbee: our converter reads all DPs, estimates heating
const fz = found.fromZigbee.find((c) => c.convert && c.convert.toString().includes("realState"));
const mk = (dps) => ({data: {dpValues: dps.map(([dp, datatype, data]) => ({dp, datatype, data: Buffer.from(data)}))}});
const meta = {device: {ieeeAddr: "0x1"}, state: {system_mode: "auto", running_state: undefined, current_heating_setpoint: 17}, options: {friendly_name: "Test"}};
let out = fz.convert(found, mk([[101, 1, [1]], [102, 2, [0, 0, 0, 160]]]), null, {}, meta);
assert.equal(out.local_temperature, 16); assert.equal(out.running_state, "heat"); assert.equal(out.heating, "ON");
meta.state = {...meta.state, ...out, local_temperature: 16};
out = fz.convert(found, mk([[102, 2, [0, 0, 0, 172]]]), null, {}, meta);
assert.equal(out.running_state, "idle");
out = fz.convert(found, mk([[103, 2, [0, 0, 0, 200]], [123, 0, [4, 1, 104, 0, 200, 5, 40, 0, 160, 5, 40, 0, 160, 5, 40, 0, 160]]]), null, {}, meta);
assert.equal(out.current_heating_setpoint, 20); assert.equal(out.schedule_monday, "06:00/20.0 22:00/16.0");
out = fz.convert(found, mk([[104, 2, [0, 0, 0, 0]]]), null, {}, meta);
assert.equal(out.position, 0); assert.equal(out.running_state, "idle");
out = fz.convert(found, mk([[102, 2, [0, 0, 0, 100]]]), null, {}, meta); // real state known now: no estimate
assert.equal(out.running_state, undefined);
// day order: DP 123 = Monday, DP 129 = Sunday
out = fz.convert(found, mk([[129, 0, [4, 1, 104, 0, 200, 5, 40, 0, 160, 5, 40, 0, 160, 5, 40, 0, 160]]]), null, {}, meta);
assert.equal(out.schedule_sunday, "06:00/20.0 22:00/16.0"); assert.equal(out.schedule_monday, undefined);
// toZigbee: sends DP 109 and keeps the text
const tz = found.toZigbee.find((c) => c.key.includes("schedule_friday"));
const sent = [];
class Endpoint { constructor() { this.ID = 1; this.deviceIeeeAddress = "0x1"; } async command(cl, cmd, payload) { sent.push(payload); } getDevice() { return dev; } }
const ep = new Endpoint();
const res = await tz.convertSet(ep, "schedule_friday", "06:00/21 22:00/15", {options: {}, message: {}, device: dev, mapped: found, state: {}});
assert.deepEqual(res, {state: {schedule_friday: "06:00/21.0 22:00/15.0"}});
assert.equal(sent.length, 1); assert.equal(sent[0].dpValues[0].dp, 109); assert.equal(sent[0].dpValues[0].data[0], 1 << 4); // Friday = bit 4 (Monday first)
await assert.rejects(() => tz.convertSet(ep, "schedule_friday", "bad", {options: {}, device: dev, mapped: found, state: {}}));
const q = [];
await tz.convertGet({command: async (...a) => q.push(a)}, "schedule_monday", {});
assert.deepEqual(q, [["manuSpecificTuya", "dataQuery", {}]]);
console.log("all saswell tests passed");
