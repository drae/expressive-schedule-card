/*
 * expressive-schedule-card
 * Copyright (c) 2026 Paul Owen
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * A weekly heating schedule in the style of expressive-slider-card, kept in a Home Assistant
 * schedule helper: one row per day, a block per temperature, handles on the changeovers.
 *
 *   type: custom:expressive-schedule-card
 *   entity: schedule.heating   # a schedule helper made in the UI; each block carries its temperature as data
 *   attribute: temperature     # the data key on each block
 *   min: 10                    # lowest target; at or below `frost` it shows as a snowflake
 *   max: 25
 *   step: 0.5
 *   frost: 10                  # false = always show the number
 *   time_step: 30              # minutes
 *   max_changes: 6             # optional limit of changes per day (counting midnight)
 *   handles: selected          # selected | all: which days show drag handles
 *   settings:                  # optional; on/off entities in a block at the top. They act at once, without Save
 *     - entity: input_boolean.heating_ready_by   # no such entity, no row
 *       name: Ready by
 *       info: Starts early, so it's warm on time   # optional grey text under the name
 *   layout: week               # week | day: day shows one day at a time with large controls, for a small wall screen
 *   actions: true              # false = no status, Reset and Save row; the card around it shows its own
 *   hash: "#heating-schedule"  # optional; the Bubble pop-up it lives in, found by itself when left out
 *
 * In less than 480px of width the week becomes day buttons and the selected day a list of its changes,
 * where tapping a time or a temperature shows the buttons to change it.
 *
 * Edits stay in the card until Save; Reset goes back to what the helper holds. Saving uses
 * schedule.set_day from Spook, one call per set of days that end up the same. Every day is saved
 * as back-to-back blocks from 00:00 to 24:00, so the helper is on all the time and its
 * `temperature` attribute is the target for the current block. Gaps in a helper made elsewhere
 * load as frost blocks.
 *
 * With `entity: sensor.*` and `script: script.*` the schedule is the one held in a Hive receiver
 * on Zigbee2MQTT instead (see the README for the sensor, script and automation). A day there has
 * 1 to 6 slots, the last temperature carries over midnight, and 1° is off. Only days that need it
 * are written, one at a time, and each must come back from the receiver before it counts as saved.
 *
 * Inside a Bubble pop-up, closing with unsaved changes (the close button, the backdrop or Escape)
 * asks to save or discard first. A close the card can't stop (the back button) reopens the pop-up
 * and asks; unsaved edits also survive the card being rebuilt.
 *
 * For a card that holds this one: `status` is { text, dirty, saving, canSave }, a `schedule-status` event
 * says it changed, `save()` and `reset()` do what the buttons do, and the class's `hasDraft(entity)` tells
 * whether unsaved edits are waiting.
 */

const VERSION = "0.5.1";
const DAY_KEYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const DAY = 1440;
// Cool to warm: frost blue, teal, green (18°), amber (19.5°), red above 21°.
const STOPS = [[10, [84, 116, 158]], [17, [62, 128, 150]], [18, [104, 150, 96]], [19, [196, 150, 40]], [19.5, [201, 126, 11]],
  [21, [226, 84, 22]], [25, [255, 69, 0]]];
const NARROW = 480; // px; below this there is no room for bars and steppers
const DRAFTS = new Map(); // entity -> { saved, days }: unsaved edits outlive a rebuilt card

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const pad = (n) => String(n).padStart(2, "0");
const hhmm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const pct = (m) => `${(m / DAY) * 100}%`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clone = (days) => days.map((d) => d.map((c) => [...c]));

// "07:30:00" -> 450; HA reads a 24:00 end back as 23:59:59.999999, which rounds to 1440.
const parseTime = (s) => {
  const [h = 0, m = 0, sec = 0] = String(s).split(":").map(Number);
  return clamp(Math.round(h * 60 + m + sec / 60), 0, DAY);
};

// A day's blocks as changes [[minute, temperature], ...] from 00:00; gaps become frost, repeats merge.
const toChanges = (blocks, attr, floor) => {
  const out = [];
  const put = (m, t) => {
    if (out.length && out.at(-1)[0] === m) out.pop();
    if (out.length && out.at(-1)[1] === t) return;
    out.push([m, t]);
  };
  let at = 0;
  for (const b of [...(blocks ?? [])].sort((x, y) => parseTime(x.from) - parseTime(y.from))) {
    const from = parseTime(b.from), to = parseTime(b.to);
    if (to <= at) continue;
    if (from > at) put(at, floor);
    const t = Number(b.data?.[attr]);
    put(Math.max(from, at), Number.isFinite(t) ? t : floor);
    at = to;
  }
  if (at < DAY) put(at, floor);
  if (!out.length || out[0][0] !== 0) out.unshift([0, floor]);
  return out;
};

const toBlocks = (changes, attr) => changes.map(([m, t], i) => ({
  from: `${hhmm(m)}:00`,
  to: i + 1 < changes.length ? `${hhmm(changes[i + 1][0])}:00` : "24:00:00",
  data: { [attr]: t },
}));

// One set_day call per set of days that save the same blocks.
const saveCalls = (days, saved, attr) => {
  const groups = new Map();
  days.forEach((d, i) => {
    if (same(d, saved[i])) return;
    const blocks = toBlocks(d, attr);
    const key = JSON.stringify(blocks);
    if (!groups.has(key)) groups.set(key, { day: [], blocks });
    groups.get(key).day.push(DAY_KEYS[i]);
  });
  return [...groups.values()];
};

// ---- Hive receiver ----

const OFF = 1; // the receiver's "off" temperature
const SLOTS = 6; // slots a day
// ms: a full read; between reads; a written day, before and after asking for it
const WAITS = { read: 15000, gap: 30000, confirm: [5000, 10000] };
const LAST_READ = new Map(); // script -> time of the last read

// The sensor's `week` attribute as sorted slots per day, one per time; null for a day not received yet.
const readSlots = (week) => DAY_KEYS.map((k) => {
  const at = new Map();
  for (const { time, heating_setpoint: t } of Array.isArray(week?.[k]) ? week[k] : []) {
    if (Number.isInteger(time) && time >= 0 && time < DAY && Number.isFinite(t)) at.set(time, t < 5 ? OFF : t);
  }
  return at.size ? [...at].sort((a, b) => a[0] - b[0]) : null;
});

const merge = (changes) => changes.filter(([, t], i) => !i || t !== changes[i - 1][1]);
const prev = (d) => (d + 6) % 7;

// Slots to card days: each starts at 00:00 on what the day before ended with.
const fromSlots = (raw) => raw.map((slots, d) =>
  merge(slots[0][0] === 0 ? slots : [[0, raw[prev(d)].at(-1)[1]], ...slots]).map((c) => [...c]));

// The slots a day can't do without: 00:00 only counts when it isn't carried over.
const needed = (days, d) => {
  const day = merge(days[d]);
  return day[0][1] === days[prev(d)].at(-1)[1] ? day.slice(1) : day;
};

// Fill a day to six slots at different times without changing any temperature. Filler goes right after the
// day's last change, because a temporary change made on the thermostat ends at the next slot.
const toSlots = (days, d) => {
  const carry = days[prev(d)].at(-1)[1];
  let slots = needed(days, d).map((c) => [...c]);
  if (!slots.length) slots = [[360, carry]];
  if (slots.length < SLOTS && DAY - slots[0][0] < SLOTS) slots.unshift([0, carry]);
  const real = [...slots];
  const fill = (from, to, step, t) => {
    for (let m = from + step; m < to && slots.length < SLOTS; m += step) if (!slots.some((c) => c[0] === m)) slots.push([m, t]);
  };
  const [last, lastT] = real.at(-1);
  const step = [15, 5, 1].find((st) => Math.ceil((DAY - last) / st) - 1 >= SLOTS - real.length) ?? 1;
  fill(last, DAY, step, lastT);
  for (let i = real.length - 2; i >= 0; i--) fill(real[i][0], real[i + 1][0], 1, real[i][1]);
  return slots.sort((a, b) => a[0] - b[0]);
};

// The days to write so the receiver ends up with `days`. A day can need writing only because the day before
// now ends on another temperature.
const slotWrites = (days, raw) => {
  const next = [...raw], out = new Map();
  for (let more = true; more;) {
    const now = fromSlots(next);
    more = false;
    for (let d = 0; d < 7; d++) {
      if (out.has(d) || same(now[d], merge(days[d]))) continue;
      next[d] = toSlots(days, d);
      out.set(d, next[d]);
      more = true;
      break;
    }
  }
  return [...out].map(([d, slots]) => ({ d, slots }));
};

const ICON = {
  minus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12M12 6v12" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
};

// Secondary text (heading counts, field labels, prompts): 70% of the text colour; the theme grey stays on the axis and notes.
const ON = "var(--expressive-on, rgb(90, 125, 77))";
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const SECONDARY = "color-mix(in srgb, var(--primary-text-color) 70%, transparent)";
const CSS_TEXT = `
  :host { display: block; }
  ha-card { display: flex; flex-direction: column; gap: 32px; position: relative; background: none; border: none; box-shadow: none;
            padding: 16px 0 0; overflow: visible; font-variant-numeric: tabular-nums; }
  [hidden] { display: none !important; }
  /* Blocks as on the rest of the dashboard: gray100, square top, heading straddling the top edge. */
  .blk { background: var(--gray100, #353637); border-radius: 0 0 32px 32px; padding: 0 16px 16px; display: flex; flex-direction: column;
         gap: 16px; min-width: 0; }
  .blk h3 { margin: -16px 0 0; height: 32px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
            font-size: 16px; font-weight: 600; color: var(--primary-text-color); }
  .blk h3 span { font-size: 12px; font-weight: 400; color: ${SECONDARY}; }
  .sw { display: flex; align-items: center; justify-content: space-between; gap: 16px; width: 100%; min-height: 40px; padding: 0; border: 0;
        background: none; color: var(--primary-text-color); font: inherit; font-size: 14px; text-align: left; cursor: pointer; }
  .sw small { display: block; font-size: 12px; color: ${SECONDARY}; }
  .sw i { flex: none; position: relative; width: 44px; height: 24px; border-radius: 12px; background: var(--popupBG, var(--secondary-background-color, #28282a)); }
  .sw i::after { content: ""; position: absolute; top: 4px; left: 4px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: left 150ms; }
  .sw[aria-checked="true"] i { background: ${ON}; }
  .sw[aria-checked="true"] i::after { left: 24px; }
  .sw[disabled] { opacity: .4; cursor: default; }
  .sw:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; border-radius: 8px; }
  .week { display: flex; flex-direction: column; gap: 8px; }
  .day { display: flex; gap: 8px; align-items: center; cursor: pointer; outline: none; border-radius: 8px; }
  .day:focus-visible .dl { text-decoration: underline; }
  .dl { width: 40px; flex: none; font-size: 14px; font-weight: 600; color: color-mix(in srgb, var(--primary-text-color) 70%, transparent); }
  .day.sel .dl { color: var(--primary-text-color); }
  .wrap { position: relative; flex: 1; min-width: 0; display: flex; }
  /* Scaled expressive-slider handle: 3px wide, 3px proud, a 3px gap either side; plain splits use the same gap. */
  .bar { --hw: 3px; --gap: 3px; --r: 12px; --ir: 4px; position: relative; height: 40px; flex: 1; }
  .seg { position: absolute; top: 0; bottom: 0; display: flex; align-items: center; justify-content: center; overflow: hidden;
         white-space: nowrap; border-radius: var(--ir); font-size: 12px; font-weight: 600; color: rgba(255, 255, 255, .92); }
  .seg.first { border-top-left-radius: var(--r); border-bottom-left-radius: var(--r); }
  .seg.last { border-top-right-radius: var(--r); border-bottom-right-radius: var(--r); }
  .seg.sel { box-shadow: inset 0 0 0 2px #fff; }
  .now { position: absolute; z-index: 1; top: 6px; bottom: 6px; width: 2px; margin-left: -1px; border-radius: 1px; pointer-events: none;
         background: var(--primary-text-color); opacity: .45; }
  .handles { position: absolute; inset: 0; pointer-events: none; }
  .hd { position: absolute; top: -3px; bottom: -3px; width: 24px; margin-left: -12px; display: flex; justify-content: center;
        pointer-events: auto; cursor: ew-resize; touch-action: none; outline: none; }
  .hd::before { content: ""; width: var(--hw, 3px); border-radius: 1.5px; background: var(--hc); }
  .hd:focus-visible::before { outline: 2px solid var(--primary-color); outline-offset: 3px; }
  .tip { position: absolute; z-index: 3; bottom: calc(100% + 10px); left: 50%; min-width: 40px; height: 40px; padding: 0 8px; box-sizing: border-box;
         border-radius: 20px; display: grid; place-items: center; pointer-events: none; background: var(--hc); color: #fff;
         font-size: 14px; font-weight: 600; transform: translateX(-50%); transform-origin: 50% 100%; animation: tip-in 150ms cubic-bezier(.2, 0, 0, 1); }
  .tip.held { animation: none; }
  @keyframes tip-in { from { transform: translateX(-50%) scale(0); } }
  .axis { position: relative; height: 16px; line-height: 16px; margin-left: 48px; font-size: 12px; color: var(--secondary-text-color); }
  .axis span { position: absolute; transform: translateX(-50%); }
  .axis span:first-child { transform: none; }
  .axis span:last-child { transform: translateX(-100%); }
  ha-card { container-type: inline-size; }
  @container (max-width: 480px) { .axis .minor { display: none; } }
  .edit { display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-end; justify-content: space-between; padding-bottom: 16px;
          margin-bottom: -8px; border-bottom: 2px solid color-mix(in srgb, var(--primary-text-color) 10%, transparent); }
  .lbl { display: block; margin-bottom: 8px; font-size: 12px; color: ${SECONDARY}; }
  .stepper { display: flex; align-items: center; gap: 8px; height: 44px; box-sizing: border-box; padding: 4px; border-radius: 24px;
             background: var(--popupBG, var(--secondary-background-color, #28282a)); }
  .stepper output { min-width: 64px; text-align: center; font-size: 14px; font-weight: 600; color: var(--primary-text-color); }
  .stepper.fixed { padding: 4px 16px; }
  .disc { width: 36px; height: 36px; flex: none; border: 0; border-radius: 50%; display: grid; place-items: center; cursor: pointer;
          background: var(--gray200, #404142); color: var(--primary-text-color); }
  .disc svg { width: 18px; height: 18px; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .edit > .row { height: 44px; }
  .chip { font: inherit; font-size: 14px; font-weight: 600; color: var(--primary-text-color); background: transparent; border: 0; cursor: pointer;
          border-radius: 16px; padding: 8px 16px; box-shadow: inset 0 0 0 1px var(--gray300, #555658); }
  .chip[disabled] { opacity: .4; cursor: default; }
  .chip.save { background: var(--primary-color); box-shadow: none; color: #fff; }
  .chip:focus-visible, .disc:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
  .muted { font-size: 12px; color: var(--secondary-text-color); }
  .foot { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; padding: 0 16px; margin-top: -16px; }
  .legend { display: flex; gap: 8px; flex-wrap: wrap; }
  .legend span { display: inline-flex; gap: 4px; align-items: center; }
  .legend i { width: 16px; height: 10px; border-radius: 3px; }
  .acts { display: flex; align-items: center; gap: 8px; padding: 0 16px; margin-top: -16px; }
  .acts .msg { flex: 1; min-width: 0; }
  .acts .msg b { color: var(--primary-text-color); font-weight: 600; }
  .ask { position: absolute; inset: 0; z-index: 20; border-radius: 32px; display: grid; place-items: center; padding: 16px;
         background: rgba(20, 20, 22, .6); }
  .ask .box { max-width: 360px; display: flex; flex-direction: column; gap: 16px; padding: 24px; border-radius: 24px;
              background: var(--popupBG, #28282a); box-shadow: 0 8px 24px rgba(0, 0, 0, .5); }
  .ask b { font-size: 16px; font-weight: 600; }
  .ask p { margin: 0; font-size: 14px; color: ${SECONDARY}; }
  .ask .row { justify-content: flex-end; }
  .note { padding: 16px; font-size: 14px; color: var(--secondary-text-color); }

  .days { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 8px; }
  .days .day { height: 44px; border-radius: 12px; background: var(--gray000, #3a3b3d); flex-direction: column; justify-content: center; gap: 6px;
               font-size: 13px; font-weight: 600; color: ${SECONDARY}; }
  .days .day.sel { background: ${ON}; color: #fff; }
  .days .day:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
  .mini { width: calc(100% - 8px); height: 4px; border-radius: 2px; overflow: hidden; display: flex; }
  /* Narrow: the day's changes, spaced as the week rows are */
  .list { width: 100%; display: flex; flex-direction: column; gap: 8px; }
  .chg { display: grid; grid-template-columns: 8px minmax(0, 1fr) minmax(0, 1fr); gap: 8px; }
  .chg > i { border-radius: var(--ir, 4px); }
  /* Room for both buttons is always kept, so the value stays where it is when they appear. */
  .cell { display: grid; grid-template-columns: 40px minmax(0, 1fr) 40px; align-items: center; height: 40px; border-radius: 20px; }
  .cell.on { background: var(--popupBG, var(--secondary-background-color, #28282a)); }
  .cell .v { grid-area: 1 / 1 / 2 / 4; height: 40px; padding: 0; border: 0; border-radius: 20px; background: none; color: var(--primary-text-color);
             font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; }
  .cell .v[disabled] { opacity: .7; cursor: default; }
  .cell .v:focus-visible { outline: 2px solid var(--primary-color); outline-offset: -2px; }
  .cell .disc { grid-area: 1 / 1; z-index: 1; margin: 2px; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; touch-action: manipulation; }
  .cell .v ~ .disc { grid-area: 1 / 3; }

  /* One day at a time, read and touched from further away */
  ha-card.one { gap: 0; padding: 0; }
  .one .days .day { height: 56px; border-radius: 16px; background: var(--gray100, #353637); font-size: 16px; }
  .one .days .day.sel { background: ${ON}; }
  .one .mini { width: calc(100% - 16px); height: 6px; border-radius: 3px; }
  .one .big { margin-top: 12px; }
  .one .bar { --hw: 4px; --gap: 4px; --r: 12px; height: 64px; }
  .one .seg { font-size: 16px; }
  .one .hd { width: 48px; margin-left: -24px; }
  .one .tip { font-size: 16px; }
  .one .axis { margin: 4px 0 0; height: 18px; line-height: 18px; font-size: 14px; }
  .one .ed { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto auto; gap: 8px; margin-top: 8px; }
  .one .stepper { height: 64px; gap: 0; border-radius: 32px; background: var(--gray100, #353637); justify-content: space-between; }
  .one .stepper output { flex: 1; font-size: 20px; }
  .one .disc { width: 56px; height: 56px; background: var(--gray000, #3a3b3d); }
  .one .disc svg { width: 24px; height: 24px; }
  .one .disc[disabled] { opacity: .4; cursor: default; }
  .one .chip { height: 48px; padding: 0 16px; border-radius: 24px; font-size: 16px; white-space: nowrap; box-shadow: none; background: var(--gray000, #3a3b3d); }
  .one .chip.save { background: var(--primary-color); }
  .one .ed .chip { height: 64px; padding: 0 20px; border-radius: 32px; }
  .one .bot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin-top: 12px; }
  .one .copy { display: flex; align-items: center; gap: 8px; font-size: 16px; color: ${SECONDARY}; }
  .one .sw { width: auto; min-height: 48px; gap: 12px; font-size: 16px; font-weight: 600; white-space: nowrap; }
  .one .sw i { width: 56px; height: 32px; border-radius: 16px; background: var(--gray000, #3a3b3d); }
  .one .sw i::after { width: 24px; height: 24px; }
  .one .sw[aria-checked="true"] i { background: ${ON}; }
  .one .sw[aria-checked="true"] i::after { left: 28px; }
  .one .acts { margin-top: 12px; padding: 0; }
  .one .note, .one .acts .msg { font-size: 16px; }
  @media (prefers-reduced-motion: reduce) { .tip { animation: none; } .sw i::after { transition: none; } }
`;

class ExpressiveScheduleCard extends HTMLElement {
  static getStubConfig(hass) {
    return { entity: Object.keys(hass.states).find((e) => e.startsWith("schedule.")) ?? "" };
  }

  setConfig(config) {
    if (!config.entity) throw new Error("entity is required");
    this._rx = config.entity.startsWith("sensor.");
    if (!this._rx && !config.entity.startsWith("schedule.")) throw new Error("entity must be a schedule helper or a receiver schedule sensor");
    if (this._rx && !config.script?.startsWith("script.")) throw new Error("script is required with a receiver schedule sensor");
    if (!["week", "day"].includes(config.layout ?? "week")) throw new Error("layout must be week or day");
    this._config = { attribute: "temperature", min: 10, max: 25, step: 0.5, frost: 10, time_step: 30, handles: "selected", layout: "week", actions: true, ...config };
    if (!this.shadowRoot) {
      this.attachShadow({ mode: "open" }).innerHTML = `<style>${CSS_TEXT}</style><ha-card></ha-card>`;
      this._card = this.shadowRoot.querySelector("ha-card");
    }
    this._card.classList.toggle("one", this._config.layout === "day");
    this._days = this._saved = this._raw = this._seen = this._edit = null;
    this._fit();
    this._sel = { day: this._today(), i: 0 };
    this._render();
    if (this._hass) this._load();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    this._updateSettings();
    if (first) this._load();
    else if (this._rx && hass.states[this._config.entity] !== this._seen) this._sync();
  }

  getCardSize() {
    return 10;
  }

  getGridOptions() {
    return { columns: 12, rows: "auto", min_columns: 6 };
  }

  connectedCallback() {
    this._guards(true);
    if (window.ResizeObserver) {
      this._wo = new ResizeObserver(() => { if (this._fit()) this._render(); });
      this._wo.observe(this);
    }
    // Back on screen on another day: start from today again.
    if (this._days && this._nowDay !== this._today() && !this._dirty()) this._sel = { day: this._today(), i: this._slotAt(this._today(), this._nowMin()) };
    if (this._fit()) this._render();
    this._clock = setInterval(() => this._tick(), 60000);
    if (this._hass && (this._rx || !this._dirty())) this._load();
  }

  disconnectedCallback() {
    this._guards(false);
    clearInterval(this._clock);
    this._clock = null;
    clearTimeout(this._readTimer);
    this._readTimer = null;
    this._ro?.disconnect();
    this._wo?.disconnect();
    this._endDrag?.();
    this._endHold?.();
  }

  // Whether the card is too narrow for the week rows; true when that changed. Hidden (no width) or mid-drag it stays as it was.
  _fit() {
    const width = this.getBoundingClientRect().width;
    if (!width || this._drag) return false;
    const narrow = this._config?.layout === "week" && width < NARROW;
    if (narrow === !!this._narrow) return false;
    this._narrow = narrow;
    this._edit = null;
    return true;
  }

  // ---- settings ----

  // The settings whose entity exists.
  _settings() {
    return (this._config.settings ?? []).filter((s) => s?.entity && this._hass?.states[s.entity]);
  }

  _settingsBlock() {
    const rows = this._settings();
    this._shown = rows.map((s) => s.entity).join();
    if (!rows.length) return "";
    const day = this._config.layout === "day";
    const html = rows.map((s) =>
      `<button class="sw" role="switch" data-setting="${esc(s.entity)}"><span>${esc(s.name ?? this._hass.states[s.entity].attributes.friendly_name ?? s.entity)}${
        s.info && !day ? `<small>${esc(s.info)}</small>` : ""}</span><i></i></button>`).join("");
    return day ? html : `<div class="blk set"><h3>Settings</h3>${html}</div>`;
  }

  // Switches change in place, so a tap doesn't redraw the week or lose the focus.
  _updateSettings() {
    if (!this._card || !this._config.settings) return;
    if (this._settings().map((s) => s.entity).join() !== this._shown) return this._drag ? undefined : this._render();
    this._card.querySelectorAll(".sw").forEach((b) => {
      const state = this._hass.states[b.dataset.setting].state;
      b.setAttribute("aria-checked", state === "on");
      b.disabled = state !== "on" && state !== "off";
    });
  }

  _wireSettings() {
    this._card.querySelectorAll(".sw").forEach((b) => b.addEventListener("click", () =>
      this._hass.callService("homeassistant", "toggle", { entity_id: b.dataset.setting })));
    this._updateSettings();
  }

  // ---- data ----

  get _floor() {
    return this._config.min;
  }

  async _load() {
    const id = this._config.entity;
    if (this._rx) {
      this._sync();
      // In a closed pop-up there's no need to ask, unless days are missing.
      if (this.isConnected && (!this._raw || !this._popupHash() || this._open())) this._read();
      return;
    }
    if (!this._hass.states[id]) return this._fail(`${id} not found`);
    try {
      const res = await this._hass.callWS({ type: "call_service", domain: "schedule", service: "get_schedule",
        target: { entity_id: id }, return_response: true });
      const week = res?.response?.[id] ?? {};
      const saved = DAY_KEYS.map((k) => toChanges(week[k], this._config.attribute, this._floor));
      const draft = DRAFTS.get(id);
      this._saved = saved;
      this._days = draft && same(draft.saved, saved) ? clone(draft.days) : clone(saved);
      this._error = null;
      this._sel.i = this._slotAt(this._sel.day, this._sel.day === this._today() ? this._nowMin() : 0);
    } catch (e) {
      return this._fail(`Couldn't read ${id}: ${e?.message ?? e}`);
    }
    this._render();
  }

  // Take in what the receiver last reported. Days with unsaved edits keep them.
  _sync() {
    if (this._drag) return;
    const id = this._config.entity;
    const st = this._seen = this._hass.states[id];
    if (!st) return this._fail(`${id} not found`);
    const raw = readSlots(st.attributes.week);
    this._missing = DAY_KEYS.map((_, d) => d).filter((d) => !raw[d]);
    if (!this._missing.length && !same(raw, this._raw)) {
      const saved = fromSlots(raw);
      const base = this._days ? { saved: this._saved, days: this._days } : DRAFTS.get(id);
      this._raw = raw;
      this._saved = saved;
      // While saving, the days being written stay as they are until every one is confirmed.
      if (!this._saving) {
        this._days = clone(saved.map((day, d) => (!base || same(base.days[d], base.saved[d]) ? day : base.days[d])));
        if (!this._dirty()) this._saveError = null;
        if (!base) this._sel.i = this._slotAt(this._sel.day, this._sel.day === this._today() ? this._nowMin() : 0);
        this._keep();
      }
    }
    this._error = this._raw ? null : this._waiting();
    for (const check of [...(this._checks ?? [])]) check();
    this._render();
  }

  _waiting() {
    if (!this._late) return `Reading the schedule from the receiver… ${7 - this._missing.length} of 7 days`;
    return `The receiver hasn't sent ${this._missing.length === 7 ? "its schedule" : this._missing.map((d) => this._dayName(d)).join(", ")}.
      <button class="chip" data-act="retry">Try again</button>`;
  }

  _script(data = {}) {
    return this._hass.callService("script", this._config.script.split(".")[1], data);
  }

  async _read(force) {
    const id = this._config.script;
    if (!this._raw && !this._readTimer) {
      this._late = false;
      this._readTimer = setTimeout(() => {
        this._readTimer = null;
        this._late = true;
        if (!this._raw) this._sync();
      }, this._waits.read);
    }
    if (!force && Date.now() - (LAST_READ.get(id) ?? -Infinity) < this._waits.gap) return;
    LAST_READ.set(id, Date.now());
    try {
      await this._script();
    } catch (e) {
      LAST_READ.delete(id);
      if (!this._raw) this._fail(`Couldn't ask the receiver: ${e?.message ?? e}`);
    }
  }

  get _waits() {
    return ExpressiveScheduleCard.waits;
  }

  // Resolves true once the receiver reports these slots for the day (repeats aside), false after `ms`.
  _confirmed(d, slots, ms) {
    return new Promise((done) => {
      this._checks ??= new Set();
      const end = (ok) => {
        clearTimeout(timer);
        this._checks.delete(check);
        done(ok);
      };
      const check = () => { if (same(merge(this._raw[d]), merge(slots))) end(true); };
      const timer = setTimeout(() => end(false), ms);
      this._checks.add(check);
      check();
    });
  }

  async _saveSlots() {
    const days = this._days.map(merge);
    const writes = slotWrites(days, this._raw);
    this._days = days;
    this._saveError = null;
    this._edit = null;
    this._sel.i = Math.min(this._sel.i, days[this._sel.day].length - 1);
    try {
      for (const [n, { d, slots }] of writes.entries()) {
        this._saving = writes.length > 1 ? `Saving… ${n + 1} of ${writes.length}` : "Saving…";
        this._render();
        try {
          await this._script({ day: DAY_KEYS[d], transitions: slots.map(([m, t]) => ({ transitionTime: hhmm(m), heatSetpoint: t })) });
        } catch (e) {
          throw new Error(`Couldn't save: ${e?.message ?? e}`);
        }
        let ok = await this._confirmed(d, slots, this._waits.confirm[0]);
        if (!ok) {
          await this._read(true);
          ok = await this._confirmed(d, slots, this._waits.confirm[1]);
        }
        // Not sent again: a write can still land minutes later, and then shows up by itself.
        if (!ok) throw new Error(`${this._dayName(d)} was sent, but the receiver hasn't confirmed it`);
      }
      this._savedAt = hhmm(this._nowMin());
    } catch (e) {
      this._saveError = e?.message ?? String(e);
    }
    this._saving = false;
    this._keep();
    this._render();
    return !this._dirty();
  }

  _fail(msg) {
    this._error = msg;
    this._render();
  }

  _dirty() {
    return !!this._days && !same(this._days, this._saved);
  }

  _keep() {
    if (this._dirty()) DRAFTS.set(this._config.entity, { saved: clone(this._saved), days: clone(this._days) });
    else DRAFTS.delete(this._config.entity);
  }

  _changed() {
    this._keep();
    this._render();
  }

  async _save() {
    if (this._saving) return false;
    if (this._rx) return this._saveSlots();
    // Neighbouring blocks at the same temperature (a split left alone) save as one, as the helper reads them back.
    const attr = this._config.attribute;
    const days = this._days.map((d) => toChanges(toBlocks(d, attr), attr, this._floor));
    const calls = saveCalls(days, this._saved, attr);
    this._saving = true;
    this._edit = null;
    this._render();
    try {
      for (const c of calls) {
        await this._hass.callService("schedule", "set_day", { day: c.day, blocks: c.blocks }, { entity_id: this._config.entity });
      }
      this._saved = clone(days);
      this._days = clone(days);
      DRAFTS.delete(this._config.entity);
      this._saveError = null;
      this._savedAt = hhmm(this._nowMin());
    } catch (e) {
      this._saveError = e?.message ?? String(e);
    }
    this._saving = false;
    this._render();
    return !this._saveError;
  }

  _reset() {
    this._edit = null;
    this._saveError = null;
    this._days = clone(this._saved);
    this._sel.i = Math.min(this._sel.i, this._days[this._sel.day].length - 1);
    this._changed();
  }

  // ---- for a card that holds this one ----

  static hasDraft(entity) {
    return DRAFTS.has(entity);
  }

  get status() {
    const dirty = this._dirty(), blocked = this._days ? this._canSave() : null, over = this._over();
    const text = this._saving ? (this._rx ? this._saving : "Saving…") : dirty && over ? over
      : this._saveError ? (this._rx ? this._saveError : `Couldn't save: ${this._saveError}`) : dirty ? "Unsaved changes"
      : blocked ?? (this._savedAt ? `Saved at ${this._savedAt}` : "");
    return { text, dirty, saving: !!this._saving, canSave: dirty && !blocked && !this._saving };
  }

  save() {
    return this.status.canSave ? this._save() : Promise.resolve(false);
  }

  reset() {
    if (this._dirty() && !this._saving) this._reset();
  }

  _announce() {
    const now = JSON.stringify(this.status);
    if (now === this._told) return;
    this._told = now;
    this.dispatchEvent(new CustomEvent("schedule-status"));
  }

  _canSave() {
    if (this._rx) {
      const id = this._config.script;
      return this._hass?.services?.script?.[id.split(".")[1]] ? this._over() : `Saving needs ${id}.`;
    }
    const s = this._hass?.states[this._config.entity];
    if (!this._hass?.services?.schedule?.set_day) return "Saving needs Spook's schedule.set_day.";
    if (s?.attributes?.editable === false) return "This schedule is set up in YAML, so it can't be changed here.";
    return null;
  }

  // Names the first day with more changes than the receiver holds.
  _over() {
    const days = this._rx && this._days?.map(merge);
    const d = days ? days.findIndex((_, n) => needed(days, n).length > SLOTS) : -1;
    return d < 0 ? null : `${this._dayName(d)} has ${needed(days, d).length} changes; the receiver holds ${SLOTS} a day.`;
  }

  // Changes a day uses up; on a receiver, 00:00 is free while it carries on from the day before.
  _used(d) {
    const day = this._days[d];
    return day.length - (this._rx && day[0][1] === this._days[prev(d)].at(-1)[1] ? 1 : 0);
  }

  get _max() {
    return this._rx ? Math.min(this._config.max_changes ?? SLOTS, SLOTS) : this._config.max_changes;
  }

  // ---- edits ----

  _segs(d, days = this._days) {
    const c = days[d];
    return c.map(([s, t], i) => ({ s, e: i + 1 < c.length ? c[i + 1][0] : DAY, t, i }));
  }

  _slotAt(d, m) {
    let at = 0;
    this._days?.[d]?.forEach(([s], i) => { if (s <= m) at = i; });
    return at;
  }

  _setTime(d, i, m) {
    if (i === 0) return;
    const c = this._days[d], st = this._config.time_step;
    const lo = c[i - 1][0] + st, hi = i + 1 < c.length ? c[i + 1][0] - st : DAY - st;
    if (lo > hi) return; // changes already closer together than a step stay put
    c[i][0] = clamp(Math.round(m / st) * st, lo, hi);
  }

  _setTemp(d, i, t) {
    const { min, max, step } = this._config;
    // On a receiver, off is the step below min.
    if (this._rx && t < min) {
      this._days[d][i][1] = t > this._days[d][i][1] ? min : OFF;
      return;
    }
    this._days[d][i][1] = clamp(Math.round(t / step) * step, min, max);
  }

  _split(d, i) {
    const c = this._days[d], st = this._config.time_step;
    if (this._max && this._used(d) >= this._max) return i;
    const s = c[i][0], e = i + 1 < c.length ? c[i + 1][0] : DAY;
    if (e - s < 2 * st) return i;
    c.splice(i + 1, 0, [Math.round((s + e) / 2 / st) * st, c[i][1]]);
    return i + 1;
  }

  _remove(d, i) {
    if (i === 0) return 0;
    this._days[d].splice(i, 1);
    return i - 1;
  }

  _copy(from, targets) {
    for (const d of targets) if (d !== from) this._days[d] = this._days[from].map((c) => [...c]);
  }

  // ---- looks ----

  _col(t) {
    if (t <= STOPS[0][0]) return `rgb(${STOPS[0][1]})`;
    for (let i = 1; i < STOPS.length; i++) {
      if (t > STOPS[i][0]) continue;
      const [a, ca] = STOPS[i - 1], [b, cb] = STOPS[i], f = (t - a) / (b - a);
      return `rgb(${ca.map((v, k) => Math.round(v + (cb[k] - v) * f))})`;
    }
    return `rgb(${STOPS.at(-1)[1]})`;
  }

  _t(t) {
    const f = this._rx ? OFF : this._config.frost;
    if (f !== false && t <= f) return "❄︎";
    return `${Number.isInteger(t) ? t : t.toFixed(1)}°`;
  }

  _dayName(d) {
    const lang = this._hass?.locale?.language ?? this._hass?.language ?? "en";
    return new Date(2024, 0, 1 + d).toLocaleDateString(lang, { weekday: "short" }); // 1 Jan 2024 was a Monday
  }

  _today() {
    return (new Date().getDay() + 6) % 7;
  }

  _nowMin() {
    const n = new Date();
    return n.getHours() * 60 + n.getMinutes();
  }

  _tick() {
    const now = this._card.querySelector(".now");
    if (now) now.style.left = pct(this._nowMin());
    if (this._nowDay !== this._today()) this._render();
  }

  // ---- render ----

  // A block's colour; one that isn't saved yet is lighter.
  _fills(d) {
    const was = new Set(this._segs(d, this._saved).map((g) => `${g.s}-${g.e}-${g.t}`));
    return (g) => (was.has(`${g.s}-${g.e}-${g.t}`) ? this._col(g.t) : `color-mix(in srgb, ${this._col(g.t)} 80%, #fff)`);
  }

  _bar(d, handles) {
    const fillOf = this._fills(d);
    const cut = handles ? "(var(--hw) / 2 + var(--gap))" : "(var(--gap) / 2)";
    const sel = d === this._sel.day ? this._sel.i : -1;
    let h = '<div class="wrap"><div class="bar">';
    for (const g of this._segs(d)) {
      const fill = fillOf(g);
      const l = g.i ? cut : "0px", r = g.e < DAY ? cut : "0px";
      const cls = `seg${g.i === 0 ? " first" : ""}${g.e === DAY ? " last" : ""}${g.i === sel ? " sel" : ""}`;
      // The temperature shows when the block has room for it.
      const label = ((g.e - g.s) / DAY) * (this._barW ?? 480) >= (this._config.layout === "day" ? 48 : 32) ? this._t(g.t) : "";
      h += `<div class="${cls}" data-i="${g.i}" style="left:calc(${pct(g.s)} + ${l});width:max(0px, calc(${pct(g.e - g.s)} - ${l} - ${r}));background:${fill}">${label}</div>`;
    }
    if (d === this._today()) h += `<div class="now" style="left:${pct(this._nowMin())}"></div>`;
    h += "</div>";
    if (handles) {
      h += '<div class="handles">';
      this._days[d].forEach(([m, t], i) => {
        if (!i) return;
        const drag = this._drag?.d === d && this._drag?.i === i;
        h += `<div class="hd" data-d="${d}" data-i="${i}" tabindex="0" role="slider" aria-label="${this._dayName(d)} change at ${hhmm(m)}"
          aria-valuetext="${hhmm(m)}" style="left:${pct(m)};--hc:${this._col(t)}">${drag ? `<span class="tip${this._drag.moved ? " held" : ""}">${hhmm(m)}</span>` : ""}</div>`;
      });
      h += "</div>";
    }
    return `${h}</div>`;
  }

  _render() {
    if (!this._card) return;
    this._draw();
    this._announce();
  }

  _draw() {
    const ask = this._card.querySelector(".ask");
    if (this._error || !this._days) {
      this._card.innerHTML = `${this._settingsBlock()}<div class="note">${this._error ?? "Loading schedule…"}</div>`;
      this._card.querySelector('[data-act="retry"]')?.addEventListener("click", () => { this._read(true); this._sync(); });
      this._wireSettings();
      return;
    }
    const d = this._sel.day;
    this._sel.i = clamp(this._sel.i, 0, this._days[d].length - 1);
    const narrow = this._narrow, open = narrow ? this._edit : null; // the value showing its buttons: { i, f }
    if (open) this._sel.i = open.i = clamp(open.i, 0, this._days[d].length - 1);
    const i = this._sel.i, g = this._segs(d)[i], [m, t] = this._days[d][i];
    const all = this._config.handles === "all";
    const max = this._max, used = this._used(d);
    const temps = [...new Set(this._days.flat().map((c) => c[1]))].sort((a, b) => a - b);
    const status = this.status;
    const stepper = (id, val, lbl) => `<div><span class="lbl">${lbl}</span><div class="stepper">
      <button class="disc" data-step="${id}" data-dir="-1" aria-label="${lbl} down">${ICON.minus}</button><output>${val}</output>
      <button class="disc" data-step="${id}" data-dir="1" aria-label="${lbl} up">${ICON.plus}</button></div></div>`;
    const msg = status.text === "Unsaved changes" ? `<b>${status.text}</b>` : status.text || "No changes";
    const acts = this._config.actions === false ? "" : `<div class="acts"><span class="msg muted">${msg}</span>
        <button class="chip" data-act="reset" ${status.dirty && !status.saving ? "" : "disabled"}>Reset</button>
        <button class="chip save" data-act="save" ${status.canSave ? "" : "disabled"}>Save</button></div>`;
    this._nowDay = this._today();

    this._card.innerHTML = this._config.layout === "day" ? this._oneDay(acts) : `${this._settingsBlock()}
      <div class="blk"><h3>This week<span>${narrow ? "tap a day" : "tap a block, drag a handle"}</span></h3>
        ${narrow ? this._dayButtons() : `<div class="week">${DAY_KEYS.map((_, n) => `<div class="day${n === d ? " sel" : ""}" data-d="${n}" role="button" tabindex="0"
          aria-label="${this._dayName(n)}"><span class="dl">${this._dayName(n)}</span>${this._bar(n, all || n === d)}</div>`).join("")}</div>
        <div class="axis">${[0, 3, 6, 9, 12, 15, 18, 21, 24].map((hr) =>
          `<span${hr % 6 ? ' class="minor"' : ""} style="left:${(hr / 24) * 100}%">${pad(hr)}</span>`).join("")}</div>`}
      </div>
      <div class="blk"><h3>${this._dayName(d)}${narrow && !open ? "" : ` · ${hhmm(g.s)}–${g.e === DAY ? "24:00" : hhmm(g.e)}`}</h3>
        <div class="edit">
          ${narrow ? this._list(d, open) : `${i === 0 ? '<div><span class="lbl">From</span><div class="stepper fixed"><output>00:00</output></div></div>' : stepper("time", hhmm(m), "Starts")}
          ${stepper("temp", this._t(t), "Target")}`}
          <div class="row"><button class="chip" data-act="split" ${(max && used >= max) || (narrow && !open) ? "disabled" : ""}>+ Split</button>
            ${i || narrow ? `<button class="chip" data-act="remove" ${!i || (narrow && !open) ? "disabled" : ""}>Remove</button>` : ""}</div>
        </div>
        <div class="row"><span class="muted">Copy ${this._dayName(d)} to</span>
          <button class="chip" data-copy="0,1,2,3,4">Weekdays</button><button class="chip" data-copy="5,6">Weekend</button>
          <button class="chip" data-copy="0,1,2,3,4,5,6">Every day</button></div>
      </div>
      <div class="foot muted"><div class="legend">${temps.map((v) => `<span><i style="background:${this._col(v)}"></i>${this._t(v)}</span>`).join("")}</div>
        ${max ? `<span>${this._dayName(d)} · ${used} of ${max} changes</span>` : ""}</div>
      ${acts}`;
    if (ask) this._card.append(ask);
    // A receiver takes a second or so per day; edits made meanwhile would be lost.
    if (this._rx && this._saving) this._card.querySelectorAll(".blk:not(.set), .days, .big, .ed, .copy").forEach((b) => { b.inert = true; });
    this._wire();
    this._wireSettings();
    this._measure();
  }

  _dayButtons() {
    const d = this._sel.day;
    return `<div class="days">${DAY_KEYS.map((_, n) => `<div class="day${n === d ? " sel" : ""}" data-d="${n}" role="button" tabindex="0"
        aria-pressed="${n === d}">${this._dayName(n)}<span class="mini">${this._segs(n).map((g) =>
          `<i style="width:${pct(g.e - g.s)};background:${this._col(g.t)}"></i>`).join("")}</span></div>`).join("")}</div>`;
  }

  // The narrow layout's changes: a time and a temperature each, with buttons on the open one.
  _list(d, open) {
    const fillOf = this._fills(d);
    const cell = (g, f, text, less, more) => {
      const on = open?.i === g.i && open.f === f;
      const step = (k, lbl) => (on ? `<button class="disc" data-step="${f}" data-dir="${k}" aria-label="${lbl}">${k < 0 ? ICON.minus : ICON.plus}</button>` : "");
      return `<div class="cell${on ? " on" : ""}">${step(-1, less)}<button class="v" data-open="${g.i}" data-f="${f}" aria-expanded="${on}"
        ${f === "time" && !g.i ? "disabled" : ""}>${text}</button>${step(1, more)}</div>`;
    };
    return `<div class="list">${this._segs(d).map((g) => `<div class="chg"><i style="background:${fillOf(g)}"></i>${
      cell(g, "time", hhmm(g.s), "Earlier", "Later")}${cell(g, "temp", this._t(g.t), "Cooler", "Warmer")}</div>`).join("")}</div>`;
  }

  // The day layout: day buttons, the selected day's bar, its controls.
  _oneDay(acts) {
    const { day: d, i } = this._sel, [m, t] = this._days[d][i];
    const full = this._max && this._used(d) >= this._max;
    const stepper = (id, val, lbl, off) => `<div class="stepper">
      <button class="disc" data-step="${id}" data-dir="-1" aria-label="${lbl} down" ${off ? "disabled" : ""}>${ICON.minus}</button><output>${val}</output>
      <button class="disc" data-step="${id}" data-dir="1" aria-label="${lbl} up" ${off ? "disabled" : ""}>${ICON.plus}</button></div>`;
    return `${this._dayButtons()}
      <div class="day sel big" data-d="${d}">${this._bar(d, true)}</div>
      <div class="axis">${[0, 3, 6, 9, 12, 15, 18, 21, 24].map((hr) =>
        `<span${hr % 6 ? ' class="minor"' : ""} style="left:${(hr / 24) * 100}%">${pad(hr)}</span>`).join("")}</div>
      <div class="ed">${stepper("time", hhmm(m), "Starts", !i)}${stepper("temp", this._t(t), "Target")}
        <button class="chip" data-act="split" ${full ? "disabled" : ""}>Split</button>
        <button class="chip" data-act="remove" ${i ? "" : "disabled"}>Remove</button></div>
      <div class="bot"><div class="copy"><span>Copy to</span><button class="chip" data-copy="0,1,2,3,4">Weekdays</button>
        <button class="chip" data-copy="5,6">Weekend</button><button class="chip" data-copy="0,1,2,3,4,5,6">All</button></div>${this._settingsBlock()}</div>${acts}`;
  }

  // Bar width decides which blocks are wide enough for their temperature; re-render when it changes.
  _measure() {
    const bar = this._card.querySelector(".bar");
    if (!bar || !window.ResizeObserver) return;
    this._ro ??= new ResizeObserver(() => {
      const wd = Math.round(this._card.querySelector(".bar")?.getBoundingClientRect().width ?? 0);
      if (wd && wd !== this._barW && !this._drag) {
        this._barW = wd;
        this._render();
      }
    });
    this._ro.disconnect();
    this._ro.observe(bar);
  }

  _wire() {
    const $$ = (s) => this._card.querySelectorAll(s);
    const d = this._sel.day;
    $$(".day").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (this._justDragged || e.target.closest(".hd")) return;
        this._edit = null;
        const seg = e.target.closest(".seg");
        const nd = Number(row.dataset.d);
        this._sel = { day: nd, i: seg ? Number(seg.dataset.i) : nd === this._sel.day ? this._sel.i : 0 };
        this._render();
      });
      row.addEventListener("keydown", (e) => {
        if (e.target !== row || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        this._edit = null;
        this._sel = { day: Number(row.dataset.d), i: 0 };
        this._render();
        this._card.querySelector(`.day[data-d="${row.dataset.d}"]`)?.focus();
      });
    });
    $$(".hd").forEach((h) => {
      const hd = Number(h.dataset.d), hi = Number(h.dataset.i);
      h.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const box = h.closest(".wrap").getBoundingClientRect();
        this._sel = { day: hd, i: hi };
        this._drag = { d: hd, i: hi, moved: false };
        const move = (ev) => {
          this._drag.moved = true;
          this._setTime(hd, hi, ((ev.clientX - box.left) / box.width) * DAY);
          this._changed();
        };
        const up = () => {
          this._endDrag();
          this._fit();
          if (this._rx && this._hass.states[this._config.entity] !== this._seen) this._sync();
          this._justDragged = true;
          setTimeout(() => { this._justDragged = false; }, 0);
          this._changed();
        };
        this._endDrag = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          this._drag = null;
          this._endDrag = null;
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
        this._render();
      });
      h.addEventListener("keydown", (e) => {
        const k = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
        if (!k) return;
        e.preventDefault();
        this._sel = { day: hd, i: hi };
        this._setTime(hd, hi, this._days[hd][hi][0] + k * this._config.time_step);
        this._changed();
        this._card.querySelector(`.hd[data-d="${hd}"][data-i="${hi}"]`)?.focus();
      });
    });
    const nudge = (id, k) => {
      const i = this._sel.i;
      if (id === "time") this._setTime(d, i, this._days[d][i][0] + k * this._config.time_step);
      else this._setTemp(d, i, this._days[d][i][1] + k * this._config.step);
      this._changed();
    };
    // A click from the keyboard keeps the focus on the button's replacement.
    const refocus = (e, sel) => { if (e.detail === 0) this._card.querySelector(sel)?.focus(); };
    $$("[data-step]").forEach((b) => b.addEventListener("click", (e) => {
      nudge(b.dataset.step, Number(b.dataset.dir));
      refocus(e, `[data-step="${b.dataset.step}"][data-dir="${b.dataset.dir}"]`);
    }));
    $$("[data-open]").forEach((b) => b.addEventListener("click", (e) => {
      const i = Number(b.dataset.open), f = b.dataset.f;
      this._edit = this._edit?.i === i && this._edit.f === f ? null : { i, f };
      this._sel.i = i;
      this._render();
      refocus(e, `[data-open="${i}"][data-f="${f}"]`);
    }));
    // In the list, holding a button repeats it.
    $$(".cell [data-step]").forEach((b) => {
      b.addEventListener("contextmenu", (e) => e.preventDefault());
      b.addEventListener("pointerdown", () => {
        this._endHold?.();
        let every;
        const wait = setTimeout(() => {
          every = setInterval(() => (this._edit && !this._saving ? nudge(b.dataset.step, Number(b.dataset.dir)) : this._endHold?.()), 150);
        }, 450);
        // Each repeat replaces the button; touch events still go to the one first pressed.
        const ends = [[window, "pointerup"], [window, "pointercancel"], [b, "pointerup"], [b, "pointercancel"], [b, "touchend"], [b, "touchcancel"]];
        const end = this._endHold = () => {
          clearTimeout(wait);
          clearInterval(every);
          ends.forEach(([on, t]) => on.removeEventListener(t, end));
          this._endHold = null;
        };
        ends.forEach(([on, t]) => on.addEventListener(t, end));
      });
    });
    $$("[data-copy]").forEach((b) => b.addEventListener("click", () => {
      this._copy(d, b.dataset.copy.split(",").map(Number));
      this._changed();
    }));
    const act = (name, fn) => this._card.querySelector(`[data-act="${name}"]`)?.addEventListener("click", fn);
    act("split", () => {
      const i = this._split(d, this._sel.i);
      if (this._narrow && i !== this._sel.i) this._edit = { i, f: "time" };
      this._sel.i = i;
      this._changed();
    });
    act("remove", () => { this._edit = null; this._sel.i = this._remove(d, this._sel.i); this._changed(); });
    act("reset", () => this._reset());
    act("save", () => this._save());
  }

  // ---- closing a Bubble pop-up with unsaved changes ----

  // The pop-up's hash: from config, else from the bubble-card pop-up this card sits in.
  _popupHash() {
    if (this._config.hash) return this._config.hash;
    for (let n = this; n; n = n.parentNode ?? n.host) {
      const h = n.localName === "bubble-card" ? n._config?.hash ?? n.config?.hash : null;
      if (h) return h;
    }
    return null;
  }

  _open() {
    const h = this._popupHash();
    return !!h && location.hash === h;
  }

  _guards(on) {
    if (on && !this._onKey) {
      // Capture listeners run before Bubble's own on window, so these can stop a close.
      this._onKey = (e) => {
        if (e.key !== "Escape" || !this._dirty() || !this._open()) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        this._ask();
      };
      this._onClick = (e) => {
        if (!this._dirty() || !this._open()) return;
        const hit = e.composedPath().some((n) => n.classList?.contains("bubble-close-button") || n.classList?.contains("bubble-backdrop"));
        if (!hit) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        this._ask();
      };
      // The back button can't be stopped: put the pop-up back and ask.
      this._onNav = () => {
        const h = this._popupHash();
        if (!h || this._leaving) return;
        if (location.hash !== h && this._wasOpen && this._dirty()) {
          location.hash = h;
          this._ask();
        } else if (location.hash === h && !this._wasOpen && (this._rx || !this._dirty())) {
          this._load(); // pick up edits made elsewhere each time the pop-up opens
        }
        this._wasOpen = location.hash === h;
      };
      window.addEventListener("keydown", this._onKey, true);
      window.addEventListener("click", this._onClick, true);
      for (const t of ["hashchange", "popstate", "location-changed"]) window.addEventListener(t, this._onNav);
      this._wasOpen = this._open();
    } else if (!on && this._onKey) {
      window.removeEventListener("keydown", this._onKey, true);
      window.removeEventListener("click", this._onClick, true);
      for (const t of ["hashchange", "popstate", "location-changed"]) window.removeEventListener(t, this._onNav);
      this._onKey = this._onClick = this._onNav = null;
    }
  }

  _ask() {
    if (this._card.querySelector(".ask")) return;
    const el = document.createElement("div");
    el.className = "ask";
    el.setAttribute("role", "alertdialog");
    el.innerHTML = `<div class="box"><b>Save changes?</b>
      <p>You have unsaved changes. Save them before closing, or discard them and keep the current schedule.</p>
      <div class="row"><button class="chip" data-a="keep">Keep editing</button><button class="chip" data-a="discard">Discard</button>
      <button class="chip save" data-a="save" ${this._canSave() ? "disabled" : ""}>Save</button></div></div>`;
    this._card.append(el);
    const done = () => el.remove();
    el.querySelector('[data-a="keep"]').addEventListener("click", done);
    el.querySelector('[data-a="discard"]').addEventListener("click", () => { done(); this._reset(); this._close(); });
    el.querySelector('[data-a="save"]').addEventListener("click", async () => {
      done();
      if (await this._save()) this._close();
    });
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      done();
    });
    el.querySelector('[data-a="save"]:not([disabled])')?.focus();
  }

  // Close the pop-up the way Bubble does: drop the hash and announce it.
  _close() {
    if (!this._open()) return;
    this._leaving = true;
    history.replaceState(history.state, "", location.href.split("#")[0]);
    window.dispatchEvent(new Event("location-changed"));
    this._leaving = false;
    this._wasOpen = false;
  }
}

ExpressiveScheduleCard.toChanges = toChanges;
ExpressiveScheduleCard.toBlocks = toBlocks;
ExpressiveScheduleCard.saveCalls = saveCalls;
Object.assign(ExpressiveScheduleCard, { readSlots, fromSlots, toSlots, slotWrites, waits: WAITS });

if (!customElements.get("expressive-schedule-card")) {
  console.info(`%c EXPRESSIVE-SCHEDULE-CARD %c ${VERSION} `, "background:#c97e0b;color:#fff;font-weight:600", "background:#28282a;color:#fff");
  customElements.define("expressive-schedule-card", ExpressiveScheduleCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "expressive-schedule-card",
    name: "Expressive schedule",
    description: "Weekly temperature schedule on a schedule helper or a Hive receiver: day rows, drag handles, save and reset",
    preview: false,
  });
}
