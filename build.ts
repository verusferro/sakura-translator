// Build the extension into dist/ and pack dist/manhwa-translator.xpi.
// BAKE_KEYS=1 bun build.ts → embeds your .env keys (OR_KEY, CLINE) as defaults. Personal builds only: anyone
// with the .xpi can read them, and `web-ext sign` uploads it to Mozilla.
import { cp, mkdir, rm, exists } from "node:fs/promises";

const out = "dist";
await rm(out, { recursive: true, force: true });
await mkdir(`${out}/ort`, { recursive: true });

const baked = process.env.BAKE_KEYS === "1" ? { orKey: process.env.OR_KEY ?? "", clineKey: process.env.CLINE ?? "" } : { orKey: "", clineKey: "" };
if (process.env.BAKE_KEYS === "1") console.log(`baking keys: OR ${baked.orKey ? "yes" : "MISSING"}, Cline ${baked.clineKey ? "yes" : "missing"}`);
const define = { __BAKED_KEYS__: JSON.stringify(baked) };

// background is an ES module page (onnxruntime-web loads its wasm glue with import()); content scripts must be classic
const bg = await Bun.build({ entrypoints: ["src/background.ts"], outdir: out, target: "browser", format: "esm", minify: true, define });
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
for (const f of ["ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]) await cp(`node_modules/onnxruntime-web/dist/${f}`, `${out}/ort/${f}`);

await mkdir(`${out}/fonts`, { recursive: true });
await cp("fonts/ComicNeue-Bold.woff2", `${out}/fonts/ComicNeue-Bold.woff2`);
if (await exists("fonts/WildWords-Roman.ttf")) await cp("fonts/WildWords-Roman.ttf", `${out}/fonts/WildWords-Roman.ttf`);
await cp("manifest.json", `${out}/manifest.json`);
await cp("src/options.html", `${out}/options.html`);

// .xpi is a plain zip with manifest.json at the root (python's zipfile: no `zip` binary here)
const entries = (await Array.fromAsync(new Bun.Glob("*").scan({ cwd: out, onlyFiles: false }))).sort();
const zip = Bun.spawnSync(["python3", "-m", "zipfile", "-c", "../manhwa-translator.xpi", ...entries], { cwd: out });
console.log(zip.exitCode === 0 ? "built dist/ and manhwa-translator.xpi" : `built dist/ (zip failed: ${zip.stderr.toString().trim()})`);
