// The card against a simulated Hive receiver on Zigbee2MQTT.
// Z2M=<folder holding node_modules/zigbee-herdsman-converters> runs every message through Zigbee2MQTT's own converters.
const { JSDOM } = require("jsdom");
const fs = require("fs");
const dom = new JSDOM(`<!doctype html><body></body>`, { url: "http://localhost/", runScripts: "outside-only", pretendToBeVisual: true });
const w = dom.window;
w.eval(`customElements.define("ha-card", class extends HTMLElement {});`);
w.eval(fs.readFileSync(`${__dirname}/../expressive-schedule-card.js`, "utf8"));
const Card = w.customElements.get("expressive-schedule-card");
Card.waits = { read: 60, gap: 0, confirm: [40, 40] };

const ok = (c, m) => { if (!c) { console.log("FAIL", m); process.exitCode = 1; } else console.log("ok  ", m); };
const later = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const j = JSON.stringify;
const KEYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const ZCL = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

let tz, fz;
if (process.env.Z2M) {
  const dir = `${process.env.Z2M}/node_modules/zigbee-herdsman-converters/dist/converters`;
  tz = require(`${dir}/toZigbee.js`).thermostat_weekly_schedule;
  fz = require(`${dir}/fromZigbee.js`).thermostat_weekly_schedule;
}
console.log(`# converters: ${tz ? "Zigbee2MQTT's own" : "simulated"}`);

// What reaches the receiver: hundredths of a degree and minutes.
const toZcl = async (ws) => {
  if (!tz) {
    return { dayofweek: 1 << ZCL.indexOf(ws.dayofweek[0]), transitions: ws.transitions.map((t) => {
      const [h, m] = t.transitionTime.split(":").map(Number);
      return { transitionTime: h * 60 + m, heatSetpoint: Math.round(t.heatSetpoint * 100) };
    }) };
  }
  let sent;
  await tz.convertSet({ command: async (_c, name, payload) => { sent = { name, payload }; } }, "weekly_schedule", ws, { mapped: {}, message: {} });
  if (sent.name !== "setWeeklySchedule" || sent.payload.mode !== 1 || sent.payload.numoftrans !== sent.payload.transitions.length) throw new Error("bad command");
  return sent.payload;
};
const fromZcl = (data) => (fz ? fz.convert({}, { data, endpoint: { ID: 5 } }, () => {}, {}, { device: {} }).weekly_schedule : {
  days: ZCL.filter((_, i) => data.dayofweek & (1 << i)),
  transitions: data.transitions.map((t) => ({ time: t.transitionTime, heating_setpoint: t.heatSetpoint / 100 })),
});

const ID = "sensor.heating_receiver_schedule";
class Sim {
  constructor(week) {
    this.week = Object.fromEntries(KEYS.map((k, i) => [k, week[i].map(([m, t]) => ({ transitionTime: m, heatSetpoint: Math.round(t * 100) }))]));
    this.cards = new Set();
    this.sensor = {};
    this.writes = [];
    this.reads = 0;
    this.mute = new Set(); // days that don't answer
    this.drop = new Set(); // days whose next write is lost
    this.delay = {}; // day -> ms before a write lands
    this.script = true;
    this.hass = this.mk();
  }
  mk() {
    return { states: { [ID]: { state: String(Object.keys(this.sensor).length), attributes: { week: this.sensor } } },
      services: { script: this.script ? { heating_receiver_schedule: {} } : {} }, locale: { language: "en-GB" },
      callService: (d, s, data) => this.call(d, s, data) };
  }
  push() { this.hass = this.mk(); for (const c of this.cards) c.hass = this.hass; }
  report(day) {
    if (this.mute.has(day)) return;
    this.cache = fromZcl({ dayofweek: 1 << ZCL.indexOf(day), transitions: this.week[day] });
    this.publish();
  }
  publish() { // the template sensor: merge the days in the message
    this.sensor = { ...this.sensor };
    for (const d of this.cache.days) this.sensor[d] = this.cache.transitions;
    this.push();
  }
  async call(d, s, data) {
    if (d !== "script" || s !== "heating_receiver_schedule") throw new Error(`${d}.${s}`);
    if (!data.day) {
      this.reads++;
      setTimeout(() => { for (const day of [...KEYS, "monday"]) this.report(day); }, 2); // some days come twice
      return;
    }
    this.writes.push(data);
    const zcl = await toZcl({ dayofweek: [data.day], transitions: data.transitions });
    if (zcl.dayofweek !== 1 << ZCL.indexOf(data.day)) throw new Error("wrong day");
    if (this.cache) setTimeout(() => this.publish(), 0); // Z2M repeats its last message with old data
    if (this.drop.delete(data.day)) return;
    setTimeout(() => { this.week[data.day] = zcl.transitions; this.report(data.day); }, this.delay[data.day] ?? 3);
  }
  // Target at a minute of the week, carrying over from the last slot before it.
  at(d, m) {
    for (let n = 0; n < 8; n++) {
      const hit = this.week[KEYS[(d - n + 7) % 7]].filter((t) => n || t.transitionTime <= m).at(-1);
      if (hit) return hit.heatSetpoint / 100;
    }
  }
}
const cardAt = (days, d, m) => days[d].filter(([s]) => s <= m).at(-1)[1];
const runs = (sim, days) => { for (let d = 0; d < 7; d++) for (let m = 0; m < 1440; m++) if (sim.at(d, m) !== cardAt(days, d, m)) return false; return true; };
const mk = async (sim, cfg = {}, wait = 30) => {
  const el = w.document.createElement("expressive-schedule-card");
  el.setConfig({ entity: ID, script: `script.heating_receiver_schedule`, ...cfg });
  el.hass = sim.hass;
  sim.cards.add(el);
  w.document.body.append(el);
  await later(wait);
  return el;
};
const gone = (sim, el) => { sim.cards.delete(el); el.remove(); };
const settle = async (el) => { while (el._saving) await later(5); };
const $ = (el, s) => el.shadowRoot.querySelector(s);
const click = (n) => n.dispatchEvent(new w.MouseEvent("click", { bubbles: true, composed: true }));
const msg = (el) => $(el, ".acts .msg").textContent.trim();
// Hive's own form: no 00:00 slot, repeats as filler.
const hiveDay = [[450, 19.5], [540, 18.5], [1020, 19], [1260, 18], [1380, 17.5], [1380, 17.5]];
const hive = () => KEYS.map(() => hiveDay.map((c) => [...c]));

(async () => {
  // ---- conversion: any week survives the trip, minute for minute ----
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const temps = [1, 5, 7, 15, 17.5, 18, 19.5, 21, 32];
  let bad = 0, tried = 0;
  for (let n = 0; n < 4000; n++) {
    const grid = [1, 5, 15, 30][rnd(4)];
    const late = rnd(8) === 0; // changes crowded up against midnight
    const day = () => {
      const c = [[0, temps[rnd(temps.length)]]];
      const times = new Set();
      for (let k = rnd(7); k > 0; k--) times.add(late ? 1430 + rnd(10) : (1 + rnd(1440 / grid - 1)) * grid);
      for (const m of [...times].sort((a, b) => a - b)) { const t = temps[rnd(temps.length)]; if (t !== c.at(-1)[1]) c.push([m, t]); }
      return c;
    };
    const from = KEYS.map(day), to = KEYS.map((_, d) => (rnd(2) ? from[d] : day()));
    const count = (week, d) => week[d].length - (week[d][0][1] === week[(d + 6) % 7].at(-1)[1] ? 1 : 0);
    if (KEYS.some((_, d) => count(from, d) > 6 || count(to, d) > 6)) continue;
    tried++;
    const raw = KEYS.map((_, d) => Card.toSlots(from, d));
    if (j(Card.fromSlots(raw)) !== j(from)) bad++;
    for (const { d, slots } of Card.slotWrites(to, raw)) raw[d] = slots;
    if (j(Card.fromSlots(raw)) !== j(to)) bad++;
    if (raw.some((s) => s.length !== 6 || new Set(s.map((c) => c[0])).size !== 6 || s.some((c, i) => i && c[0] <= s[i - 1][0]) || s[0][0] < 0 || s[5][0] > 1439)) bad++;
  }
  ok(tried > 1000 && !bad, `${tried} random weeks and edits come back the same, always as six slots at different times`);

  const wk = Card.fromSlots(hive());
  ok(j(wk[0]) === j([[0, 17.5], ...hiveDay.slice(0, 5)]), "00:00 carries over from the day before; filler disappears");
  ok(!Card.slotWrites(wk, hive()).length, "an unedited week needs no writes");
  ok(j(Card.toSlots(wk, 0)) === j([...hiveDay.slice(0, 5), [1395, 17.5]]), "filler goes 15 min after the last change, at its temperature");
  const flat = KEYS.map(() => [[0, 18]]);
  ok(Card.toSlots(flat, 3).length === 6 && Card.toSlots(flat, 3).every((c) => c[1] === 18), "a day at one temperature still has six slots");

  // ---- reading ----
  const sim = new Sim(hive());
  sim.mute.add("sunday");
  let el = await mk(sim, {}, 20);
  ok($(el, ".note").textContent.includes("6 of 7 days") && !$(el, ".day"), "nothing can be edited until every day is in");
  await later(70);
  ok($(el, ".note").textContent.includes("hasn't sent Sun"), "a day that never comes is named");
  sim.mute.clear();
  click($(el, '[data-act="retry"]'));
  await later(20);
  ok(sim.reads === 2 && el.shadowRoot.querySelectorAll(".day").length === 7 && msg(el) === "No changes", "trying again reads the week");
  ok($(el, ".foot").textContent.includes("5 of 6 changes"), "a carried-over 00:00 isn't counted");

  // ---- one day ----
  el._sel = { day: 1, i: 2 }; el._render();
  click($(el, '[data-step="temp"][data-dir="1"]'));
  click($(el, '[data-act="save"]'));
  ok($(el, ".blk").inert && msg(el) === "Saving…", "no editing while it saves");
  await settle(el);
  ok(sim.writes.length === 1 && sim.writes[0].day === "tuesday" && sim.writes[0].transitions.length === 6, "one edited day is one write of six slots");
  ok(j(sim.writes[0].transitions[1]) === j({ transitionTime: "09:00", heatSetpoint: 19 }), "slots go out in degrees and HH:MM");
  ok(msg(el).startsWith("Saved at") && !el._dirty() && runs(sim, el._days), "saved once the receiver reports it");

  // ---- the last temperature of a day carries into the next ----
  sim.writes = [];
  el._sel = { day: 6, i: 5 }; el._render();
  click($(el, '[data-step="temp"][data-dir="-1"]'));
  const want = j(el._days);
  click($(el, '[data-act="save"]'));
  await settle(el);
  ok(sim.writes.map((c) => c.day).join() === "sunday,monday" || sim.writes.map((c) => c.day).join() === "monday,sunday", "Sunday's last temperature also rewrites Monday");
  ok(j(el._days) === want && runs(sim, el._days) && sim.at(0, 0) === 17.5, "and Monday still starts as shown");

  // ---- off ----
  el._sel = { day: 2, i: 4 }; el._render();
  for (let n = 0; n < 20; n++) click($(el, '[data-step="temp"][data-dir="-1"]'));
  ok(el._days[2][4][1] === 1 && el.shadowRoot.querySelectorAll(".edit output")[1].textContent === "❄︎", "below min is off, shown as a snowflake");
  click($(el, '[data-act="save"]'));
  await settle(el);
  ok(sim.at(2, 1300) === 1 && el._days[2][4][1] === 1, "off is 1° on the receiver and reads back as off");
  click($(el, '[data-step="temp"][data-dir="1"]'));
  ok(el._days[2][4][1] === 10, "one step up from off is min");
  click($(el, '[data-act="reset"]'));

  // ---- six slots a day ----
  el._sel = { day: 0, i: 0 }; el._render();
  ok($(el, '[data-act="split"]').disabled && $(el, ".foot").textContent.includes("6 of 6 changes"), "split is off when the receiver's day is full");
  gone(sim, el);
  const full = new Sim(KEYS.map(() => [[420, 20], [500, 18], [700, 19], [900, 18.5], [1200, 20], [1320, 16]]));
  el = await mk(full, { max_changes: 8 });
  ok(el._days[0].length === 7 && !el._dirty() && msg(el) === "No changes", "six slots and a carried-over 00:00 load as seven blocks");
  el._sel = { day: 3, i: 0 }; el._render();
  click($(el, '[data-step="temp"][data-dir="1"]'));
  ok($(el, '[data-act="save"]').disabled && msg(el) === "Thu has 7 changes; the receiver holds 6 a day.", "a day that no longer fits says so and can't be saved");
  click($(el, '[data-act="reset"]'));
  gone(full, el);

  // ---- changes closer together than a step ----
  const close = new Sim(KEYS.map(() => [[420, 20], [435, 18], [450, 19], [1410, 18.5], [1425, 16]]));
  el = await mk(close);
  const rising = () => el._days[0].every((c, i, a) => !i || c[0] > a[i - 1][0]);
  let up = true;
  const box = () => ({ left: 0, width: 1440, top: 0, height: 32 });
  const moves = {
    step: (i, up1) => click($(el, `[data-step="time"][data-dir="${up1 ? 1 : -1}"]`)),
    key: (i, up1) => $(el, `.hd[data-d="0"][data-i="${i}"]`).dispatchEvent(new w.KeyboardEvent("keydown", { key: up1 ? "ArrowRight" : "ArrowLeft", bubbles: true })),
    drag: (i, up1) => {
      const hd = $(el, `.hd[data-d="0"][data-i="${i}"]`);
      hd.closest(".wrap").getBoundingClientRect = box;
      hd.dispatchEvent(new w.MouseEvent("pointerdown", { bubbles: true, clientX: el._days[0][i][0] }));
      w.dispatchEvent(new w.MouseEvent("pointermove", { clientX: up1 ? 1439 : 1 }));
      w.dispatchEvent(new w.MouseEvent("pointerup", {}));
    },
  };
  for (const move of Object.values(moves)) for (let i = 1; i < 6; i++) for (const up1 of [true, false]) {
    el._reset(); // each move starts from the loaded times
    el._sel = { day: 0, i }; el._render();
    move(i, up1);
    up &&= rising();
  }
  ok(up, "steppers, keys and drags never cross or stack changes 15 min apart");
  click($(el, '[data-act="reset"]')); // drafts are kept per entity, and the next receiver shares this one's
  gone(close, el);

  // ---- lost and late writes ----
  const s2 = new Sim(hive());
  el = await mk(s2);
  const edit = (d) => { el._sel = { day: d, i: 2 }; el._render(); click($(el, '[data-step="temp"][data-dir="1"]')); };
  edit(0); edit(1); edit(2);
  s2.drop.add("tuesday");
  click($(el, '[data-act="save"]'));
  await settle(el);
  ok(msg(el) === "Tue was sent, but the receiver hasn't confirmed it", "a lost write isn't called saved");
  ok(s2.writes.length === 2 && j(el._saved[0]) === j(el._days[0]) && j(el._saved[1]) !== j(el._days[1]), "it stops there; the day before it is saved");
  s2.writes = [];
  click($(el, '[data-act="save"]'));
  await settle(el);
  ok(s2.writes.map((c) => c.day).join() === "tuesday,wednesday" && !el._dirty() && runs(s2, el._days), "saving again sends only what's left");
  edit(4);
  s2.delay.friday = 130;
  click($(el, '[data-act="save"]'));
  await settle(el);
  ok(el._dirty() && msg(el).includes("Fri was sent"), "a late write isn't called saved either");
  await later(90);
  ok(!el._dirty() && !msg(el).includes("Fri"), "and clears by itself when it lands");

  // A failed save must not lose the write that keeps the next morning as shown.
  s2.delay = {};
  el._sel = { day: 0, i: 5 }; el._render();
  click($(el, '[data-step="temp"][data-dir="-1"]'));
  s2.drop.add("tuesday");
  click($(el, '[data-act="save"]'));
  await settle(el);
  ok(el._days[1][0][1] === 17.5 && el._saved[1][0][1] === 17 && el._dirty(), "a lost follow-on day stays unsaved");
  gone(s2, el);
  el = await mk(s2);
  ok(el._dirty() && el._days[1][0][1] === 17.5, "also in a rebuilt card");
  click($(el, '[data-act="save"]'));
  await settle(el);
  ok(!el._dirty() && s2.at(1, 0) === 17.5 && runs(s2, el._days), "and saves on the next try");

  // ---- changes made on the thermostat ----
  edit(5);
  s2.week.sunday = [[600, 21], [1200, 17.5]].map(([m, t]) => ({ transitionTime: m, heatSetpoint: t * 100 }));
  s2.report("sunday");
  ok(el._days[6].length === 3 && el._dirty() && j(el._days[5]) !== j(el._saved[5]), "a change made elsewhere shows up and unsaved edits stay");
  click($(el, '[data-act="reset"]'));

  // ---- set-up problems ----
  s2.script = false;
  s2.push();
  edit(0);
  ok($(el, '[data-act="save"]').disabled, "no script: Save stays off");
  click($(el, '[data-act="reset"]'));
  ok(msg(el) === "Saving needs script.heating_receiver_schedule.", "and says why");
  s2.script = true; s2.push();
  edit(0);
  const call = s2.call;
  s2.call = () => Promise.reject(new Error("nope"));
  click($(el, '[data-act="save"]'));
  await settle(el);
  ok(msg(el) === "Couldn't save: nope" && el._dirty(), "a refused script call says so and keeps the edits");
  s2.call = call;
  click($(el, '[data-act="reset"]'));
  ok(msg(el).startsWith("Saved at") || msg(el) === "No changes", "reset clears the error");
  try { w.document.createElement("expressive-schedule-card").setConfig({ entity: ID }); ok(false, "should throw"); }
  catch (e) { ok(e.message.includes("script is required"), "a sensor needs a script"); }
  gone(s2, el);

  // ---- in a closed pop-up it doesn't poll the receiver ----
  const s3 = new Sim(hive());
  const other = { hash: "#x", script: "script.heating_receiver_schedule" };
  await later(0);
  el = await mk(s3, other);
  const n = s3.reads;
  gone(s3, el);
  el = await mk(s3, other);
  ok(s3.reads === n && el._days, "a known week isn't read again while the pop-up is closed");
  w.close();
})().catch((e) => { console.log("FAIL", e); process.exitCode = 1; w.close(); });
