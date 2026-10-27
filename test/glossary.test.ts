import { expect, test } from "bun:test";
import { applyEdit, cleanEntries, glossaryKey, isGlossaryKey, isPinned, LIMITS, mergeGlossary, pinnedFixes, renameAll, renameWord, respellUnit, spellingOf, type Glossary } from "../src/glossary";

const g = (glossary: Record<string, string>, pinned: Glossary["pinned"] = {}): Glossary => ({ glossary, pinned });

test("the glossary row has its own key: not versioned and not per model", () => {
  expect(glossaryKey("https://site.test/series/1")).toBe("gloss:https://site.test/series/1");
  expect(isGlossaryKey("gloss:https://site.test/series/1")).toBe(true);
  for (const k of ["ctx46:[\"m\"]:https://site.test/s", "tl46:x:y", "settings", "glossary", "xgloss:a"]) expect(isGlossaryKey(k)).toBe(false);
});

test("pinned entries survive the model's glossary_add and a deleted term is never added back", () => {
  const ctx = { glossary: { 田: "Tana; female", 山: "Yama" } as Record<string, string>, pinned: { 田: "Tana; female", 川: null } as Glossary["pinned"] };
  mergeGlossary(ctx, { 田: "Ta Na", 山: "Mountain", 川: "River", 海: "Sea" });
  expect(ctx.glossary).toEqual({ 田: "Tana; female", 山: "Mountain", 海: "Sea" }); // 山 was not pinned: the model may still refine it
  expect(isPinned(ctx.pinned, "川")).toBe(true);
  expect(isPinned(ctx.pinned, "山")).toBe(false);
  expect(isPinned(undefined, "田")).toBe(false);
  mergeGlossary({ glossary: {} }, { a: "b" }); // a context without pins merges everything
});

test("saving the edited list pins changes and additions, tombstones deletions and reports the spelling changes", () => {
  const gl = g({ 田: "Ta Na; female", 山: "Yama", 川: "Kawa" });
  const renames = applyEdit(gl, [["田", "Tana; female"], ["山", "Yama"], ["新", "Shin"]]);
  expect(gl.glossary).toEqual({ 田: "Tana; female", 山: "Yama", 新: "Shin" });
  expect(gl.pinned).toEqual({ 田: "Tana; female", 新: "Shin", 川: null }); // 山 untouched: not pinned
  expect(renames).toEqual([["Ta Na", "Tana"], ["新", "Shin"]]); // a new row is also a fix for English text of that name
  // re-adding a deleted term lifts its tombstone, and an edit that only changes the notes after ";" renames nothing
  expect(applyEdit(gl, [["田", "Tana; she/her"], ["川", "Kawa"]])).toEqual([["川", "Kawa"]]);
  expect(gl.pinned["川"]).toBe("Kawa");
  expect(gl.pinned["山"]).toBeNull();
  expect(spellingOf(" Tana ; female")).toBe("Tana");
});

test("validation of the list a page sends: shape, caps, control characters, repeats", () => {
  expect(cleanEntries([{ src: " 田 ", en: " Tana " }])).toEqual({ entries: [["田", "Tana"]] });
  expect(cleanEntries([])).toEqual({ entries: [] });
  const bad: unknown[] = [undefined, "x", {}, [null], [{ src: "a" }], [{ src: 1, en: "b" }], [{ src: "", en: "b" }], [{ src: "a", en: "  " }],
    [{ src: "a".repeat(LIMITS.term + 1), en: "b" }], [{ src: "a", en: "b".repeat(LIMITS.english + 1) }], [{ src: "a", en: "b\u0000" }], [{ src: "a\n", en: "b" }, { src: "a", en: "c" }],
    Array.from({ length: LIMITS.entries + 1 }, (_, i) => ({ src: `t${i}`, en: "e" }))];
  for (const b of bad) expect(cleanEntries(b)).toEqual({ error: expect.any(String) });
  expect(cleanEntries(Array.from({ length: LIMITS.entries }, (_, i) => ({ src: `t${i}`, en: "e" })))).toHaveProperty("entries");
});

test("a spelling is replaced only as a whole word, in any spacing, and never reads $ in the new name", () => {
  expect(renameWord("Gong Gi's here. Gong Gi!", "Gong Gi", "Gongi")).toBe("Gongi's here. Gongi!");
  expect(renameWord("Gong Gill and Big Gong Gi", "Gong Gi", "Gongi")).toBe("Gong Gill and Big Gongi");
  expect(renameWord("MyGong Gi", "Gong Gi", "Gongi")).toBe("MyGong Gi");
  expect(renameWord("Gong\n Gi", "Gong Gi", "Gongi")).toBe("Gongi");
  expect(renameWord("Mina (Gong Gi)", "Gong Gi", "$&")).toBe("Mina ($&)");
  expect(renameWord("a.b a-b", "a.b", "X")).toBe("X a-b"); // regex characters are literal
  expect(renameWord("text", "", "X")).toBe("text");
  expect(renameWord("Anna", "Ann", "X")).toBe("Anna");
  expect(renameAll("Gong Gi met Kim Ji", [["Gong Gi", "Gongi"], ["Kim Ji", "Kimji"]])).toBe("Gongi met Kimji");
});

test("a pinned wrong English spelling fixes the English: the term as typed, any case, capital kept, whole words only", () => {
  const fixes = pinnedFixes({ vegunaria: "vignaria; female", 田: "Tana", Mina: "Mina", 川: null });
  expect(fixes).toEqual([["vegunaria", "vignaria"], ["田", "Tana"]]); // Mina → Mina and the tombstone are no fixes
  expect(renameAll("Vegunaria met VEGUNARIA and vegunaria. Vegu naria Vegunarias Avegunaria", fixes)).toBe("Vignaria met Vignaria and vignaria. Vegu naria Vegunarias Avegunaria");
  expect(renameAll("Vegu naria, Vegu Naria and Vegu\n naria", [["vegu naria", "vignaria"]])).toBe("Vignaria, Vignaria and Vignaria"); // a space in the term matches any whitespace
});

test("a spelling fix reaches every English a balloon may letter: the unit's, each part's and each room's", () => {
  const room = { y0: 0, step: 4, spans: [[0, 10]] as [number, number][] };
  const u = { en: "Gong Gi waits. Gong Gi?", parts: [{ en: "Gong Gi waits.", room }], rooms: [{ en: "Gong Gi waits.", room }, { en: "Gong Gi?", room }], kind: "speech" };
  const out = respellUnit(u, [["Gong Gi", "Gongi"]]);
  expect([out.en, ...out.parts.map((p) => p.en), ...out.rooms.map((p) => p.en)]).toEqual(["Gongi waits. Gongi?", "Gongi waits.", "Gongi waits.", "Gongi?"]);
  expect(out.kind).toBe("speech");
  expect(u.parts[0]!.en).toBe("Gong Gi waits."); // the input is not changed
});
