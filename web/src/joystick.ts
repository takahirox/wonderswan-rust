import { controlPreference } from "./control-preference.ts";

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

  controlPreference(select, clearKeys, value => {
    const style = value === "dpad" || value === "floating" ? value : "fixed";
    select.value = style;
    pad.dataset.input = style;
    region.hidden = style === "dpad";
    region.setAttribute("aria-label", `${key.toUpperCase()} Keypad, ${select.selectedOptions[0].text}`);
  });

  let contact: { id: number; engaged: boolean; x: number; y: number; travel: number } | null = null;
  let direction = 0;

  function move(event: PointerEvent) {
    if (!contact || event.pointerId !== contact.id) return;
    if (!contact.engaged) {
      if (select.value === "fixed" && document.elementFromPoint(event.clientX, event.clientY) !== region) return;
      contact.engaged = true;
      region.classList.add("is-held");
    }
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

  function begin(event: PointerEvent) {
    if (contact || !beginTouch(event, region)) return;
    const box = region.getBoundingClientRect();
    const floating = select.value === "floating";
    const x = floating ? event.clientX : box.left + box.width / 2;
    const y = floating ? event.clientY : box.top + box.height / 2;
    contact = { id: event.pointerId, engaged: false, x, y, travel: Math.min(box.width, box.height) * 0.25 };
    if (floating) {
      region.style.setProperty("--origin-x", `${x - box.left}px`);
      region.style.setProperty("--origin-y", `${y - box.top}px`);
    }
    move(event);
  }
  region.addEventListener("pointermove", move);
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
  return { pad, region, begin, clear, mask };
}
