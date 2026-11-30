// Saswell SEA801/SEA802 (_TZE200_yw7cahqs): built-in definition plus
//  - weekly program as 7 text fields schedule_monday … schedule_sunday ("06:00/20.0 08:00/16.0 18:00/20.0 22:00/16.0"),
//    like the AVATTO/ME167 valves. Writing sends the day to the valve (DP 109) and Zigbee2MQTT keeps the text in its
//    state, because these valves do not report their program.
//  - heating state (running_state): from the valve itself when it reports DP 3 or the valve position (DP 104),
//    otherwise estimated from room temperature and setpoint.
//  - every DP the valve sends is read (the built-in converter only reads the first one of a message); unknown DPs
//    are logged once per device and DP ("saswell-x" in the log) to learn what the valves send.
import * as tuya from "zigbee-herdsman-converters/lib/tuya";
import * as exposes from "zigbee-herdsman-converters/lib/exposes";
import {logger} from "zigbee-herdsman-converters/lib/logger";
import saswell from "zigbee-herdsman-converters/devices/saswell";

const ea = exposes.access;
const NS = "saswell-x";
// Monday first: DP 123 = Monday … DP 129 = Sunday, day bit 0 = Monday … bit 6 = Sunday (as the valve runs them;
// the built-in zhc converter counts the same way). Sunday first put every program one day late (seen 30.11.2026).
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const DP = {heating: 3, localTemp: 102, setpoint: 103, valve: 104, scheduleSet: 109, scheduleFirstDay: 123};
const KNOWN = new Set([3, 8, 10, 27, 40, 101, 102, 103, 105, 106, 108, 109]); // 107 (program mode) and 111 (clock) are logged
const HYST = 0.3;

const base = saswell.definitions.find((d) => d.model === "SEA801-Zigbee/SEA802-Zigbee");
const realState = new Set(); // devices that report their heating state themselves (DP 3 or DP 104)
const logged = new Set();

const pad = (n) => String(n).padStart(2, "0");
const fmtTemp = (t) => (Math.round(t * 10) / 10).toFixed(1);

// "06:00/20 08:00/16.5 …" → [{min, temp}] (1 … 4 entries, ascending times, 5 … 30 °C in 0.5 steps)
export function parseSchedule(text) {
    const parts = String(text || "").trim().split(/\s+/).filter(Boolean);
    if (!parts.length || parts.length > 4) throw new Error("1 to 4 entries like 06:00/20.0 are needed");
    let last = -1;
    return parts.map((p) => {
        const m = /^(\d{1,2}):(\d{2})\/(\d{1,2}(?:[.,]\d)?)$/.exec(p);
        if (!m) throw new Error(`invalid entry ${p}, expected HH:MM/temperature`);
        const min = Number(m[1]) * 60 + Number(m[2]);
        const temp = Number(m[3].replace(",", "."));
        if (Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`invalid time in ${p}`);
        if (min <= last) throw new Error("times must be ascending");
        if (temp < 5 || temp > 30 || Math.round(temp * 2) !== temp * 2) throw new Error(`temperature 5 … 30 °C in 0.5 steps: ${p}`);
        last = min;
        return {min, temp};
    });
}
export function formatSchedule(list) {
    return list.map((x) => `${pad(Math.floor(x.min / 60))}:${pad(x.min % 60)}/${fmtTemp(x.temp)}`).join(" ");
}
// payload of DP 109: [day bit, 4, 4 × (minutes hi, lo, temp×10 hi, lo)], missing entries repeat the last one
export function schedulePayload(dayIndex, list) {
    const l = list.slice();
    while (l.length < 4) l.push(l[l.length - 1]);
    const out = [1 << dayIndex, 4];
    for (const x of l) {
        const t = Math.round(x.temp * 10);
        out.push((x.min >> 8) & 0xff, x.min & 0xff, (t >> 8) & 0xff, t & 0xff);
    }
    return Buffer.from(out);
}
// report of DP 123 … 129: [mode, 4 × 4 bytes]
export function scheduleFromReport(data) {
    const b = Array.from(data || []);
    const list = [];
    for (let i = 1; i + 3 < b.length && list.length < 4; i += 4) list.push({min: (b[i] << 8) + b[i + 1], temp: ((b[i + 2] << 8) + b[i + 3]) / 10});
    // trailing repeats of the last entry were padding
    while (list.length > 1 && list[list.length - 1].min === list[list.length - 2].min && list[list.length - 1].temp === list[list.length - 2].temp) list.pop();
    return list;
}
export function estimate(prev, local, setpoint, mode) {
    if (mode === "off" || local == null || setpoint == null) return "idle";
    if (local <= setpoint - HYST) return "heat";
    if (local >= setpoint) return "idle";
    return prev === "heat" ? "heat" : "idle";
}

const fzAll = {
    cluster: "manuSpecificTuya",
    type: ["commandDataResponse", "commandDataReport"],
    convert: (model, msg, publish, options, meta) => {
        const out = {};
        const st = meta.state || {};
        const id = meta.device.ieeeAddr;
        let local = st.local_temperature;
        let setpoint = st.current_heating_setpoint;
        let touched = false;
        for (const dpv of msg.data.dpValues || []) {
            const v = tuya.getDataValue(dpv);
            if (dpv.dp === DP.heating) {
                realState.add(id);
                out.heating = v ? "ON" : "OFF";
                out.running_state = v ? "heat" : "idle";
            } else if (dpv.dp === DP.valve) {
                realState.add(id);
                out.position = Number(v);
                out.running_state = Number(v) > 0 ? "heat" : "idle";
            } else if (dpv.dp === DP.localTemp) {
                local = Number.parseFloat((v / 10).toFixed(1));
                out.local_temperature = local;
                touched = true;
            } else if (dpv.dp === DP.setpoint) {
                setpoint = Number.parseFloat((v / 10).toFixed(1));
                out.current_heating_setpoint = setpoint;
                touched = true;
            } else if (dpv.dp >= DP.scheduleFirstDay && dpv.dp < DP.scheduleFirstDay + 7) {
                const list = scheduleFromReport(v);
                if (list.length) out[`schedule_${DAYS[dpv.dp - DP.scheduleFirstDay]}`] = formatSchedule(list);
            }
            const key = `${id}|${dpv.dp}`;
            if (!KNOWN.has(dpv.dp) && !logged.has(key)) {
                logged.add(key);
                const raw = Buffer.isBuffer(dpv.data) ? dpv.data.toString("hex") : JSON.stringify(dpv.data);
                logger.info(`${meta.options?.friendly_name || meta.device.ieeeAddr}: DP ${dpv.dp} type ${dpv.datatype} data ${raw}`, NS);
            }
        }
        if (touched && !realState.has(id) && out.running_state === undefined) {
            const mode = st.system_mode;
            const rs = estimate(st.running_state, local, setpoint, mode);
            if (rs !== st.running_state) {
                out.running_state = rs;
                out.heating = rs === "heat" ? "ON" : "OFF";
            }
        }
        return out;
    },
};

const tzSchedule = {
    key: DAYS.map((d) => `schedule_${d}`),
    convertSet: async (entity, key, value, meta) => {
        const day = DAYS.indexOf(key.replace("schedule_", ""));
        const list = parseSchedule(value);
        await tuya.sendDataPointRaw(entity, DP.scheduleSet, schedulePayload(day, list));
        return {state: {[key]: formatSchedule(list)}};
    },
    // "get" asks the valve for all its data points; it answers with its programs (DP 123 … 129)
    convertGet: async (entity, key, meta) => {
        await entity.command("manuSpecificTuya", "dataQuery", {});
    },
};

const definition = {
    ...base,
    fingerprint: tuya.fingerprint("TS0601", ["_TZE200_yw7cahqs"]),
    description: `${base.description} (with weekly program)`,
    fromZigbee: [...base.fromZigbee, fzAll],
    toZigbee: [...base.toZigbee, tzSchedule],
    exposes: [
        ...base.exposes,
        ...["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((d) =>
            exposes
                .text(`schedule_${d}`, ea.STATE_SET)
                .withDescription(`Program for ${d}: up to 4 entries HH:MM/temperature, e.g. 06:00/20.0 08:00/16.0 18:00/20.0 22:00/16.0`),
        ),
    ],
};
delete definition.whiteLabel;

export default definition;
