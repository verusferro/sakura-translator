import "./ext";
import { DEFAULTS } from "./settings";

const fields = ["orKey", "clineKey", "reader", "translator"] as const;
const input = (id: string) => document.getElementById(id) as HTMLInputElement;

browser.storage.local.get("settings").then(({ settings }) => {
  const s = { ...DEFAULTS, caps: false, ...(settings as object | undefined) };
  for (const f of fields) input(f).value = s[f];
  input("caps").checked = s.caps;
});
document.getElementById("save")!.onclick = async () => {
  const settings: Record<string, string | boolean> = { caps: input("caps").checked };
  for (const f of fields) settings[f] = input(f).value.trim();
  await browser.storage.local.set({ settings });
  document.getElementById("msg")!.textContent = "Saved. Reload the reader page.";
};
