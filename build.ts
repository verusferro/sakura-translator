// Build the extension into dist/ and pack dist/sakura-translator.xpi. TARGET=chrome bun build.ts → dist-chrome/ and sakura-translator-chrome.zip.
// BAKE_KEYS=1 bun build.ts → embeds your .env keys (OR_KEY, CLINE) as defaults. Personal builds only: anyone
// with the .xpi can read them, and `web-ext sign` uploads it to Mozilla.
import { cp, mkdir, rm, exists } from "node:fs/promises";
import { FACES } from "./src/settings";

const chrome = process.env.TARGET === "chrome";
const out = process.env.OUT_DIR ?? (chrome ? "dist-chrome" : "dist"); // OUT_DIR: parallel test builds; release builds use dist
await rm(out, { recursive: true, force: true });
await mkdir(`${out}/ort`, { recursive: true });

const baked = process.env.BAKE_KEYS === "1" ? { orKey: process.env.OR_KEY ?? "", clineKey: process.env.CLINE ?? "" } : { orKey: "", clineKey: "" };
if (process.env.BAKE_KEYS === "1") console.log(`baking keys: OR ${baked.orKey ? "yes" : "MISSING"}, Cline ${baked.clineKey ? "yes" : "missing"}`);
const define = { __BAKED_KEYS__: JSON.stringify(baked), ...(chrome && { browser: "sakuraBrowser" }) };
// Chrome: src/chrome.ts, which makes `sakuraBrowser`, runs in front of every script that uses it
const adapter = chrome ? await Bun.build({ entrypoints: ["src/chrome.ts"], target: "browser", format: "iife", minify: true }) : undefined;
if (adapter && !adapter.success) { for (const l of adapter.logs) console.error(l); process.exit(1); }
const front = adapter ? await adapter.outputs[0]!.text() : "";

// background and the workers are ES modules (onnxruntime-web loads its wasm glue with import()); content
// scripts must be classic
const bg = await Bun.build({ entrypoints: ["src/background.ts", "src/detector-worker.ts", "src/inpaint-worker.ts", "src/charspot-worker.ts", "src/ort-loader.ts", ...(chrome ? ["src/chrome-worker.ts"] : [])], outdir: out, target: "browser", format: "esm", minify: true, define });
if (chrome && bg.success) await Bun.write(`${out}/background.js`, front + await Bun.file(`${out}/background.js`).text()); // not a banner: the workers of this build have no `chrome`
const options = await Bun.build({ entrypoints: ["src/options.ts"], outdir: out, target: "browser", format: "iife", minify: true, define, banner: front });
// background.ts may put the content script into a page that already has it: the second copy does nothing
const content = await Bun.build({ entrypoints: ["src/content.ts"], outdir: out, target: "browser", format: "iife", minify: true, define, banner: `if(!globalThis.sakuraTranslator){globalThis.sakuraTranslator=true;${front}`, footer: "}" });
// page world: widens positive-bottom IntersectionObserver margins on sites the user switched on (see src/ahead.ts)
const ahead = await Bun.build({ entrypoints: ["src/ahead.ts"], outdir: out, target: "browser", format: "iife", minify: true });
for (const r of [bg, options, content, ahead]) if (!r.success) { for (const l of r.logs) console.error(l); process.exit(1); }

// Text detector (ogkalu, Apache-2.0) and on-device OCR (PP-OCRv5 mobile ONNX exports of RapidOCR's own release, Apache-2.0; the Chinese and Japanese
// dictionary is PP-OCRv6's, its model is committed, see below): fetched once into models/ (gitignored),
// each from a pinned revision and checked against a pinned hash
const RAPID = "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0", ONNX = `${RAPID}/onnx/PP-OCRv5`, DICT = `${RAPID}/paddle/PP-OCRv5/rec`, DICT6 = `${RAPID}/paddle/PP-OCRv6/rec`;
const modelFiles: [file: string, url: string, sha256: string][] = [
  ["detector.onnx", "https://huggingface.co/ogkalu/comic-text-and-bubble-detector/resolve/16e8a622f91fabc6b5b65c96d32d1183f8843546/detector-v4-s_int8.onnx", "5fe9e4f576e49d4e7e8b0e029d6d3cdc252abd4694113e1cae120e62c931ea79"],
  ["ocr/det.onnx", `${ONNX}/det/ch_PP-OCRv5_det_mobile.onnx`, "4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae"],
  ["ocr/rec-latin.onnx", `${ONNX}/rec/latin_PP-OCRv5_rec_mobile.onnx`, "b20bd37c168a570f583afbc8cd7925603890efbcdc000a59e22c269d160b5f5a"],
  ["ocr/dict-latin.txt", `${DICT}/latin_PP-OCRv5_rec_mobile/ppocrv5_latin_dict.txt`, "3c0a8a79b612653c25f765271714f71281e4e955962c153e272b7b8c1d2b13ff"],
  // the dictionary of the Chinese and Japanese recognizer (below): simplified, traditional and kana
  ["ocr/dict-cjk.txt", `${DICT6}/PP-OCRv6_rec_small/ppocrv6_dict.txt`, "b5f2bfe2bdd9448429e3e82b51c789775d9b42f2403d082b00662eb77e401c5d"],
];
await mkdir("models/ocr", { recursive: true });
await mkdir(`${out}/ocr`, { recursive: true });
for (const [file, url, sha] of modelFiles) {
  const local = `models/${file}`;
  const sum = (bytes: ArrayBuffer | Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  // a file fetched for an earlier pin is fetched again; only a fresh download with another hash is an error
  if (!(await exists(local)) || sum(await Bun.file(local).arrayBuffer()) !== sha) {
    const r = await fetch(url, { signal: AbortSignal.timeout(120_000) }); // a stalled download fails instead of hanging the build
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    const bytes = new Uint8Array(await r.arrayBuffer()); // read whole first: writing the Response stream straight to disk stalled at times
    const got = sum(bytes);
    if (got !== sha) throw new Error(`${url}: sha256 ${got}, expected ${sha}`);
    await Bun.write(local, bytes);
  }
  await cp(local, file === "detector.onnx" ? `${out}/models/${file}` : `${out}/${file}`);
}
// the Chinese and Japanese recognizer (PP-OCRv6 small, Apache-2.0, weights converted to 16-bit: licenses/OCR-NOTICE.txt): the committed file and its SHA-256, the only
// place a new version is named. It is also copied to models/ocr/, where the tests and the regression harness read every OCR model
const cjk = "models/rec-cjk.onnx", cjkSha = "44433ae701cf5406a5208080c653a3f6f6b522b093f03af61f545dbec8772b75";
const cjkGot = new Bun.CryptoHasher("sha256").update(await Bun.file(cjk).arrayBuffer()).digest("hex");
if (cjkGot !== cjkSha) throw new Error(`${cjk}: sha256 ${cjkGot}, expected ${cjkSha}`);
await cp(cjk, "models/ocr/rec-cjk.onnx");
await cp(cjk, `${out}/ocr/rec-cjk.onnx`);
// the eraser (LaMa-manga pruned for this extension, src/eraser.ts): the committed file and its SHA-256, the only place a new version is named
const eraser = "models/eraser.onnx", eraserSha = "de67e66b529a9d899f4b39ea82791a23f77c9717c1aa569cceae86c8fd038a79";
const eraserGot = new Bun.CryptoHasher("sha256").update(await Bun.file(eraser).arrayBuffer()).digest("hex");
if (eraserGot !== eraserSha) throw new Error(`${eraser}: sha256 ${eraserGot}, expected ${eraserSha}`);
await mkdir(`${out}/inpaint`, { recursive: true });
await cp(eraser, `${out}/inpaint/eraser.onnx`);
// the Korean reader (our own, src/spotter.ts): the net and the alphabet it was trained with, the committed files of one version and their SHA-256
for (const [file, sha] of [["spotter.onnx", "72bf0942dcfffd3083fa81ed6b17474c3e17f5e7f2708652e6c025ae66349bba"], ["spotter.txt", "6d998f3fd9fc3369b202866fb5f766a2025c444a7a12c67ae6751310fa804f0a"]] as const) {
  const got = new Bun.CryptoHasher("sha256").update(await Bun.file(`models/${file}`).arrayBuffer()).digest("hex");
  if (got !== sha) throw new Error(`models/${file}: sha256 ${got}, expected ${sha}`);
  for (const to of ["models/ocr", `${out}/ocr`]) await cp(`models/${file}`, `${to}/${file}`); // models/ocr/ is the reader's directory in tests and fixtures
}
// which pixels are lettering (our own, src/seg.ts): the committed file and its SHA-256, the only place a new version is named
const glyph = "models/glyph-net.onnx", glyphSha = "9743d0c3eba6019294713bcabc97a55c2a293b75b1d60f172114e6c5dd3d6411";
const glyphGot = new Bun.CryptoHasher("sha256").update(await Bun.file(glyph).arrayBuffer()).digest("hex");
if (glyphGot !== glyphSha) throw new Error(`${glyph}: sha256 ${glyphGot}, expected ${glyphSha}`);
await cp(glyph, `${out}/inpaint/glyph.onnx`);
// the balloon shape net (our own, src/bubble-net.ts): the committed file and its SHA-256, the only place a new version is named
const bubble = "models/bubble-net.onnx", bubbleSha = "4c91ab686e5bda5a776541fe95d4a0e2501a2715d688cf7b74901156b939b417";
const bubbleGot = new Bun.CryptoHasher("sha256").update(await Bun.file(bubble).arrayBuffer()).digest("hex");
if (bubbleGot !== bubbleSha) throw new Error(`${bubble}: sha256 ${bubbleGot}, expected ${bubbleSha}`);
await cp(bubble, `${out}/${bubble}`);
// the panel net (our own, src/panel-net.ts): the committed file and its SHA-256, the only place a new version is named
const panel = "models/panel-net.onnx", panelSha = "af19624d37683e330b7dc0436c5282fc192f47df03358312c426098ae3ed2649";
const panelGot = new Bun.CryptoHasher("sha256").update(await Bun.file(panel).arrayBuffer()).digest("hex");
if (panelGot !== panelSha) throw new Error(`${panel}: sha256 ${panelGot}, expected ${panelSha}`);
await cp(panel, `${out}/${panel}`);
// Japanese OCR (CharSpot small, fine-tuned by us, src/charspot.ts) and its vocabulary: the committed files and their SHA-256, the only place a new version is named
for (const [file, sha] of [["models/charspot.onnx", "936ac8275ca664da1d307e76e40f37311de2d0c103046f3e1833de6f885a4d36"], ["models/charspot-vocab.json", "9f72fc7852b1432bcb61b3b94b2e4cd8abef52b01e9051550a6a3070e2b314d5"]] as const) {
  const got = new Bun.CryptoHasher("sha256").update(await Bun.file(file).arrayBuffer()).digest("hex");
  if (got !== sha) throw new Error(`${file}: sha256 ${got}, expected ${sha}`);
  await cp(file, `${out}/${file}`);
}
for (const f of ["ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]) await cp(`node_modules/onnxruntime-web/dist/${f}`, `${out}/ort/${f}`);

await mkdir(`${out}/fonts`, { recursive: true });
await mkdir(`${out}/licenses`, { recursive: true });
// every bundled face is SIL OFL; other fonts are imported by the user in the options page and kept in storage
for (const { file } of Object.values(FACES)) await cp(`fonts/${file}`, `${out}/fonts/${file}`);
await cp("fonts/ComicNeue-OFL.txt", `${out}/fonts/ComicNeue-OFL.txt`);
await cp("fonts/Nunito-Latin.woff2", `${out}/fonts/Nunito-Latin.woff2`); // the options page's own face
for (const f of ["ERASE-MODELS-NOTICE.txt", "LAMA-APACHE-2.0.txt", "BUBBLE-NET-NOTICE.txt", "PANEL-NET-NOTICE.txt", "SPOTTER-NOTICE.txt", "CHARSPOT-NOTICE.txt", "CHARSPOT-APACHE-2.0.txt", "OCR-NOTICE.txt", "BubblegumSans-OFL.txt", "Boogaloo-OFL.txt", "PatrickHand-OFL.txt", "Nunito-OFL.txt", "Grandstander-OFL.txt", "ShantellSans-OFL.txt", "Almendra-OFL.txt", "CourierPrime-OFL.txt"]) await cp(`licenses/${f}`, `${out}/licenses/${f}`);
if (chrome) {
  const { browser_specific_settings: _, browser_action, content_security_policy, web_accessible_resources: resources, permissions, ...same } = await Bun.file("manifest.json").json();
  await Bun.write(`${out}/manifest.json`, JSON.stringify({
    ...same, manifest_version: 3, minimum_chrome_version: "140", // Uint8Array.fromBase64
    permissions: [...permissions.filter((p: string) => p !== "<all_urls>"), "scripting", "offscreen"], host_permissions: ["<all_urls>"],
    background: { service_worker: "chrome-worker.js", type: "module" }, action: browser_action, content_security_policy: { extension_pages: content_security_policy },
    web_accessible_resources: [{ resources, matches: ["<all_urls>"], use_dynamic_url: true }], // a fixed address would let any site see that the extension is installed
  }, null, 2));
  await Bun.write(`${out}/offscreen.html`, '<!doctype html><meta charset="utf-8"><script type="module" src="background.js"></script>\n');
} else await cp("manifest.json", `${out}/manifest.json`);
await cp("LICENSE", `${out}/LICENSE`);
await cp("src/options.html", `${out}/options.html`);
await cp("src/options.html", `${out}/popup.html`); // the toolbar popup: the same page, options.ts shows only the quick settings there
await cp("icons", `${out}/icons`, { recursive: true });

// a plain zip with manifest.json at the root (python's zipfile: no `zip` binary here)
const packed = chrome ? "sakura-translator-chrome.zip" : "sakura-translator.xpi";
const entries = (await Array.fromAsync(new Bun.Glob("*").scan({ cwd: out, onlyFiles: false }))).sort();
const zip = Bun.spawnSync(["python3", "-m", "zipfile", "-c", `../${packed}`, ...entries], { cwd: out });
console.log(zip.exitCode === 0 ? `built ${out}/ and ${packed}` : `built ${out}/ (zip failed: ${zip.stderr.toString().trim()})`);
