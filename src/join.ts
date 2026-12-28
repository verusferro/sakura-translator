/** Rows of the strip above or below read with a page at a join: this many page widths, at most the neighbour's height (docs/cutoffs.md `JOIN_MARGIN`). */
export const JOIN_MARGIN = 0.5;
/** The rows of a neighbour (or of a canvas neighbour, cut on its edge) that can be read at a join. */
export const joinRows = (width: number, height: number) => Math.min(Math.round(JOIN_MARGIN * width), height);
