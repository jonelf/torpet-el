// Tuya temperature and humidity sensors (category wsdcg): room thermometers at the cottage.
//
// They come in the same Tuya device list as the plugs, but are kept apart from them: a thermometer has no power to
// watch. The cold alarm is the heat pump's (stepUnit in heatpump.mjs), fed with the sensor's temperature.
//
// Table items (see index.mjs for the rest):
//   META / 0 → sensors.<id>   name, scales, latest values and alarm periods; their alarms are in META's `alarms`
//   TWATCH#<id> / 0           alarm settings for a sensor, written by the Mac app
//   T#<id> / <unix s>         one reading, deleted by TTL

import { stepUnit } from './heatpump.mjs';

const TEMP_CODES = ['va_temperature', 'temp_current'];
const HUMIDITY_CODES = ['va_humidity', 'humidity_value'];

/** A thermometer, by its category or by the values it reports. */
export function isSensor(d) {
  return d.category === 'wsdcg' || (d.status ?? []).some((s) => TEMP_CODES.includes(s.code));
}

/**
 * The rooms get colder than the heat pump's room when the cottage is empty, so the limits are lower than its 10 °C.
 * A battery thermometer may sleep between reports, so offline needs longer before it counts.
 */
export function defaultSensorWatch() {
  return { enabled: true, lowC: 5, warnC: 8, minutes: 30, errorAlarm: false, offlineMinutes: 120 };
}

/** Temperature (°C, tenths by default), humidity (%) and battery, as `battery_state` (low/middle/high) or a percentage. */
export function toSensor(d, scales) {
  const st = {};
  for (const s of d.status ?? []) if (!(s.code in st)) st[s.code] = s.value;
  const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : null);
  const read = (codes, def) => {
    const code = codes.find((c) => c in st);
    const raw = code ? num(st[code]) : null;
    return raw == null ? null : raw / 10 ** (scales[code]?.scale ?? def);
  };
  const percent = num(st.battery_percentage ?? st.va_battery);
  const state = typeof st.battery_state === 'string' ? st.battery_state : null;
  return {
    id: d.id,
    name: d.name ?? d.id,
    product: d.product_name ?? null,
    online: d.online ?? false,
    temp: read(TEMP_CODES, 1),
    humidity: read(HUMIDITY_CODES, 0),
    battery: state ?? (percent == null ? null : percent <= 20 ? 'low' : percent <= 50 ? 'middle' : 'high'),
    batteryPercent: percent,
  };
}

const deg = (v, sv) => `${(v ?? 0).toLocaleString(sv ? 'sv-SE' : 'en-GB', { maximumFractionDigits: 1 })} °C`;

/**
 * Updates `meta.sensors` and the sensor alarms in `meta.alarms` from one Tuya device list, and returns the readings to
 * save. `ctx` carries what index.mjs owns.
 */
export async function pollSensors({ cfg, meta, list, now, ttl, getItem, scales, alarm }) {
  const { transition, L, fmtTime } = alarm;
  meta.sensors ??= {};
  const samples = [];
  const seen = new Set();
  for (const d of list) {
    seen.add(d.id);
    const dev = (meta.sensors[d.id] ??= { state: {} });
    dev.scales ??= await scales(d.id);
    const s = toSensor(d, dev.scales ?? {});
    Object.assign(dev, { name: s.name, product: s.product, latest: s });
    samples.push({ pk: `T#${s.id}`, sk: now, online: s.online, temp: s.temp, humidity: s.humidity, ttl });

    const watch = (await getItem(`TWATCH#${s.id}`))?.watch ?? defaultSensorWatch();
    // An offline sensor's values are its last report: still the best guess at how cold the room is.
    const a = stepUnit(dev.state, { room: s.temp, connected: s.online, inError: false }, watch, now);
    const key = (k) => `${s.id}|${k}`;
    if (!watch.enabled) {
      for (const k of ['cold', 'cool', 'offline']) delete meta.alarms[key(k)];
    } else {
      await transition(cfg, meta, key('cold'), a.cold, {
        title: L(`${s.name}: kallt på torpet`, `${s.name}: cold at the cottage`),
        body: L(`${deg(s.temp, true)} sedan ${fmtTime(dev.state.coldSince)} (gräns ${deg(watch.lowC, true)}). Vattenrören kan frysa.`,
          `${deg(s.temp, false)} since ${fmtTime(dev.state.coldSince)} (limit ${deg(watch.lowC, false)}). The water pipes may freeze.`),
      }, {
        title: L(`${s.name}: varmare igen`, `${s.name}: warming up again`),
        body: L(`Just nu ${deg(s.temp, true)}.`, `Currently ${deg(s.temp, false)}.`),
      });
      await transition(cfg, meta, key('cool'), a.cool, {
        title: L(`${s.name}: svalnar`, `${s.name}: getting cool`),
        body: L(`${deg(s.temp, true)}, under ${deg(watch.warnC, true)} sedan ${fmtTime(dev.state.warnSince)}.`,
          `${deg(s.temp, false)}, below ${deg(watch.warnC, false)} since ${fmtTime(dev.state.warnSince)}.`),
      }, null, { priority: 3, tags: ['thermometer'] });
      await transition(cfg, meta, key('offline'), a.offline, {
        title: L(`${s.name} är offline`, `${s.name} is offline`),
        body: L(`Termometern har inte hörts av sedan ${fmtTime(dev.state.offlineSince)}. Batteriet, Wi-Fi eller strömmen på torpet?`,
          `The thermometer hasn't been heard from since ${fmtTime(dev.state.offlineSince)}. The battery, Wi-Fi or power at the cottage?`),
      }, {
        title: L(`${s.name} är online igen`, `${s.name} is back online`),
        body: L(`Just nu ${deg(s.temp, true)}.`, `Currently ${deg(s.temp, false)}.`),
      });
    }
    // Low battery is worth knowing whether or not the alarms are on. Quiet, and no follow-up when the battery is changed.
    await transition(cfg, meta, key('battery'), s.battery === 'low', {
      title: L(`${s.name}: batteriet är snart slut`, `${s.name}: the battery is running low`),
      body: L('Byt batteri i termometern, annars slutar den rapportera.', "Change the thermometer's battery, or it will stop reporting."),
    }, null, { priority: 3, tags: ['battery'] });
  }
  for (const id of Object.keys(meta.sensors)) {
    if (seen.has(id)) continue;
    delete meta.sensors[id]; // a sensor that left the account
    for (const k of ['cold', 'cool', 'offline', 'battery']) delete meta.alarms[`${id}|${k}`];
  }
  return samples;
}

/** What `/status` says about each sensor. */
export async function sensorStatus(meta, getItem) {
  const out = [];
  for (const [id, d] of Object.entries(meta.sensors ?? {})) {
    const s = d.state ?? {};
    out.push({
      ...d.latest,
      watch: (await getItem(`TWATCH#${id}`))?.watch ?? defaultSensorWatch(),
      status: {
        coldSince: s.coldSince ?? null,
        offlineSince: s.offlineSince ?? null,
        lastReading: s.prev ?? null,
        coldAlarm: !!meta.alarms?.[`${id}|cold`],
        coolWarning: !!meta.alarms?.[`${id}|cool`],
        offlineAlarm: !!meta.alarms?.[`${id}|offline`],
        batteryLow: !!meta.alarms?.[`${id}|battery`],
      },
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'sv', { numeric: true }));
}
