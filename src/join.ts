/** Rows of the strip above or below read with a page at a join: this many page widths, at most the neighbour's height (docs/cutoffs.md `JOIN_MARGIN`). */
export const JOIN_MARGIN = 0.5;
/**
 * A join is looked at only where a box of the page's own rows ends within this many page widths of it: the detector's box of a balloon the join cuts ends on it, and
 * a page holding the centre of a balloon's lettering holds enough of the balloon for that. The other joins cost no detection (`analyzeImage`).
 */
export const JOIN_EDGE = 0.02;
/** The rows of a neighbour (or of a canvas neighbour, cut on its edge) that can be read at a join. */
export const joinRows = (width: number, height: number) => Math.min(Math.round(JOIN_MARGIN * width), height);
