/** The one public URL an inline CSS background-image paints, or undefined for layers/gradients/other schemes. */
export function backgroundUrl(image: string | null | undefined): string | undefined {
  if (!image) return;
  const m = /^url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)\s*$/i.exec(image.trim());
  const url = m?.[1] ?? m?.[2] ?? m?.[3];
  return url && /^https?:\/\//i.test(url) ? url : undefined;
}

/** The background declarations that decide which part of an element's box the image paints. */
export type BackgroundStyle = {
  backgroundSize?: string | null;
  backgroundPosition?: string | null;
  backgroundRepeat?: string | null;
  backgroundOrigin?: string | null;
  backgroundClip?: string | null;
  backgroundAttachment?: string | null;
};

/** `background-position` moves an image of the box's own size nowhere: keywords and percentages share out the room left over, which is none; only a length shifts it. */
const unshifted = (position: string) => position.split(/\s+/).every((token) => /^(?:|left|right|top|bottom|center|[+-]?[\d.]+%|[+-]?0*\.?0*(?:px)?)$/.test(token));

/** A positive CSS length or percentage of `basis`, or "auto", or undefined when unsupported/invalid. */
function sizeToken(token: string, basis: number): number | "auto" | undefined {
  if (token === "auto") return "auto";
  const m = /^(\d*\.?\d+)(px|%)?$/.exec(token);
  if (!m) return;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0) return;
  return m[2] === "%" ? (n / 100) * basis : n;
}

/**
 * Whether the element's inline background declarations paint its single image over exactly its box (within a CSS
 * pixel), so overlay coordinates map onto the image. Rejects sizes that leave letterboxing, cropping or tiling (contain
 * and cover fill a box of the image's own shape) and shifted images; omitted declarations are ignored (the content script passes computed style).
 */
export function backgroundFills(style: BackgroundStyle, boxWidth: number, boxHeight: number, imageWidth: number, imageHeight: number): boolean {
  if (!(boxWidth > 0 && boxHeight > 0 && imageWidth > 0 && imageHeight > 0)) return false;
  if (!unshifted((style.backgroundPosition ?? "").trim().toLowerCase())) return false;

  const attachment = (style.backgroundAttachment ?? "").trim().toLowerCase();
  if (attachment && attachment !== "scroll") return false;
  const origin = (style.backgroundOrigin ?? "").trim().toLowerCase();
  if (origin && origin !== "padding-box" && origin !== "border-box") return false;
  const clip = (style.backgroundClip ?? "").trim().toLowerCase();
  if (clip && clip !== "border-box") return false;
  const repeat = (style.backgroundRepeat ?? "").trim().toLowerCase();
  if (repeat && (repeat.includes(",") || /\b(?:round|space)\b/.test(repeat))) return false;

  const size = (style.backgroundSize ?? "").trim().toLowerCase();
  if (!size) return true;
  if (size.includes(",")) return false;
  const fit = size === "contain" ? Math.min(boxWidth / imageWidth, boxHeight / imageHeight) : size === "cover" ? Math.max(boxWidth / imageWidth, boxHeight / imageHeight) : 0;
  const tokens = (fit ? `${fit * imageWidth}px ${fit * imageHeight}px` : size).split(/\s+/).filter(Boolean);
  if (tokens.length < 1 || tokens.length > 2) return false;

  const width = sizeToken(tokens[0]!, boxWidth), height = tokens[1] === undefined ? "auto" : sizeToken(tokens[1], boxHeight);
  if (width === undefined || height === undefined) return false;
  let w: number, h: number;
  if (width === "auto" && height === "auto") { w = imageWidth; h = imageHeight; }
  else if (width === "auto") { h = height as number; w = h * imageWidth / imageHeight; }
  else if (height === "auto") { w = width; h = w * imageHeight / imageWidth; }
  else { w = width; h = height as number; }
  if (!(w > 0 && h > 0)) return false;
  // One CSS pixel absorbs fractional layout rounding without admitting a different aspect ratio.
  return Math.abs(w - boxWidth) <= 1 && Math.abs(h - boxHeight) <= 1;
}
