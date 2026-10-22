import "./ext";
import { DEFAULTS, TRANSLATORS, siteKey } from "./settings";

const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const model = document.getElementById("translator") as HTMLSelectElement;
for (const [id, [label]] of Object.entries(TRANSLATORS)) model.add(new Option(label, id));
const enabled = input("enabled");
const error = document.getElementById("error")!;
let enabledKey: string | undefined;
let errorKey: string | undefined;

async function load() {
  // Android may not return a currentWindow. The tabs permission lets its popup read the active URL.
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0]?.url ? tabs[0] : (await browser.tabs.query({ active: true }))[0];
  if (tab?.url && /^https?:/.test(tab.url)) {
    const url = new URL(tab.url);
    enabledKey = siteKey(tab.url);
    errorKey = `error:${tab.url.split('#')[0]}`;
    document.getElementById("site")!.textContent = `On ${url.hostname} (all pages)`;
    enabled.disabled = false;
  }
  const data = await browser.storage.local.get(enabledKey ? ['settings', enabledKey, errorKey!] : ['settings']);
  const s = { ...DEFAULTS, caps: false, ...(data.settings as object | undefined) };
  input("orKey").value = s.orKey;
  input("clineKey").value = s.clineKey;
  model.value = Object.hasOwn(TRANSLATORS, s.translator) ? s.translator : DEFAULTS.translator;
  input("caps").checked = s.caps;
  if (enabledKey) { enabled.checked = data[enabledKey] === true; error.textContent = String(data[errorKey!] || ''); }
}
void load().catch((e) => { error.textContent = String(e); });
enabled.onchange = async () => {
  if (!enabledKey) return;
  await browser.storage.local.set({ [enabledKey]: enabled.checked, [errorKey!]: '' });
  error.textContent = "";
};
browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && enabledKey && changes[enabledKey]) enabled.checked = changes[enabledKey].newValue === true;
  if (area === 'local' && errorKey && changes[errorKey]) error.textContent = String(changes[errorKey]?.newValue || '');
});
document.getElementById("save")!.onclick = async () => {
  await browser.storage.local.set({ settings: { caps: input("caps").checked, orKey: input("orKey").value.trim(), clineKey: input("clineKey").value.trim(), translator: model.value } });
  document.getElementById("msg")!.textContent = "Saved. Reload the reader page to use the new model.";
};
