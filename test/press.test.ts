import { expect, test } from "bun:test";
import { pressGesture, type Schedule } from "../src/press";

// A manual clock: `tick(ms)` runs what is due.
function clock() {
  let now = 0, next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const schedule: Schedule = (fn, ms) => { const id = ++next; timers.set(id, { at: now + ms, fn }); return () => { timers.delete(id); }; };
  const tick = (ms: number) => { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); } };
  return { schedule, tick, pending: () => timers.size };
}

test("a short press is a tap: nothing fires early and the click counts", () => {
  const c = clock(); let long = 0;
  const p = pressGesture(() => long++, 500, c.schedule);
  p.down(); c.tick(499); p.cancel(); c.tick(1000); // pointerup before 500 ms
  expect(long).toBe(0);
  expect(c.pending()).toBe(0);
  expect(p.tap()).toBe(true);
});

test("holding for 500 ms fires once, and the click after it is not a tap (it would pause)", () => {
  const c = clock(); let long = 0;
  const p = pressGesture(() => long++, 500, c.schedule);
  p.down(); c.tick(499);
  expect(long).toBe(0);
  c.tick(1);
  expect(long).toBe(1);
  c.tick(5000); p.cancel(); // release
  expect(long).toBe(1);
  expect(p.tap()).toBe(false);
  expect(p.tap()).toBe(true); // only that one click is swallowed
  p.down(); p.cancel();
  expect(p.tap()).toBe(true); // the next press starts clean
});

test("a long press that never gets its click (touch) does not swallow the next tap, and leaving the button cancels", () => {
  const c = clock(); let long = 0;
  const p = pressGesture(() => long++, 500, c.schedule);
  p.down(); c.tick(600);
  expect(long).toBe(1);
  p.down(); p.cancel(); // next press, finger slides off
  c.tick(1000);
  expect(long).toBe(1);
  expect(p.tap()).toBe(true);
});

test("a touch context menu while the timer runs is the long press; without a pending press it does nothing", () => {
  const c = clock(); let long = 0;
  const p = pressGesture(() => long++, 500, c.schedule);
  p.fire();
  expect(long).toBe(0);
  p.down(); c.tick(300); p.fire();
  expect(long).toBe(1);
  expect(c.pending()).toBe(0);
  c.tick(1000);
  expect(long).toBe(1);
  p.down(); c.tick(600); p.fire(); // the timer already fired: not twice
  expect(long).toBe(2);
});
