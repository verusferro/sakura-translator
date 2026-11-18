// Build the extension into dist/ and pack dist/manhwa-translator.xpi.
// BAKE_KEYS=1 bun build.ts → embeds your .env keys (OR_KEY, CLINE) as defaults. Personal builds only: anyone
// with the .xpi can read them, and `web-ext sign` uploads it to Mozilla.
import { cp, mkdir, rm, exists } from "node:fs/promises";
import { FACES } from "./src/settings";

const out = process.env.OUT_DIR ?? "dist"; // OUT_DIR: parallel test builds; release builds use dist
await rm(out, { recursive: true, force: true });
await mkdir(`${out}/ort`, { recursive: true });

const baked = process.env.BAKE_KEYS === "1" ? { orKey: process.env.OR_KEY ?? "", clineKey: process.env.CLINE ?? "" } : { orKey: "", clineKey: "" };
if (process.env.BAKE_KEYS === "1") console.log(`baking keys: OR ${baked.orKey ? "yes" : "MISSING"}, Cline ${baked.clineKey ? "yes" : "missing"}`);
// Wild Words is commercial (Comicraft): bundled, and the default font, only in a PERSONAL_BUILD=1 build with your own copy in fonts/
const wildWords = process.env.PERSONAL_BUILD === "1" && await exists("fonts/WildWords-Roman.ttf");
const animeAce = process.env.PERSONAL_BUILD === "1" && await exists("fonts/AnimeAce-Regular.ttf");
const define = { __BAKED_KEYS__: JSON.stringify(baked), __WILD_WORDS__: JSON.stringify(wildWords), __ANIME_ACE__: JSON.stringify(animeAce) };

// background and the workers are ES modules (onnxruntime-web loads its wasm glue with import()); content
// scripts must be classic
const bg = await Bun.build({ entrypoints: ["src/background.ts", "src/detector-worker.ts", "src/inpaint-worker.ts", "src/manga-ocr-worker.ts", "src/ort-loader.ts"], outdir: out, target: "browser", format: "esm", minify: true, define });
const rest = await Bun.build({ entrypoints: ["src/content.ts", "src/options.ts"], outdir: out, target: "browser", format: "iife", minify: true, define });
for (const r of [bg, rest]) if (!r.success) { for (const l of r.logs) console.error(l); process.exit(1); }

// detector model: fetched once into models/ (gitignored)
const model = "models/detector.onnx";
if (!(await exists(model))) {
  await mkdir("models", { recursive: true });
  const r = await fetch("https://huggingface.co/ogkalu/comic-text-and-bubble-detector/resolve/main/detector-v4-s_int8.onnx");
  if (!r.ok) throw new Error(`model download: HTTP ${r.status}`);
  await Bun.write(model, r);
}
await cp(model, `${out}/models/detector.onnx`, { recursive: true });

// on-device OCR (PP-OCRv5 mobile ONNX exports from RapidOCR, Apache-2.0): fetched once into models/ocr/, pinned by hash
const OCR = "https://raw.githubusercontent.com/403323726/PP-OCRv5/master";
const ocrFiles: [string, string, string][] = [
  ["det.onnx", "det/ch_PP-OCRv5_det_mobile.onnx", "4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae"],
  ["rec-korean.onnx", "rec/korean_PP-OCRv5_rec_mobile.onnx", "cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b"],
  ["rec-latin.onnx", "rec/latin_PP-OCRv5_rec_mobile.onnx", "b20bd37c168a570f583afbc8cd7925603890efbcdc000a59e22c269d160b5f5a"],
  ["dict-korean.txt", "dict/ppocrv5_korean_dict.txt", "a88071c68c01707489baa79ebe0405b7beb5cca229f4fc94cc3ef992328802d7"],
  ["dict-latin.txt", "dict/ppocrv5_latin_dict.txt", "3c0a8a79b612653c25f765271714f71281e4e955962c153e272b7b8c1d2b13ff"],
  // Chinese and Japanese (simplified, traditional, kana): one PP-OCRv5 recognizer, its dictionary holds all of them
  ["rec-cjk.onnx", "rec/ch_PP-OCRv5_rec_mobile.onnx", "5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5"],
  ["dict-cjk.txt", "dict/ppocrv5_ch_dict.txt", "17665d27ed39f0deb82007859992d626d3105d0ee4578c120b7c72138dc04d05"],
];
await mkdir("models/ocr", { recursive: true });
await mkdir(`${out}/ocr`, { recursive: true });
for (const [name, path, sha] of ocrFiles) {
  const local = `models/ocr/${name}`;
  if (!(await exists(local))) {
    const r = await fetch(`${OCR}/${path}`);
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    await Bun.write(local, r);
  }
  const got = new Bun.CryptoHasher("sha256").update(await Bun.file(local).arrayBuffer()).digest("hex");
  if (got !== sha) throw new Error(`${local}: sha256 ${got}, expected ${sha} (delete it to re-download)`);
  await cp(local, `${out}/ocr/${name}`);
}
// on-device inpainting (AOT-GAN, manga-trained: ogkalu/aot-inpainting aot.onnx, sha256 ffd39ed8…eada, 23 MB) with the
// weights stored as fp16 (11.7 MB; ORT folds the casts away at load, so outputs differ by ≤ 2/255). models/ is gitignored
// and this file is not downloaded: make it once with `python3 tools/aot-fp16.py aot.onnx models/inpaint/aot_f16w.onnx`
// (needs onnx + numpy), then build.
const aot = "models/inpaint/aot_f16w.onnx", aotSha = "a2d1d4cd9bd96c046affc19f13d4a8258df18024fe9567226fe486ce5aa8b8f8";
if (!(await exists(aot))) throw new Error(`${aot} is missing: download https://huggingface.co/ogkalu/aot-inpainting/resolve/main/aot.onnx and run python3 tools/aot-fp16.py aot.onnx ${aot}`);
const aotGot = new Bun.CryptoHasher("sha256").update(await Bun.file(aot).arrayBuffer()).digest("hex");
if (aotGot !== aotSha) throw new Error(`${aot}: sha256 ${aotGot}, expected ${aotSha}`);
await mkdir(`${out}/inpaint`, { recursive: true });
await cp(aot, `${out}/inpaint/aot.onnx`);
for (const f of ["ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]) await cp(`node_modules/onnxruntime-web/dist/${f}`, `${out}/ort/${f}`);

await mkdir(`${out}/fonts`, { recursive: true });
await mkdir(`${out}/licenses`, { recursive: true });
// the free (OFL) faces always ship; Anime Ace (Blambot) and Wild Words (Comicraft) are commercial, so only a PERSONAL_BUILD=1 build with your own copy in fonts/ has them
for (const { file } of Object.values(FACES)) {
  const personalOnly = ["AnimeAce-Regular.ttf", "WildWords-Roman.ttf"].includes(file);
  if (personalOnly && !(process.env.PERSONAL_BUILD === "1" && await exists(`fonts/${file}`))) continue;
  await cp(`fonts/${file}`, `${out}/fonts/${file}`);
}
await cp("fonts/ComicNeue-OFL.txt", `${out}/fonts/ComicNeue-OFL.txt`);
await cp("fonts/Nunito-Latin.woff2", `${out}/fonts/Nunito-Latin.woff2`); // the options page's own face
for (const f of ["AOT-MODIFIED-MIT.txt", "LAMA-CTD-NOTICE.txt", "BubblegumSans-OFL.txt", "Boogaloo-OFL.txt", "PatrickHand-OFL.txt", "Nunito-OFL.txt"]) await cp(`licenses/${f}`, `${out}/licenses/${f}`);
await cp("manifest.json", `${out}/manifest.json`);
await cp("src/options.html", `${out}/options.html`);
await cp("icons", `${out}/icons`, { recursive: true });

// .xpi is a plain zip with manifest.json at the root (python's zipfile: no `zip` binary here)
const entries = (await Array.fromAsync(new Bun.Glob("*").scan({ cwd: out, onlyFiles: false }))).sort();
const zip = Bun.spawnSync(["python3", "-m", "zipfile", "-c", "../manhwa-translator.xpi", ...entries], { cwd: out });
console.log(zip.exitCode === 0 ? "built dist/ and manhwa-translator.xpi" : `built dist/ (zip failed: ${zip.stderr.toString().trim()})`);
