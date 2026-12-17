// Screen directions clockwise from up, in the keypad's four low bits.
const directions = [1, 3, 2, 6, 4, 12, 8, 9];

export function directionMask(dx: number, dy: number, previous: number): number {
  // Engage at 12 CSS pixels. Once moving, stay engaged down to 8 pixels.
  if (Math.hypot(dx, dy) < (previous ? 8 : 12)) return 0;
  const degrees = Math.atan2(dx, -dy) * 180 / Math.PI;
  if (previous) {
    // Extend the current 45° sector by 5° on each side, including across up.
    const delta = (degrees - directions.indexOf(previous) * 45 + 540) % 360 - 180;
    if (Math.abs(delta) <= 27.5) return previous;
  }
  return directions[Math.round((degrees + 360) / 45) % 8];
}

export function joystick(key: "x" | "y", clearKeys: () => void, updateButtons: () => void,
  beginTouch: (event: PointerEvent, target: HTMLElement) => boolean) {
  const pad = document.querySelector<HTMLElement>(`.${key}-pad`)!;
  const select = document.querySelector<HTMLSelectElement>(`#${key}-input`)!;
  const region = document.createElement("div");
  region.className = "joystick";
  region.setAttribute("role", "group");
  region.dataset.label = key.toUpperCase();
  pad.append(region);

  const preference = `wonderswan:${key}-input:v1`;
  function apply(value: string | null) {
    const style = value === "fixed" || value === "floating" ? value : "dpad";
    select.value = style;
    pad.dataset.input = style;
    region.hidden = style === "dpad";
    region.setAttribute("aria-label", `${key.toUpperCase()} Keypad, ${select.selectedOptions[0].text}`);
  }
  let stored = null;
  try { stored = localStorage.getItem(preference); } catch { /* Use the D-pad. */ }
  apply(stored);
  select.addEventListener("change", () => {
    clearKeys();
    apply(select.value);
    try { localStorage.setItem(preference, select.value); } catch { /* Keep the live choice. */ }
  });

  let contact: { id: number; x: number; y: number; travel: number } | null = null;
  let direction = 0;

  function move(event: PointerEvent) {
    if (!contact || event.pointerId !== contact.id) return;
    const dx = event.clientX - contact.x;
    const dy = event.clientY - contact.y;
    const scale = contact.travel / Math.max(contact.travel, Math.hypot(dx, dy));
    region.style.setProperty("--dx", `${dx * scale}px`);
    region.style.setProperty("--dy", `${dy * scale}px`);
    const next = directionMask(dx, dy, direction);
    if (direction === next) return;
    direction = next;
    region.classList.toggle("is-deflected", direction !== 0);
    updateButtons();
  }

  region.addEventListener("pointerdown", event => {
    if (contact || !beginTouch(event, region)) return;
    const box = region.getBoundingClientRect();
    const floating = select.value === "floating";
    const x = floating ? event.clientX : box.left + box.width / 2;
    const y = floating ? event.clientY : box.top + box.height / 2;
    contact = { id: event.pointerId, x, y, travel: Math.min(box.width, box.height) * 0.25 };
    region.style.setProperty("--x", `${x - box.left}px`);
    region.style.setProperty("--y", `${y - box.top}px`);
    region.classList.add("is-held");
    move(event);
  });
  region.addEventListener("pointermove", move);
  // Make the whole region a click target so Chromium doesn't redirect edge
  // touches to nearby controls before pointerdown can capture them.
  region.addEventListener("click", event => event.preventDefault());
  region.addEventListener("contextmenu", event => event.preventDefault());
  function clear() {
    if (!contact) return;
    const { id } = contact;
    contact = null;
    direction = 0;
    region.classList.remove("is-held", "is-deflected");
    region.removeAttribute("style");
    if (region.hasPointerCapture(id)) region.releasePointerCapture(id);
  }
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
    region.addEventListener(type, event => {
      if (contact?.id !== event.pointerId) return;
      clear();
      updateButtons();
    });
  }

  function mask(vertical: boolean) {
    // In vertical games the top button is 2, then 3, 4, 1 clockwise.
    const bits = vertical ? ((direction << 1) & 15) | (direction >> 3) : direction;
    return bits << (key === "x" ? 4 : 8);
  }
  return { region, clear, mask };
}
