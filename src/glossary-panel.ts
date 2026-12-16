// The glossary button (in the on-page bar, content.ts) and its panel (a sibling of the bar, so the bar holds only buttons): the series' names, source term → English,
// each English editable, rows deletable, new rows addable. It reads and saves only through background messages (the series comes from the tab's URL there).
import "./ext";
import type { Rename } from "./glossary";

export const glossaryCss = `
.tl-bar [hidden]{display:none!important}
.tl-bar button.tl-round{width:34px;height:34px;padding:0;display:flex;align-items:center;justify-content:center}
.tl-bar button.tl-round svg{width:18px;height:18px;display:block}
.tl-gl[hidden]{display:none!important}
.tl-gl{position:fixed;right:10px;bottom:calc(54px + env(safe-area-inset-bottom, 0px));z-index:2147483001;width:min(420px,calc(100vw - 20px));max-height:min(70vh,520px);display:flex;flex-direction:column;box-sizing:border-box;padding:12px;border-radius:14px;background:#222;color:#fff;box-shadow:0 2px 10px #0008;font:400 14px/1.3 sans-serif;text-align:left;overflow-y:auto}
.tl-gl *{box-sizing:border-box}
.tl-gl .tl-gl-title{margin:0 0 8px;font-weight:700;font-size:15px}
.tl-gl .tl-gl-list{flex:1 1 auto;min-height:48px;overflow:auto;overscroll-behavior:contain}
.tl-gl .tl-gl-row{display:grid;grid-template-columns:1fr auto;gap:4px 6px;padding:7px 0;border-bottom:1px solid #fff3}
.tl-gl .tl-gl-term{grid-column:1/3;font-weight:600;overflow-wrap:anywhere}
.tl-gl .tl-gl-add{display:grid;grid-template-columns:1fr auto;gap:6px;margin-top:10px}
.tl-gl .tl-gl-add input:first-child{grid-column:1/-1}
.tl-gl input{width:100%;min-width:0;height:38px;margin:0;padding:4px 8px;border:1px solid #fff5;border-radius:8px;background:#111;color:#fff;font:400 16px sans-serif}
.tl-gl button{min-height:38px;margin:0;padding:6px 12px;border:0;border-radius:8px;background:#444;color:#fff;font:600 14px sans-serif;box-shadow:none;-webkit-user-select:none;user-select:none;touch-action:manipulation}
.tl-gl button.tl-primary{background:#fdb8ca;color:#4a1026}
.tl-gl .tl-gl-foot{display:flex;gap:8px;justify-content:flex-end;margin-top:12px}
.tl-gl .tl-gl-msg{margin:8px 0 0;min-height:1.3em;overflow-wrap:anywhere}
`;

type Row = { term: string; el: HTMLElement; input: HTMLInputElement };
type Reply = { entries?: [string, string][]; series?: string; renames?: Rename[]; error?: string };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...kids: (Node | string)[]) {
  const e = document.createElement(tag);
  const { class: cls, ...rest } = props;
  if (cls) e.className = cls;
  Object.assign(e, rest);
  e.append(...kids);
  return e;
}

/** A book: the dictionary icon of the round button (built with createElementNS: pages with Trusted Types forbid innerHTML). */
function bookIcon() {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const [k, v] of [["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "2"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"]] as const) svg.setAttribute(k, v);
  for (const d of ["M5 4h13a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H7a2 2 0 0 1-2-2z", "M5 18a2 2 0 0 1 2-2h12", "M9 8h6"]) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

/** `onSaved` gets the spelling changes of a save, to apply to the text already on the page. */
export function glossaryUi(onSaved: (renames: Rename[]) => void) {
  const button = el("button", { type: "button", class: "tl-round", title: "Edit glossary" });
  button.setAttribute("aria-label", "Edit glossary");
  button.setAttribute("aria-expanded", "false");
  button.append(bookIcon());

  const list = el("div", { class: "tl-gl-list" }), msg = el("p", { class: "tl-gl-msg" });
  msg.setAttribute("role", "status");
  const term = el("input", { type: "text", placeholder: "Original name or wrong English" }), english = el("input", { type: "text", placeholder: "English" });
  for (const i of [term, english]) { i.autocomplete = "off"; i.autocapitalize = "off"; i.spellcheck = false; }
  term.maxLength = 80; english.maxLength = 200;
  const add = el("button", { type: "button", textContent: "Add" }), save = el("button", { type: "button", class: "tl-primary", textContent: "Save" }), close = el("button", { type: "button", textContent: "Close" });
  const panel = el("div", { class: "tl-gl", hidden: true }, el("p", { class: "tl-gl-title", textContent: "Glossary of this series" }), list, el("div", { class: "tl-gl-add" }, term, english, add), msg, el("div", { class: "tl-gl-foot" }, close, save));
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Glossary");
  panel.tabIndex = -1; // focus target on open; an input would raise the phone keyboard
  // the page's own key and click handlers (reader hotkeys, tap to turn the page) must not see typing or taps in the panel
  for (const type of ["click", "keydown", "keyup", "keypress", "pointerdown", "mousedown", "touchstart"]) panel.addEventListener(type, (e) => e.stopPropagation());

  let rows: Row[] = [], opened = ""; // opened: the series the rows were read from (the background compares it with the tab's page on save)
  const say = (text: string, bad = false) => { msg.textContent = text; msg.style.color = bad ? "#ff8a80" : "#fff"; };
  function addRow(name: string, value: string) {
    const known = rows.find((r) => r.term === name);
    if (known) { known.input.value = value; return; }
    const input = el("input", { type: "text", value, maxLength: 200 });
    input.setAttribute("aria-label", `English for ${name}`);
    input.autocomplete = "off"; input.autocapitalize = "off"; input.spellcheck = false;
    const del = el("button", { type: "button", textContent: "×", title: `Delete ${name}` });
    del.setAttribute("aria-label", `Delete ${name}`);
    const row: Row = { term: name, input, el: el("div", { class: "tl-gl-row" }, el("span", { class: "tl-gl-term", textContent: name }), input, del) };
    del.onclick = () => { row.el.remove(); rows = rows.filter((r) => r !== row); say(rows.length ? "" : "No names left. Save to delete them all."); };
    rows.push(row);
    list.append(row.el);
  }
  function addTyped() {
    const t = term.value.trim(), e = english.value.trim();
    if (!t || !e) { say("Type the original name and its English spelling.", true); return false; }
    addRow(t, e);
    term.value = english.value = "";
    say("");
    return true;
  }
  add.onclick = () => { if (addTyped()) list.scrollTop = list.scrollHeight; };
  for (const i of [term, english]) i.onkeydown = (e) => { if (e.key === "Enter") add.click(); };

  const hide = () => { panel.hidden = true; button.setAttribute("aria-expanded", "false"); };
  close.onclick = hide;
  panel.addEventListener("keydown", (e) => { if (e.key === "Escape") { hide(); button.focus(); } });
  async function open() {
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    rows = []; opened = ""; list.replaceChildren(); say("Loading…"); // a failed read leaves no series: a save is then refused, never written over the real glossary
    try {
      const r = (await browser.runtime.sendMessage({ type: "glossary-get" })) as Reply;
      if (r.error) return say(r.error, true);
      opened = r.series ?? "";
      for (const [name, value] of r.entries ?? []) addRow(name, value);
      say(rows.length ? "" : "No names yet. They appear as pages are translated; you can also add one below.");
      panel.focus();
    } catch (e) { say(String(e), true); }
  }
  button.onclick = () => { if (panel.hidden) void open(); else hide(); };
  save.onclick = async () => {
    if ((term.value.trim() || english.value.trim()) && !addTyped()) return;
    save.disabled = true;
    say("Saving…");
    try {
      const r = (await browser.runtime.sendMessage({ type: "glossary-save", entries: rows.map((row) => ({ src: row.term, en: row.input.value })), series: opened })) as Reply;
      if (r.error) return say(r.error, true);
      onSaved(r.renames ?? []);
      hide();
    } catch (e) { say(String(e), true); } finally { save.disabled = false; }
  };
  return { button, panel, hide };
}
