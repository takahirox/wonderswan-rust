// Each control has its own key. Share live changes with other windows of the
// player (including a standalone window) when they share local storage.
export function controlPreference(control: HTMLInputElement | HTMLSelectElement,
  clearKeys: (() => void) | null, apply: (value: string | null) => void) {
  const key = `wonderswan:${control.id}:v1`;
  let stored = null;
  try { stored = localStorage.getItem(key); } catch { /* Use the default. */ }
  apply(stored);
  control.addEventListener("change", () => {
    clearKeys?.();
    const value = control instanceof HTMLInputElement ? String(control.checked) : control.value;
    apply(value);
    try { localStorage.setItem(key, value); } catch { /* Keep the live choice. */ }
  });
  window.addEventListener("storage", event => {
    if (event.key !== key && event.key !== null) return;
    if (event.storageArea !== localStorage) return;
    clearKeys?.();
    apply(event.newValue);
  });
}
