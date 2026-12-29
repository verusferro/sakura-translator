import { expect, test } from "bun:test";
import { backgroundFills, backgroundUrl } from "../src/pageimage";

test("backgroundUrl accepts only one external URL, not layers, gradients or data/blob pictures", () => {
  expect(backgroundUrl('url("https://cdn.test/series/p1.jpg")')).toBe("https://cdn.test/series/p1.jpg");
  expect(backgroundUrl("url('http://cdn.test/p1.jpg')")).toBe("http://cdn.test/p1.jpg");
  expect(backgroundUrl("url(https://cdn.test/p1.jpg)")).toBe("https://cdn.test/p1.jpg");
  expect(backgroundUrl('url("https://cdn.test/a.jpg"), url("https://cdn.test/b.jpg")')).toBeUndefined();
  expect(backgroundUrl("linear-gradient(red, blue)")).toBeUndefined();
  expect(backgroundUrl('url("data:image/png;base64,AA==")')).toBeUndefined();
  expect(backgroundUrl('url("blob:https://cdn.test/x")')).toBeUndefined();
  expect(backgroundUrl('url("/local.jpg")')).toBeUndefined();
  expect(backgroundUrl("")).toBeUndefined();
  expect(backgroundUrl(null)).toBeUndefined();
});

test("backgroundFills accepts only images painted over the whole box", () => {
  // 800x1200 (2:3) into 720x1080 fills at width 100%; 720x1200 does not (letterbox/crop).
  expect(backgroundFills({ backgroundSize: "100% auto" }, 720, 1080, 800, 1200)).toBe(true);
  expect(backgroundFills({ backgroundSize: "100% auto", backgroundPosition: "0% 0%", backgroundRepeat: "repeat",
    backgroundOrigin: "padding-box", backgroundClip: "border-box", backgroundAttachment: "scroll" }, 720, 1080, 800, 1200)).toBe(true);
  expect(backgroundFills({ backgroundSize: "100%" }, 720, 1080, 800, 1200)).toBe(true);
  expect(backgroundFills({ backgroundSize: "100% auto" }, 720, 1200, 800, 1200)).toBe(false);
  expect(backgroundFills({ backgroundSize: "100% 100%" }, 720, 1200, 800, 1200)).toBe(true);
  expect(backgroundFills({ backgroundSize: "auto 100%" }, 720, 1200, 800, 1200)).toBe(false);
  expect(backgroundFills({ backgroundSize: "auto" }, 800, 1200, 800, 1200)).toBe(true);
  expect(backgroundFills({ backgroundSize: "auto" }, 720, 1200, 800, 1200)).toBe(false);
  // contain and cover fill a box of the image's own shape, wherever they are placed; in another shape they letterbox or crop
  for (const backgroundSize of ["contain", "cover"]) for (const backgroundPosition of ["0% 0%", "50% 0%", "50% 50%", "center top"]) {
    expect(backgroundFills({ backgroundSize, backgroundPosition }, 768, 8065.1, 700, 7351)).toBe(true);
    expect(backgroundFills({ backgroundSize, backgroundPosition }, 720, 1200, 800, 1200)).toBe(false);
  }
  expect(backgroundFills({ backgroundSize: "100% 100%, 100% 100%" }, 720, 1200, 800, 1200)).toBe(false);

  expect(backgroundFills({ backgroundSize: "100% 100%", backgroundPosition: "0% 0%" }, 720, 1200, 800, 1200)).toBe(true);
  expect(backgroundFills({ backgroundSize: "100% 100%", backgroundPosition: "left top" }, 720, 1200, 800, 1200)).toBe(true);
  expect(backgroundFills({ backgroundSize: "100% 100%", backgroundPosition: "center" }, 720, 1200, 800, 1200)).toBe(true);
  expect(backgroundFills({ backgroundSize: "100% 100%", backgroundPosition: "0px 0px" }, 720, 1200, 800, 1200)).toBe(true);
  expect(backgroundFills({ backgroundSize: "100% 100%", backgroundPosition: "10px 0" }, 720, 1200, 800, 1200)).toBe(false);
  expect(backgroundFills({ backgroundSize: "100% 100%", backgroundPosition: "calc(50% + 10px) 0px" }, 720, 1200, 800, 1200)).toBe(false);

  expect(backgroundFills({ backgroundSize: "100% 100%", backgroundRepeat: "round" }, 720, 1200, 800, 1200)).toBe(false);
  expect(backgroundFills({ backgroundSize: "100% 100%", backgroundAttachment: "fixed" }, 720, 1200, 800, 1200)).toBe(false);
  expect(backgroundFills({ backgroundSize: "100% 100%", backgroundOrigin: "content-box" }, 720, 1200, 800, 1200)).toBe(false);
  expect(backgroundFills({ backgroundSize: "100% 100%", backgroundClip: "content-box" }, 720, 1200, 800, 1200)).toBe(false);
});
