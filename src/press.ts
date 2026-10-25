// A press that lasts `ms` is a long press: `onLong` runs once while the finger or button is still down, and the click that follows its release
// is not a tap. Used by the TL pill (tap pauses, long press translates the page again). Pointer events do the touch and mouse cases alike.
/** Schedules `fn` after `ms`; the returned function cancels it (tests pass a manual clock). */
export type Schedule = (fn: () => void, ms: number) => () => void;
const real: Schedule = (fn, ms) => { const id = setTimeout(fn, ms); return () => clearTimeout(id); };

export function pressGesture(onLong: () => void, ms = 500, schedule: Schedule = real) {
  let cancelTimer: (() => void) | undefined, long = false;
  const cancel = () => { cancelTimer?.(); cancelTimer = undefined; };
  return {
    /** the pointer went down */
    down() {
      cancel();
      long = false;
      cancelTimer = schedule(() => { cancelTimer = undefined; long = true; onLong(); }, ms);
    },
    /** the pointer went up, left the button or was taken over (scroll) before `ms` */
    cancel,
    /** the browser reported a long press itself (a touch context menu) while the timer was still running: the press is long now */
    fire() { if (cancelTimer) { cancel(); long = true; onLong(); } },
    /** the click event: true for a tap, false (once) for the click that ends a long press */
    tap() { const wasLong = long; long = false; return !wasLong; },
  };
}
