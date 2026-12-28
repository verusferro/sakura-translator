// Page-world helper: a reader that already preloads one page below the screen (a positive bottom
// rootMargin) preloads as many screens ahead as a short look-ahead covers without keeping many
// huge canvas strips live. Registered only on sites the user switched on and only while the
// look-ahead setting is above zero (background.ts).
/** Bottom rootMargin (in root heights) given to every positive-bottom preloader observer (docs/cutoffs.md `PRELOAD_SCREENS`). */
export const PRELOAD_SCREENS = 3;

const SEEN = Symbol.for("sakuraTranslatorAhead");
const ROOT_MARGIN = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)$/i;

/** CSS rootMargin shorthand to its four tokens, or undefined when a token is not a px/% length. */
function parts(margin: string): string[] | undefined {
  const words = margin.trim().split(/\s+/);
  if (!words.length || words.length > 4 || words.some((w) => !ROOT_MARGIN.test(w))) return;
  if (words.length === 1) return [words[0]!, words[0]!, words[0]!, words[0]!];
  if (words.length === 2) return [words[0]!, words[1]!, words[0]!, words[1]!];
  if (words.length === 3) return [words[0]!, words[1]!, words[2]!, words[1]!];
  return words;
}

/**
 * Widens only the bottom side of a positive rootMargin to `PRELOAD_SCREENS` root heights, keeping the other
 * sides as they were. Returns `margin` unchanged for zero/negative bottoms, bad syntax, unknown
 * root height, or a bottom that already reaches that far.
 */
export function widenRootMargin(margin: string, rootHeight: number, rootWidth?: number): string {
  const sides = parts(margin);
  if (!sides || !(rootHeight > 0) || !Number.isFinite(rootHeight)) return margin;
  const [, value, unit] = ROOT_MARGIN.exec(sides[2]!)!;
  // A percentage may already extend farther on a wide root. Never shorten the native margin.
  const n = unit === "%" ? Number(value) / 100 * Math.max(rootWidth ?? 0, rootHeight) : Number(value);
  if (!(n > 0)) return margin; // only preloaders; header/progress observers have no positive bottom
  const target = PRELOAD_SCREENS * rootHeight;
  if (n >= target) return margin;
  return `${sides[0]} ${sides[1]} ${Math.round(target)}px ${sides[3]}`;
}


/** Wrap the page's IntersectionObserver once; later calls get the widened preloader margin. */
export function installAhead(win: Window & typeof globalThis): void {
  const Native = win.IntersectionObserver;
  if (!Native || SEEN in win) return;
  const widened = new Proxy(Native, {
    construct(target, args, newTarget) {
      const init = args[1] as IntersectionObserverInit | null | undefined;
      if (init && typeof init === "object" && typeof init.rootMargin === "string") {
        const root = init.root;
        const rect = root && root.nodeType === 1 && root !== win.document?.documentElement && root !== win.document?.scrollingElement
          ? (root as Element).getBoundingClientRect() : undefined;
        const margin = widenRootMargin(init.rootMargin, rect?.height ?? win.innerHeight, rect?.width ?? win.innerWidth);
        if (margin !== init.rootMargin) args = [args[0], { ...init, rootMargin: margin }, ...args.slice(2)];
      }
      return Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      return Reflect.apply(target, thisArg, args); // calling without new throws as native does
    },
  });
  const desc = Object.getOwnPropertyDescriptor(win, "IntersectionObserver");
  try {
    Object.defineProperty(win, "IntersectionObserver", desc ? { ...desc, value: widened } : { value: widened, writable: true, configurable: true });
    Object.defineProperty(win, SEEN, { value: true, configurable: true });
  } catch { /* a page that froze its globals keeps its observer */ }
}

if (typeof window !== "undefined" && window === globalThis && typeof window.IntersectionObserver === "function") installAhead(window);
