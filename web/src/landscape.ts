// Touch fullscreen shares the windowed controls, including the native range,
// select and state picker. Only move them when the available space changes.
export function landscapeControls(game: HTMLElement, clearKeys: () => void) {
  const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const landscape = matchMedia("(any-pointer: coarse) and (orientation: landscape)");
  const viewport = find(".fullscreen-viewport");
  const layout = find(".fullscreen-layout");
  const left = find(".left-side");
  const right = find(".right-side");
  const settings = find(".side-settings");
  const tools = find(".side-tools");
  const menu = find("#play-menu") as HTMLDialogElement;
  const overflow = find(".menu-controls");
  const more = find("#more");
  const status = find("#state-status");
  const canvas = find("#screen");
  const pause = find("#pause");
  const x = find(".x-pad");
  const y = find(".y-pad");
  const start = find(".start");
  const actions = find(".side-actions");
  const speed = find("#speed-controls");
  const multiplier = find("#speed-multiplier");
  const states = find(".state-controls");
  const target = find("#select-state");
  const mute = find("#sound");
  const volume = find("#volume");
  const homes = new Map<HTMLElement, Comment>();
  let previous = "";

  function move(control: HTMLElement, parent: HTMLElement, before: HTMLElement | null = null) {
    const home = document.createComment("");
    control.before(home);
    homes.set(control, home);
    parent.insertBefore(control, before);
  }

  more.addEventListener("click", () => {
    clearKeys();
    more.focus({ preventScroll: true });
    overflow.before(status);
    menu.showModal();
  });
  find("#menu-close").addEventListener("click", () => menu.close());
  menu.addEventListener("close", () => {
    if (!menu.open && previous) layout.append(status);
  });

  function reset() {
    if (!previous) return;
    previous = "";
    menu.close();
    for (const [control, home] of homes) home.replaceWith(control);
    homes.clear();
    game.removeAttribute("data-landscape");
  }

  function update(active: boolean, vertical: boolean) {
    if (!active || !landscape.matches) {
      if (previous) {
        reset();
        if (active && !document.querySelector("dialog[open]")) canvas.focus({ preventScroll: true });
      }
      return false;
    }
    game.toggleAttribute("data-landscape", true);
    const w = Math.max(288, viewport.clientWidth);
    const h = Math.max(190, viewport.clientHeight);
    const key = [w, h, vertical].join("/");
    if (key === previous) return true;
    const refocus = game.contains(document.activeElement);
    reset();
    previous = key;
    game.toggleAttribute("data-landscape", true);

    // A keypad can use three 44px rows with overlapping columns, or three
    // separate columns with overlapping rows. Prefer the narrower footprint
    // whenever both pads fit. The picture alone gets the remaining space.
    // 96 = two 44px columns plus gaps, 140 = three columns plus gaps.
    // A narrow pad needs at least 132px plus room for the controls above.
    const minimum = h >= (vertical ? 229 : 276) ? 96 : 140;
    const step = vertical ? 9 : 14;
    const units = Math.floor(Math.min((w - 2 * minimum) / step, h / (vertical ? 14 : 9)));
    // On very short screens compare the side fit with using the lower
    // corners for the pads (vertical) or the right hand group (horizontal).
    const below = vertical && h < 229 && Math.floor((h - 96) / 14) > units;
    const stacked = !vertical && w < 480 && Math.min((w - 140) / 14, (h - 100) / 9) >= units + 1;
    const gutter = stacked ? 140 : below ? 96 : Math.floor((w - units * step) / 2);
    const narrow = !below && gutter < 140;
    const widePad = vertical ? Math.min(108, h - 98) : Math.min(108, Math.floor((h - 4) / 2));
    // A pair of 134px pads also leaves one quick-action row at 320px.
    const narrowPad = vertical ? Math.min(136, h - 97) : 134;
    const pad = below ? 92 : narrow ? narrowPad : widePad;
    layout.classList.toggle("below", below);
    const side = Math.min(gutter - 4, 204);
    layout.classList.toggle("stacked", stacked);
    layout.style.setProperty("--gutter", `${gutter}px`);
    layout.style.setProperty("--side", `${side}px`);
    layout.style.setProperty("--pad", `${pad}px`);
    layout.classList.toggle("narrow", narrow);
    layout.classList.toggle("inline-speed", side >= 172);
    if (vertical) move(x, right);

    move(pause, overflow);
    move(find(".feedback"), menu);
    move(status, layout);
    move(find("#exit-fullscreen"), stacked && w < 328 ? overflow : tools);

    // Count a 4px gap after each group. Keep both holds together on the
    // right, beside the multiplier when there's room for a single row.
    let available = h - (vertical ? pad + 4 : 0);
    let spare = h - (vertical ? pad + 4 : 2 * pad + 8);
    const alongside = stacked || side >= 148;
    layout.classList.toggle("alongside", alongside);
    const startRow = alongside ? 0 : 48;
    const short = stacked || available < 68 + startRow + 48 + (vertical ? 0 : 48);
    // Keep A higher than B even at the minimum usable height.
    const offset = short ? Math.max(1, Math.min(4, h - 188, available - 92)) : 24;
    layout.style.setProperty("--offset", `${offset}px`);
    available -= 44 + offset + startRow + 48;
    if (available < 0 && !alongside) {
      move(start, left, y);
      available += 48;
      spare -= 48;
    }
    if (vertical && available < 48) {
      move(tools, left, settings);
      spare -= 48;
    } else {
      move(tools, right, actions);
      available -= 48;
    }
    move(speed, right, actions);
    if (stacked || (side < 172 && available < 48)) move(multiplier, overflow);

    // Save and Load stay paired. Use the next row for the destination,
    // sharing it with mute before collapsing the range into More.
    const quick = spare >= 44;
    const picker = spare >= 92;
    const slider = spare >= 140;
    const audio = slider || (picker && side >= 112) || (quick && side >= 140);
    layout.classList.toggle("compact-target", !picker || (audio && !slider));
    move(target, picker ? settings : overflow);
    move(states, quick ? left : overflow, quick ? y : null);
    move(mute, audio ? (picker ? settings : states) : overflow);
    move(find('label[for="volume"]'), slider ? settings : overflow);
    move(volume, slider ? settings : overflow);
    if (!slider) move(find("#volume-value"), overflow);
    if (refocus && !document.querySelector("dialog[open]")) canvas.focus({ preventScroll: true });
    return true;
  }

  return { menu, update, reset, landscape };
}
