import { expect, test } from "bun:test";
import { installAhead, PRELOAD_SCREENS, widenRootMargin } from "../src/ahead";

test("widenRootMargin widens only a positive bottom side to the look-ahead's screens", () => {
  expect(widenRootMargin("400px 0px", 915)).toBe(`400px 0px ${PRELOAD_SCREENS * 915}px 0px`);
  expect(widenRootMargin("400px", 900)).toBe("400px 400px 2700px 400px");
  expect(widenRootMargin("10% 20px 5% 0px", 1000)).toBe("10% 20px 3000px 0px");
  expect(widenRootMargin("10px 20px 30px 40px", 1000)).toBe("10px 20px 3000px 40px");
  expect(widenRootMargin("0px 0px 0px 0px", 915)).toBe("0px 0px 0px 0px");
  expect(widenRootMargin("10px 20px -5px 40px", 915)).toBe("10px 20px -5px 40px");
  expect(widenRootMargin("0px 0px 8000px 0px", 915)).toBe("0px 0px 8000px 0px");
  expect(widenRootMargin("400px 0px", 0)).toBe("400px 0px");
  expect(widenRootMargin("1px 2px 3px 4px 5px", 915)).toBe("1px 2px 3px 4px 5px");
  expect(widenRootMargin("150% 0px", 400, 1200)).toBe("150% 0px");
});

class NativeObserver {
  static seen: (IntersectionObserverInit | undefined)[] = [];
  root = null;
  rootMargin = "0px";
  thresholds = [0];
  constructor(_callback: IntersectionObserverCallback, init?: IntersectionObserverInit) {
    NativeObserver.seen.push(init);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

function fakeWindow(height: number): Window & typeof globalThis {
  const win = { innerHeight: height, IntersectionObserver: NativeObserver };
  return win as unknown as Window & typeof globalThis;
}

test("installAhead keeps instanceof and the prototype, passes other observers through, and is idempotent", () => {
  NativeObserver.seen = [];
  const win = fakeWindow(900);
  installAhead(win);
  const wrapped = win.IntersectionObserver;
  expect(wrapped.prototype).toBe(NativeObserver.prototype);
  const page = new wrapped(() => {}, { rootMargin: "400px 0px" });
  expect(page).toBeInstanceOf(NativeObserver);
  expect(page).toBeInstanceOf(wrapped);
  expect(NativeObserver.seen.at(-1)?.rootMargin).toBe(`400px 0px ${PRELOAD_SCREENS * 900}px 0px`);
  const plain = { rootMargin: "0px" };
  new wrapped(() => {}, plain);
  expect(NativeObserver.seen.at(-1)).toBe(plain);
  const root = { nodeType: 1, clientHeight: 450, getBoundingClientRect: () => ({ height: 450 }) } as unknown as Element;
  new wrapped(() => {}, { root, rootMargin: "100px 0px" });
  expect(NativeObserver.seen.at(-1)?.rootMargin).toBe(`100px 0px ${PRELOAD_SCREENS * 450}px 0px`);
  installAhead(win);
  expect(win.IntersectionObserver).toBe(wrapped);
  expect(() => Reflect.apply(wrapped as unknown as (...args: unknown[]) => unknown, undefined, [() => {}])).toThrow(TypeError);
});
