// Where the on-page bar (TL, Original, glossary) sits once dragged: on the nearer side of the window, at the height it was dropped. Saved per
// site, because each reader has its own buttons in the corners. A site never dragged keeps the CSS default, bottom right.

/** The side of the window and the bar's centre height as a share of the window, so it stays in place through a resize or rotation. */
export type BarAt = { side: "left" | "right"; y: number };
/**
 * A pointer this far (px) from where it went down drags the bar; less is a tap or a long press. Not tuned: above finger jitter on a
 * phone (a few px), well under a deliberate move.
 */
export const DRAG_PX = 10;
/** The bar keeps this far (px) from the window's edges, like its CSS default. */
export const EDGE = 10;
export const barKey = (site: string) => `bar:${site}`;

/** Where a bar dropped with its centre at (cx, cy) in a vw × vh window lands. */
export const snap = (cx: number, cy: number, vw: number, vh: number): BarAt => ({ side: cx < vw / 2 ? "left" : "right", y: Math.min(1, Math.max(0, cy / vh)) });

/** The bar's top edge (px) for a bar `h` tall in a window `vh` tall: centred on its saved height, never past an edge. */
export const topFor = (at: BarAt, h: number, vh: number) => Math.round(Math.max(EDGE, Math.min(vh - h - EDGE, at.y * vh - h / 2)));

/** A stored position, or undefined for none or a malformed one. */
export function barAtOf(v: unknown): BarAt | undefined {
  const o = v as Partial<BarAt> | undefined;
  return o && (o.side === "left" || o.side === "right") && typeof o.y === "number" && o.y >= 0 && o.y <= 1 ? { side: o.side, y: o.y } : undefined;
}
