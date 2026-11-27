// program-guard.mjs – external extension for Zigbee2MQTT 2.x
//
// Keeps the weekly program of radiator thermostats (schedule_monday … schedule_sunday, "06:00/20.0 08:00/16.0 …")
// and sends it to the valve again when the valve may have lost it:
//  - after the valve announced itself (battery change, rejoin),
//  - when the valve reports a program that differs from the kept one,
//  - when the valve is in mode "auto" and reports a setpoint that contradicts the program although no setpoint or
//    mode was set through Zigbee2MQTT since the last program step,
//  - and once a week anyway.
// Valves that do not run their program themselves (Saswell) get the temperature of every program step from it.
// It never sets a temperature against a manual change; only when the program itself is changed and wants another
// temperature right now (mode auto), that temperature is sent at once.
// The kept program is the last one written through Zigbee2MQTT (e.g. by the Thermostat Program Card); for valves
// that report their program, the reported one is taken over until something is written.
//
// Installation: copy to <z2m-data>/external_extensions/, restart Zigbee2MQTT. Data: <z2m-data>/program-guard.json

import fs from "node:fs";
import path from "node:path";

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const KEYS = DAYS.map((d) => `schedule_${d}`);
const WEEK = 7 * 24 * 3600 * 1000;
const RESEND_GAP = 6 * 3600 * 1000; // at most once per 6 h because of a contradicting setpoint or program
const STEP_SLACK = 3; // minutes around a program step in which the valve may still show the old setpoint
const NAME = "[program-guard]";

// ascending valid start of a program text → [{min, temp}] (at most 4)
export function parseProgram(text) {
    const rows = [];
    for (const tok of String(text ?? "").trim().split(/\s+/).filter(Boolean)) {
        const m = /^(\d{1,2}):(\d{2})\/(\d+(?:\.\d+)?)$/.exec(tok);
        if (!m) break;
        const min = Number(m[1]) * 60 + Number(m[2]);
        if (rows.length && min <= rows[rows.length - 1].min) break;
        rows.push({min, temp: Number(m[3])});
        if (rows.length === 4) break;
    }
    return rows;
}
// valid program in the valve's own entry count (e.g. 6 for Tuya ME167): missing entries repeat the last one
export function normalize(text) {
    const n = String(text ?? "").trim().split(/\s+/).filter(Boolean).length;
    const out = parseProgram(text).map((r) => `${String(Math.floor(r.min / 60)).padStart(2, "0")}:${String(r.min % 60).padStart(2, "0")}/${r.temp.toFixed(1)}`);
    while (out.length && out.length < n) out.push(out[out.length - 1]);
    return out.join(" ");
}
const same = (a, b) => JSON.stringify(parseProgram(a)) === JSON.stringify(parseProgram(b));
const dayIndex = (date) => (date.getDay() + 6) % 7;

// setpoint the program wants at `date`, and the time of the step that set it (ms); null without a program
export function expected(days, date) {
    const di = dayIndex(date);
    const now = date.getHours() * 60 + date.getMinutes();
    const today = parseProgram(days[KEYS[di]]);
    const before = today.filter((r) => r.min <= now);
    if (before.length) {
        const r = before[before.length - 1];
        return {temp: r.temp, since: new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, r.min).getTime(), minutes: today.map((x) => x.min)};
    }
    for (let back = 1; back <= 7; back++) {
        const rows = parseProgram(days[KEYS[(di - back + 7) % 7]]);
        if (rows.length) {
            const r = rows[rows.length - 1];
            return {temp: r.temp, since: new Date(date.getFullYear(), date.getMonth(), date.getDate() - back, 0, r.min).getTime(), minutes: today.map((x) => x.min)};
        }
    }
    return null;
}
const nearStep = (minutes, date) => {
    const now = date.getHours() * 60 + date.getMinutes();
    return minutes.some((m) => Math.abs(m - now) <= STEP_SLACK || Math.abs(m + 1440 - now) <= STEP_SLACK);
};

export default class ProgramGuard {
    constructor(zigbee, mqtt, state, publishEntityState, eventBus, enableDisableExtension, restartCallback, addExtension, settings, logger) {
        this.zigbee = zigbee;
        this.mqtt = mqtt;
        this.state = state;
        this.publishEntityState = publishEntityState;
        this.eventBus = eventBus;
        this.settings = settings;
        this.logger = logger;
        this.timers = new Map();
        this.own = new Set(); // our own resends (not commands of the user)
        this.now = () => new Date();
    }

    get file() {
        const dir = process.env.ZIGBEE2MQTT_DATA || path.join(process.cwd(), "data");
        return path.join(dir, "program-guard.json");
    }
    load() {
        try { this.data = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { this.data = {}; }
    }
    save() {
        try { fs.writeFileSync(this.file, JSON.stringify(this.data, null, 1)); } catch (e) { this.logger.warning(`${NAME} cannot save: ${e.message}`); }
    }

    async start() {
        this.base = this.settings.get().mqtt.base_topic;
        this.load();
        this.eventBus.onMQTTMessage(this, (d) => this.onMQTT(d));
        this.eventBus.onStateChange(this, (d) => this.onState(d));
        this.eventBus.onDeviceAnnounce(this, (d) => this.later(d.device, "announced", 60000));
        this.weekly = setInterval(() => this.weeklyCheck(), 3600 * 1000);
        this.stepper = setInterval(() => this.steps(), 30 * 1000);
        this.boot = setTimeout(() => this.initialHeating(), 15000);
        this.logger.info(`${NAME} ready, ${Object.keys(this.data).length} valve(s) with a kept program`);
    }
    async stop() {
        this.eventBus.removeListeners(this);
        clearInterval(this.weekly);
        clearInterval(this.stepper);
        clearTimeout(this.boot);
        for (const t of this.timers.values()) clearTimeout(t);
    }

    entry(device) {
        const id = device.ieeeAddr;
        if (!this.data[id]) this.data[id] = {days: {}, manualAt: 0, sentAt: 0};
        this.data[id].name = device.name;
        return this.data[id];
    }
    hasProgram(device) {
        return !!device && device.definition && device.exposes && JSON.stringify(device.exposes()).includes('"schedule_monday"');
    }

    // commands through Zigbee2MQTT: program → keep it; setpoint/mode → manual change (no contradiction check)
    onMQTT({topic, message}) {
        // <base>/<name>/set with JSON, or <base>/<name>/set/<key> with the bare value (as Home Assistant sends it)
        if (!topic.startsWith(`${this.base}/`)) return;
        const m = /^(.+)\/set(?:\/([^/]+))?$/.exec(topic.slice(this.base.length + 1));
        if (!m || m[1].startsWith("bridge/")) return;
        const name = m[1];
        const ent = this.zigbee.resolveEntity(name);
        if (!ent || !ent.isDevice || !ent.isDevice() || !this.hasProgram(ent)) return;
        if (this.own.delete(`${topic}|${message}`)) return;
        let msg;
        if (m[2]) msg = {[m[2]]: String(message)};
        else {
            try { msg = JSON.parse(message); } catch { return; }
        }
        if (!msg || typeof msg !== "object") return;
        const e = this.entry(ent);
        let changed = false;
        const before = expected(e.days, this.now());
        let program = false;
        for (const k of KEYS) {
            if (typeof msg[k] === "string" && parseProgram(msg[k]).length) { e.days[k] = msg[k]; changed = true; program = true; }
        }
        // the program was changed and wants another temperature right now: send it at once (mode auto only)
        if (program) {
            const after = expected(e.days, this.now());
            const st = (this.state && this.state.get(ent)) || {};
            if (after && (!before || before.temp !== after.temp) && st.system_mode === "auto" && Number(st.current_heating_setpoint) !== after.temp) {
                this.sendSetpoint(ent, after.temp);
            }
        }
        if (["current_heating_setpoint", "system_mode", "preset", "away_mode"].some((k) => k in msg)) { e.manualAt = Date.now(); changed = true; }
        if (changed) this.save();
    }

    onState({entity, to, update}) {
        if (!entity || !entity.isDevice || !entity.isDevice() || !update || !this.hasProgram(entity)) return;
        const id = entity.ieeeAddr;
        const known = !!this.data[id];
        const e = this.entry(entity);
        // reported program: take it over while nothing is kept, else compare
        for (const k of KEYS) {
            if (!(k in update)) continue;
            if (!e.days[k]) {
                if (parseProgram(update[k]).length) { e.days[k] = update[k]; this.save(); }
            } else if (!same(update[k], e.days[k])) {
                this.later(entity, `reports another program for ${k.slice(9)}`, 30000);
            }
        }
        if (!known && Object.keys(e.days).length) this.save();
        // reported setpoint in mode auto that contradicts the program
        if ("current_heating_setpoint" in update && to && to.system_mode === "auto" && Object.keys(e.days).length) {
            const now = this.now();
            const want = expected(e.days, now);
            if (want && Math.abs(Number(update.current_heating_setpoint) - want.temp) >= 0.5 && e.manualAt < want.since && !nearStep(want.minutes, now)) {
                this.later(entity, `setpoint ${update.current_heating_setpoint} °C instead of ${want.temp} °C`, 30000);
            }
        }
    }

    // valves whose heating state is estimated by the Saswell converter: show it right away after a restart,
    // not only after their next temperature report
    initialHeating() {
        try {
            for (const dev of this.zigbee.devicesIterator((d) => d.type !== "Coordinator")) {
                if (dev.definition?.externalConverterName !== "saswell-schedule.mjs") continue;
                const st = this.state.get(dev) || {};
                if (st.running_state || st.local_temperature == null || st.current_heating_setpoint == null) continue;
                const heat = st.system_mode !== "off" && st.local_temperature <= st.current_heating_setpoint - 0.3;
                this.publishEntityState(dev, {running_state: heat ? "heat" : "idle", heating: heat ? "ON" : "OFF"});
            }
        } catch (e) { this.logger.warning(`${NAME} heating state: ${e.message}`); }
    }

    // Valves that keep a program but do not run it themselves (Saswell with the external converter): Zigbee2MQTT
    // sends the temperature of each program step (mode auto only). A temperature set by hand stays until the next step.
    driven(dev) {
        return dev?.definition?.externalConverterName === "saswell-schedule.mjs";
    }
    steps() {
        const now = this.now();
        try {
            for (const dev of this.zigbee.devicesIterator((d) => d.type !== "Coordinator")) {
                if (!this.driven(dev)) continue;
                const e = this.data[dev.ieeeAddr];
                if (!e || !Object.keys(e.days).length || e.drive === false) continue; // "drive": false in program-guard.json: leave it alone
                const want = expected(e.days, now);
                if (!want || (e.stepAt || 0) >= want.since) continue;
                const st = (this.state && this.state.get(dev)) || {};
                e.stepAt = want.since;
                this.save();
                if (st.system_mode !== "auto") continue;
                // first run after an update: only correct a valve nobody set by hand since the step
                if (Number(st.current_heating_setpoint) === want.temp || (e.manualAt || 0) >= want.since) continue;
                this.sendSetpoint(dev, want.temp);
            }
        } catch (err) { this.logger.warning(`${NAME} steps: ${err.message}`); }
    }

    weeklyCheck() {
        const t = Date.now();
        for (const [id, e] of Object.entries(this.data)) {
            if (t - (e.sentAt || 0) < WEEK) continue;
            const dev = this.zigbee.resolveEntity(id);
            if (dev) this.later(dev, "weekly", 1000 + Math.random() * 600000);
        }
    }

    later(device, why, delay) {
        const id = device.ieeeAddr;
        const e = this.data[id];
        if (!e || !Object.keys(e.days).length) return;
        if (why !== "weekly" && why !== "announced" && Date.now() - (e.sentAt || 0) < RESEND_GAP) return;
        if (this.timers.has(id)) return;
        this.timers.set(id, setTimeout(() => {
            this.timers.delete(id);
            this.send(device, why).catch((err) => this.logger.warning(`${NAME} ${device.name}: ${err.message}`));
        }, delay));
    }

    sendSetpoint(device, temp) {
        // steps of a driven valve: no 5 s wait needed, but keep one path
        const id = `${device.ieeeAddr}|sp`;
        clearTimeout(this.timers.get(id));
        this.timers.set(id, setTimeout(() => {
            this.timers.delete(id);
            const topic = `${this.base}/${device.name}/set`, message = JSON.stringify({current_heating_setpoint: temp});
            this.own.add(`${topic}|${message}`);
            this.logger.info(`${NAME} ${device.name}: program changed, setpoint now ${temp} °C`);
            this.eventBus.emitMQTTMessage({topic, message});
        }, 5000));
    }

    async send(device, why) {
        const e = this.data[device.ieeeAddr];
        if (!e) return;
        e.sentAt = Date.now();
        this.save();
        this.logger.info(`${NAME} ${device.name}: sending program again (${why})`);
        for (const k of KEYS) {
            if (!e.days[k]) continue;
            // through Zigbee2MQTT itself, so the device's own converter writes it
            const topic = `${this.base}/${device.name}/set`, message = JSON.stringify({[k]: normalize(e.days[k])});
            this.own.add(`${topic}|${message}`);
            this.eventBus.emitMQTTMessage({topic, message});
            await new Promise((r) => setTimeout(r, 2000));
        }
    }
}
