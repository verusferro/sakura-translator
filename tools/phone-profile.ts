#!/usr/bin/env bun
// Capture a Firefox profile (Gecko Profiler: per-thread CPU, JS and the extension's own UserTiming spans) of one page translation
// on a phone, over Wi-Fi adb, and print a per-thread summary and the translator's stage timeline.
//
//   bun tools/phone-profile.ts [--url=<page to open in the phone's Firefox>] [--seconds=20] [--package=org.mozilla.firefox]
//        [--device=<ip:port>] [--port=6000] [--out=fixtures/out/phone] [--interval=1] [--entries=16000000]
//        [--features=js,cpu,processcpu,responsiveness] [--threads=GeckoMain,DOM Worker,Compositor,Renderer] [--no-adb]
//   bun tools/phone-profile.ts --summary=<profile.json.gz>      (re-print the summary of a saved profile)
//   bun tools/phone-profile.ts --help | --self-test
//
// ONE-TIME SETUP (phone: Android 11 or newer, PC and phone on the same Wi-Fi; from WSL2 only outgoing connections are needed)
//  1. Phone: Settings > About phone > Software information > tap "Build number" 7 times (Developer options appear).
//  2. Phone: Settings > Developer options > turn on "Wireless debugging" (allow it on this network) and open it.
//  3. Tap "Pair device with pairing code": it shows IP:PAIRPORT and a 6-digit code.
//  4. PC: `adb pair <IP>:<PAIRPORT>` and type the code. (Do not use `adb mdns` or auto-discovery in WSL2: multicast does not cross
//     its NAT. Always give IP:port.)
//  5. Back on the Wireless debugging screen note "IP address & Port" (a different port from step 3) and run
//     `adb connect <IP>:<PORT>`; `adb devices` must list it as "device". With several devices pass --device=<IP>:<PORT>.
//     If only a LAN host can reach the phone, pair/connect on that host and tunnel the adb server securely:
//       ssh -N -L 5038:127.0.0.1:5037 -L 6000:127.0.0.1:6000 user@LAN_HOST
//     Run `adb start-server` on LAN_HOST first. Then prefix the script command with
//     ADB_SERVER_SOCKET=tcp:127.0.0.1:5038 (use --port=6000). adb forward binds on LAN_HOST, hence the second tunnel.
//     No public adb listener is needed; pairing/connect and Firefox's socket stay on the phone's LAN.
//     Do not assume Android's wireless adbd listens on a Tailscale address; use the reachable LAN host.
//     For Tailscale, LAN_HOST above is the Tailscale hostname/IP of a trusted computer on the phone's Wi-Fi LAN
//     (with SSH enabled), not the phone itself. Pair/connect there against the phone's Wi-Fi IP and current ports.
//  6. Firefox on the phone: Settings > Remote debugging via USB > on (also needed over Wi-Fi: it opens the debugger socket).
//  7. Keep Firefox in the foreground and the phone awake (Stay awake only works while charging).
//     Do not force-stop Firefox immediately before capture: its debugger socket must already exist.
//     The abstract socket is usually @/org.mozilla.firefox/firefox-debugger-socket; adb's target is
//     localabstract:/org.mozilla.firefox/firefox-debugger-socket (remove only @, NOT the leading slash).
//     The script discovers the exact name from /proc/net/unix and refuses a different package's socket.
//  8. Desktop Firefox: open about:debugging#/setup > Enable USB Devices. A phone connected to the same adb server
//     appears in the sidebar: select it, accept any phone prompt, then Inspect the translator extension or page.
//     If desktop Firefox is on Windows but adb is in WSL, use Windows adb for pairing/connect too; the adb servers differ.
//     Alternatively forward the socket with `adb forward tcp:6000 localabstract:/org.mozilla.firefox/firefox-debugger-socket`,
//     then about:debugging#/setup > Network Location > localhost:6000 > Add, and Connect in the sidebar.
//     Use the discovered socket if your package differs (Nightly is org.mozilla.fenix). Do not connect DevTools to the
//     same forwarded port while the capture script is using it.
//
// MEASURING ONE TRANSLATION
//  - Open the chapter page in the phone's Firefox and let the translator be enabled for the site, but do not scroll to the
//    image yet (or use a fresh tab). This measures an already-running browser, not cold browser startup.
//  - Run `bun tools/phone-profile.ts --device=<IP>:<PORT> --url='https://example.com/chapter' --seconds=25`.
//    Quote the URL in your shell. The wireless connection port may change; reconnect and update --device if needed.
//    It forwards the debugger socket, starts the profiler,
//    opens the URL in the phone's Firefox, waits, stops, downloads the profile and prints the summary. Without --url it
//    starts the profiler and waits for Enter; explicitly pass --seconds=N for a timed capture without opening a URL.
//  - Desktop transport check: launch Firefox with --start-debugger-server 6000, remote debugging enabled and
//    devtools.debugger.prompt-connection=false in a disposable profile, then run --no-adb --seconds=3.
//    --no-adb never invokes adb; open the page in that browser yourself (do not pass --url).
//  - Open the saved .json.gz at https://profiler.firefox.com ("Load a profile from file"): the "DOM Worker" tracks are the
//    detector/OCR/inpainting workers, their "boot", "warm", "detect", "ocr:<lang>" and "inpaint" UserTiming spans are in the
//    Marker Chart, the CPU graph shows whether the workers really ran in parallel on the phone's cores.
import { gunzipSync } from "node:zlib";
import { mkdirSync } from "node:fs";
import { strict as assert } from "node:assert";

const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const flag = (k: string) => argv.includes(`--${k}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- summary of a Gecko profile (also used on a saved one) -----------------------------------------------------------
type Table = { schema: Record<string, number>; data: unknown[][] };
type Thread = { name?: string; processName?: string; processType?: string; pid?: string | number; tid?: string | number; samples?: Table; markers?: Table; stringTable?: string[]; stringArray?: string[]; registerTime?: number };
type Profile = { meta?: { startTime?: number; profilingStartTime?: number; interval?: number; sampleUnits?: { threadCPUDelta?: string } }; threads?: Thread[]; processes?: Profile[] };
const walk = (p: Profile, base = p.meta?.startTime ?? 0): { thread: Thread; offset: number; cpuUnit: string }[] => [
  ...(p.threads ?? []).map((thread) => ({ thread, offset: (p.meta?.startTime ?? base) - base, cpuUnit: p.meta?.sampleUnits?.threadCPUDelta ?? "µs" })),
  ...(p.processes ?? []).flatMap((child) => walk(child, base)),
];

export function summarize(p: Profile): string {
  const out: string[] = [];
  const t0 = p.meta?.profilingStartTime ?? 0;
  const rows: [string, number, number, number, string][] = [], spans: [number, string, string, number][] = [];
  for (const { thread: th, offset, cpuUnit } of walk(p)) {
    const label = `${th.name ?? "?"} (${th.processType ?? th.processName ?? "?"} ${th.pid ?? ""}/${th.tid ?? ""})`;
    const s = th.samples, strings = th.stringTable ?? th.stringArray ?? [];
    if (s && s.data.length) {
      const time = s.schema.time!, cpu = s.schema.threadCPUDelta;
      const first = s.data[0]![time] as number, last = s.data.at(-1)![time] as number;
      const cpuScale = cpuUnit === "ns" ? 1e6 : cpuUnit === "µs" || cpuUnit === "us" ? 1000 : cpuUnit === "ms" ? 1 : NaN;
      const busy = cpu === undefined ? NaN : s.data.reduce((a, r) => a + ((r[cpu] as number | null) ?? 0), 0) / cpuScale;
      rows.push([label, s.data.length, first + offset, last + offset, Number.isNaN(busy) ? "-" : `${busy.toFixed(0)} ms CPU`]);
    }
    const m = th.markers;
    if (m) for (const r of m.data) {
      const d = r[m.schema.data!] as { type?: string; name?: string; entryType?: string } | null;
      if (d?.type !== "UserTiming" || d.entryType !== "measure") continue;
      const start = r[m.schema.startTime!] as number, end = r[m.schema.endTime!] as number | null;
      spans.push([start + offset, th.name ?? "?", String(d.name ?? strings[r[m.schema.name!] as number] ?? ""), (end ?? start) - start]);
    }
  }
  out.push("threads (samples, first..last sample ms from recording start, CPU):");
  for (const [l, n, a, b, c] of rows.sort((x, y) => y[1] - x[1])) out.push(`  ${l.padEnd(52)} ${String(n).padStart(7)}  ${(a - t0).toFixed(0).padStart(7)}..${(b - t0).toFixed(0).padEnd(7)} ${c}`);
  out.push("", `UserTiming spans (${spans.length}): start ms from recording start, thread, name, duration`);
  for (const [st, th, name, d] of spans.sort((x, y) => x[0] - y[0])) out.push(`  ${(st - t0).toFixed(0).padStart(7)}  ${th.padEnd(14)} ${name.padEnd(18)} ${d.toFixed(0).padStart(6)} ms`);
  return out.join("\n");
}

// ---- Remote Debugging Protocol over TCP: "<n>:<json>" and "bulk <actor> <type> <n>:<bytes>" packets ----------------------
type Json = Record<string, unknown>;
type Packet = { json?: Json; bulk?: { actor: string; type: string; data: Buffer } };
async function connect(host: string, port: number) {
  let chunks: Buffer[] = [], size = 0, need = 0;
  const queue: Packet[] = [];
  let wake: (() => void) | undefined, closed = false;
  const drain = () => {
    if (size < need) return; // wait for the rest of a big packet before copying anything
    let buf = Buffer.concat(chunks);
    for (;;) {
      const colon = buf.indexOf(58);
      if (colon < 0) break;
      const head = buf.toString("utf8", 0, colon), bulk = /^bulk (\S+) (\S+) (\d+)$/.exec(head), len = Number(bulk ? bulk[3] : head);
      if (!Number.isSafeInteger(len) || len < 0) throw new Error(`bad RDP header: ${head.slice(0, 40)}`);
      const total = colon + 1 + len;
      if (buf.length < total) { need = total; break; }
      need = 0;
      const body = buf.subarray(colon + 1, total);
      queue.push(bulk ? { bulk: { actor: bulk[1]!, type: bulk[2]!, data: Buffer.from(body) } } : { json: JSON.parse(body.toString("utf8")) as Json });
      buf = buf.subarray(total);
    }
    chunks = [buf]; size = buf.length;
    wake?.();
  };
  const sock = await Bun.connect({
    hostname: host, port,
    socket: {
      data(_s, d) { chunks.push(Buffer.from(d)); size += d.length; drain(); },
      close() { closed = true; wake?.(); },
      error(_s, e) { console.error("socket error", e); closed = true; wake?.(); },
    },
  });
  const next = async (): Promise<Packet> => {
    while (!queue.length) {
      if (closed) throw new Error("debugger connection closed (is Remote debugging via USB on, and Firefox running?)");
      await new Promise<void>((r) => { wake = r; });
    }
    return queue.shift()!;
  };
  /** One request to `to`; resolves with its reply (events and other actors' packets are skipped). */
  const request = async (to: string, type: string, params: Json = {}): Promise<Json> => {
    const body = JSON.stringify({ to, type, ...params });
    sock.write(`${Buffer.byteLength(body)}:${body}`);
    for (;;) {
      const p = await next();
      if (p.json?.from !== to || (typeof p.json.type === "string" && p.json.type.startsWith("profiler-"))) continue;
      if (typeof p.json.error === "string") throw new Error(`${type}: ${p.json.error} ${p.json.message ?? ""}`);
      return p.json;
    }
  };
  /** A request answered by a bulk packet (the profile). */
  const bulk = async (to: string, type: string, params: Json): Promise<Buffer> => {
    const body = JSON.stringify({ to, type, ...params });
    sock.write(`${Buffer.byteLength(body)}:${body}`);
    for (;;) {
      const p = await next();
      if (p.bulk?.actor === to) return p.bulk.data;
      if (p.json?.from === to && typeof p.json.error === "string") throw new Error(`${type}: ${p.json.error} ${p.json.message ?? ""}`);
    }
  };
  return { next, request, bulk, close: () => sock.end() };
}

// ---- adb: forward Firefox's debugger socket ---------------------------------------------------------------------------
async function forward(pkg: string, port: number, serial?: string): Promise<void> {
  const adb = async (...a: string[]) => {
    const p = Bun.spawn([process.env.ADB ?? "adb", ...(serial ? ["-s", serial] : []), ...a], { stdout: "pipe", stderr: "pipe" });
    const [o, e, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code) throw new Error(`adb ${a.join(" ")}: ${e.trim() || o.trim()}`);
    return o;
  };
  const devices = (await adb("devices")).split("\n").slice(1).filter((l) => /\tdevice$/.test(l));
  if (!devices.length) throw new Error("no adb device: pair and `adb connect <ip>:<port>` first (see the header of this file)");
  if (!serial && devices.length > 1) throw new Error("several adb devices: select one with --device=<serial>");
  const unix = await adb("shell", "cat", "/proc/net/unix");
  const names = unix.split("\n").map((l) => l.trim().split(/\s+/).at(-1) ?? "").filter((n) => n.endsWith("firefox-debugger-socket"));
  const found = names.find((n) => n === `@/${pkg}/firefox-debugger-socket` || n === `@${pkg}/firefox-debugger-socket` || n.includes(`/${pkg}/`));
  if (!found) throw new Error(`no debugger socket for ${pkg}: launch Firefox and enable Settings > Remote debugging via USB. Found: ${names.join(", ") || "(none)"}`);
  const target = found.startsWith("@") ? `localabstract:${found.slice(1)}` : `localfilesystem:${found}`;
  console.log(`socket: ${found} -> ${target}`);
  await adb("forward", `tcp:${port}`, target);
}

// ---- main ----------------------------------------------------------------------------------------------------------------
if (flag("help") || flag("h")) {
  console.log((await Bun.file(import.meta.path).text()).split("\n").slice(1).join("\n").split("\nimport ")[0]!.replace(/^\/\/ ?/gm, ""));
  process.exit(0);
}
if (flag("self-test")) {
  const result = summarize({
    meta: { startTime: 1700000000000, profilingStartTime: 100 },
    processes: [{
      meta: { startTime: 1700000000050, sampleUnits: { threadCPUDelta: "ns" } },
      threads: [{
        name: "worker",
        samples: { schema: { time: 0, threadCPUDelta: 1 }, data: [[60, 2000000], [80, 3000000]] },
        markers: { schema: { startTime: 0, endTime: 1, data: 2 }, data: [[65, 75, { type: "UserTiming", entryType: "measure", name: "ocr" }]] },
      }],
    }],
  });
  assert.match(result, /10\.\.30\s+5 ms CPU/);
  assert.match(result, /15\s+worker\s+ocr\s+10 ms/);
  assert.doesNotMatch(result, /1700000000/);
  console.log("summary self-test passed (process clocks, recording origin, ns CPU, UserTiming)");
  process.exit(0);
}
const summaryOnly = arg("summary");
if (summaryOnly) {
  console.log(summarize(JSON.parse(gunzipSync(await Bun.file(summaryOnly).bytes()).toString()) as Profile));
  process.exit(0);
}
const pkg = arg("package", "org.mozilla.firefox")!, port = Number(arg("port", "6000")), serial = arg("device"), url = arg("url"), seconds = Number(arg("seconds", "20"));
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be an integer from 1 to 65535");
if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--seconds must be positive");
if (flag("no-adb") && url) throw new Error("--url launches Android Firefox using adb; with --no-adb open the page yourself and use --seconds");
if (!flag("no-adb")) await forward(pkg, port, serial);
const rdp = await connect("127.0.0.1", port);
try {
await rdp.next(); // root's greeting
const root = await rdp.request("root", "getRoot");
const perf = root.perfActor;
if (typeof perf !== "string") throw new Error(`this Firefox has no perf actor (getRoot keys: ${Object.keys(root).join(", ")})`);
if (!(await rdp.request(perf, "isSupportedPlatform")).value) throw new Error("this Firefox build has no Gecko Profiler");
if ((await rdp.request(perf, "isActive")).value) throw new Error("profiler already running; stop/save that recording before starting this capture");
const supported = (await rdp.request(perf, "getSupportedFeatures")).value as string[];
const features = (arg("features", "js,cpu,processcpu,responsiveness")!.split(",")).filter((f) => supported.includes(f));
const threads = arg("threads", "GeckoMain,DOM Worker,Compositor,Renderer")!.split(",");
const entries = Number(arg("entries", "16000000")), interval = Number(arg("interval", "1"));
if (!Number.isSafeInteger(entries) || entries <= 0 || !Number.isFinite(interval) || interval <= 0) throw new Error("--entries must be a positive integer and --interval must be positive");
const started = await rdp.request(perf, "startProfiler", { entries, interval, features, threads });
if (!started.value) throw new Error("startProfiler refused (a profile is already being recorded on the phone?)");
console.log(`profiler running (features ${features.join("+")}; threads ${threads.join("+")})`);
if (url) {
  const adbBin = process.env.ADB ?? "adb";
  // adb shell joins its arguments into a shell command; preserve URL query strings and apostrophes.
  const r = Bun.spawnSync([adbBin, ...(serial ? ["-s", serial] : []), "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", `'${url.replace(/'/g, "'\\''")}'`, "-p", `'${pkg.replace(/'/g, "'\\''")}'`]);
  if (r.exitCode) throw new Error(`could not open the page: ${r.stderr.toString().trim()}`);
  console.log(`opened ${url}`);
}
if (url || arg("seconds") !== undefined) {
  console.log(`recording ${seconds} s`);
  await sleep(seconds * 1000);
} else {
  console.log("trigger the page translation on the phone, wait for the English to appear, then press Enter here");
  for await (const _ of console) break;
}
const handle = (await rdp.request(perf, "startCaptureAndStopProfiler")).value as number;
const gz = await rdp.bulk(perf, "getPreviouslyCapturedProfileDataBulk", { handle });
const dir = arg("out", "fixtures/out/phone")!;
mkdirSync(dir, { recursive: true });
const file = `${dir}/profile-${new Date().toISOString().replace(/[:.]/g, "-")}.json.gz`;
await Bun.write(file, gz);
console.log(`saved ${file} (${(gz.length / 1048576).toFixed(1)} MB). Open it at https://profiler.firefox.com > Load a profile from file\n`);
console.log(summarize(JSON.parse(gunzipSync(gz).toString()) as Profile));
} finally {
  rdp.close();
}
process.exit(0);
