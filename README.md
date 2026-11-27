# Thermostat Program Card

The weekly program of radiator thermostats in Home Assistant, as simple as in the vendor apps: per day up to 4 times, each with a temperature. The program is written **into the thermostat**, so it keeps heating by its program even when Home Assistant or Zigbee is down.

![Card](docs/card.png)

- Thermostats as buttons with a heating dot, days Mo–Su, the current step highlighted.
- Change a time, tap − / + for the temperature (0.5 °C steps), add or remove rows, **Save**.
- **Copy to …** other days and other thermostats.
- Hint with a button when a thermostat is not in mode *Auto* (the program only runs there).

It works with every thermostat that [Zigbee2MQTT](https://www.zigbee2mqtt.io/) exposes with the text entities `schedule_monday` … `schedule_sunday` (`06:00/20.0 08:00/16.0 18:00/20.0 22:00/16.0`), for example the Tuya/AVATTO **ME167**. For **Saswell SEA801/SEA802** and its white labels this repository contains an external converter that adds these entities (see below).

## Installation

**HACS:** ⋮ → *Custom repositories* → `https://github.com/Schimmelreiter/thermostat-program-card`, type *Dashboard*. Install, then reload the browser.

**Manually:** copy `thermostat-program-card.js` to `<config>/www/` and add the resource `/local/thermostat-program-card.js` (type *JavaScript module*).

```yaml
type: custom:thermostat-program-card
title: Heating program
```

Without `entities` the card finds every `climate` entity that has `text.<name>_schedule_monday`.

| Option | Meaning |
|---|---|
| `title` | heading |
| `entities` | thermostats: `climate.x`, or `{ entity, name, schedule_prefix }` (`schedule_prefix` default `text.<name>_schedule_`) |
| `step` | temperature step (default 0.5) |
| `min_temp`, `max_temp` | temperature range (default 5 … 30) |

Thermostats that expect a fixed number of entries per day (ME167: 6) get the missing ones filled with the last entry.

## Dialog card (more-info replacement)

`custom:thermostat-dialog-card` shows one thermostat: the thermostat card of Home Assistant, mode buttons (off / heat / auto) and a ✎ button that opens the weekly program below. Buttons at the top open the history and the device page. With [browser_mod](https://github.com/thomasloven/hass-browser_mod) it can replace the more-info dialog of the thermostat:

```yaml
type: custom:popup-card
target:
  entity_id: climate.bathroom
popup_card_all_views: true
title: Bathroom
dismissable: true
card:
  type: custom:thermostat-dialog-card
  entity: climate.bathroom
```

## Zigbee2MQTT add-ons (`z2m/`)

Both files go into the Zigbee2MQTT data folder; restart Zigbee2MQTT afterwards.

### `saswell-schedule.mjs` – external converter (`external_converters/`)

For Saswell SEA801/SEA802 (`TS0601` / `_TZE200_yw7cahqs`; add your manufacturer name to `fingerprint` if yours differs). It keeps the built-in definition and adds:

- `schedule_monday` … `schedule_sunday`: writing one sends that day to the valve (up to 4 entries). The valve answers with the stored day, Zigbee2MQTT keeps it.
- `running_state` (*heating*/*idle*): from the valve when it reports its valve state, otherwise estimated from room temperature and setpoint (heating from 0.3 K below the setpoint). Many of these valves never report their valve state.
- all data points of a message are read (the built-in converter only reads the first); unknown ones are logged once (`saswell-x`).

### `program-guard.mjs` – external extension (`external_extensions/`)

Keeps the last program written through Zigbee2MQTT for every thermostat with `schedule_*` entities (in `program-guard.json`) and sends it again

- after the thermostat announced itself (battery change, rejoin),
- when it reports another program,
- when it is in mode *Auto* and reports a setpoint that contradicts the program, although no setpoint or mode was set through Zigbee2MQTT since the last step (not within 3 minutes of a step, at most every 6 hours),
- and once a week.

For valves that keep a program but do not run it themselves (the Saswell valves tested so far), it sends the temperature of every program step (mode *Auto*). It never sets a temperature against a manual change; a temperature set by hand stays until the next step. Only when a program is changed and now wants another temperature (mode *Auto*), that temperature is sent to the thermostat at once.

It also shows the estimated heating state of the Saswell valves right after a restart of Zigbee2MQTT.

## Tests

```sh
cd test && npm i --no-save jsdom@24 && node card.test.js
cd z2m && npm i --no-save zigbee-herdsman-converters && node saswell-schedule.test.mjs && node program-guard.test.mjs
```

## License

GPL-3.0
