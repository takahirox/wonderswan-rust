// The viewport is the safe content box in both page and fullscreen play.
// Keep the native controls (and their listeners, selection and disabled state)
// when moving between the desktop toolbar, thumb columns and More.
export function touchControls(game: HTMLElement, clearKeys: () => void) {
  const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const touch = matchMedia("(any-pointer: coarse)");
  const upright = matchMedia("(orientation: portrait)");
  const viewport = find(".fullscreen-viewport");
  const layout = find(".fullscreen-layout");
  const left = find(".left-side");
  const right = find(".right-side");
  const settings = find(".side-settings");
  const tools = find(".side-tools");
  const menu = find("#play-menu") as HTMLDialogElement;
  const overflow = find(".menu-controls");
  const directional = find("#directional-input");
  const more = find("#more");
  const status = find("#state-status");
  const canvas = find("#screen");
  const pause = find("#pause");
  const feedback = find(".feedback");
  const warning = find("#cartridge-notice");
  const x = find(".x-pad");
  const y = find(".y-pad");
  const start = find(".start");
  const actions = find(".side-actions");
  const speed = find("#speed-controls");
  const multiplier = find("#speed-multiplier");
  const states = find(".state-controls");
  const target = find("#select-state");
  const audio = find(".sound-controls");
  const exit = find("#exit-fullscreen");
  const homes = new Map<HTMLElement, Comment>();
  let previous = "";

  function move(control: HTMLElement, parent: HTMLElement, before: Element | null = null) {
    const home = document.createComment("");
    control.before(home);
    homes.set(control, home);
    parent.insertBefore(control, before);
  }

  function restore(control: HTMLElement) {
    homes.get(control)?.replaceWith(control);
    homes.delete(control);
  }

  more.addEventListener("click", () => {
    clearKeys();
    more.focus({ preventScroll: true });
    overflow.before(status);
    move(pause, overflow, overflow.firstElementChild);
    move(directional, menu);
    move(feedback, menu);
    move(warning, menu);
    menu.showModal();
  });
  menu.addEventListener("close", () => {
    if (menu.open || !homes.has(pause)) return;
    restore(pause);
    restore(directional);
    restore(feedback);
    restore(warning);
    layout.append(status);
  });
  find("#menu-close").addEventListener("click", () => menu.close());

  function reset() {
    menu.close();
    for (const control of homes.keys()) restore(control);
  }

  function update(active: boolean, vertical: boolean) {
    game.toggleAttribute("data-touch", touch.matches);
    if (!touch.matches) {
      const key = active ? "fullscreen" : "desktop";
      if (previous !== key) {
        reset();
        previous = key;
        if (active) {
          const management = find(".fullscreen-management");
          move(states, management, exit);
          move(speed, management, exit);
          move(status, management);
        }
      }
      return false;
    }
    const portrait = upright.matches;
    const w = Math.max(portrait ? 192 : 288, viewport.clientWidth);
    const h = Math.max(portrait ? 400 : 190, viewport.clientHeight);
    const key = [w, h, portrait, vertical, active].join("/");
    if (key === previous) return true;
    const refocus = game.contains(document.activeElement);
    previous = key;
    clearKeys();
    reset();

    // A narrow keypad needs three 44px rows. A wider pad can offset
    // the middle row into its own columns. Keep the #170 whole-edge fits,
    // including the short-window fallback with controls below the picture.
    const canNarrow = vertical ? h >= 132 + 97 : h >= 2 * 132 + 4;
    const minimum = canNarrow ? 96 : 140;
    const step = vertical ? 9 : 14;
    const units = Math.floor(Math.min((w - 2 * minimum) / step, h / (vertical ? 14 : 9)));
    const below = !portrait && vertical && !canNarrow && Math.floor((h - 96) / 14) > units;
    const stackedUnits = Math.floor(Math.min((w - minimum) / 14, (h - 100) / 9));
    const horizontalLandscape = !portrait && !vertical;
    const stacked = horizontalLandscape && stackedUnits > units;
    const gutter = portrait ? Math.floor(w / 2)
      : stacked ? Math.min(140, w - stackedUnits * step)
      : below ? 96 : Math.floor((w - units * step) / 2);
    // Three 44px targets, the 4px A/B gap and 12px beside START.
    const alongsideWidth = 3 * 44 + 4 + 12;
    // Let the action row borrow space from the left while keeping
    // both pads and the right-hand tools in their own halves.
    const portraitActions = portrait && vertical && w >= minimum + alongsideWidth;
    // Use the full gutter before wrapping tools or putting START below A/B.
    const combinedWidth = 4 * 44 + 3 * 2;
    const buttonGap = horizontalLandscape ? 2 : 4;
    const speedWidth = 76 + 2 * (44 + buttonGap);
    const muteWidth = 44 + 2 * (44 + buttonGap);
    const minSide = horizontalLandscape ? [combinedWidth, speedWidth, muteWidth].find(size => size <= gutter) ?? 0
      : gutter >= combinedWidth ? combinedWidth
      : portraitActions ? Math.min(gutter, alongsideWidth)
      : vertical && gutter >= alongsideWidth ? alongsideWidth : 0;
    const side = Math.max(minSide, Math.min(gutter - 4, 204));
    // Reclaim landscape margins and column gaps before using a taller pad.
    const narrow = !below && (portrait ? side < 136 : gutter < 3 * 44);
    const width = stacked ? Math.min(204, w - gutter) : side;
    const actionWidth = portraitActions ? Math.max(width, alongsideWidth) : width;
    // More and fullscreen can share a row with both holds or mute and volume.
    const fitsCombined = width >= combinedWidth;
    // Overlapping pad columns need three full rows. Otherwise the
    // middle buttons sit in separate columns, so even a 1px middle
    // row keeps the top and bottom targets apart in short landscapes.
    const minPad = narrow ? 3 * 44 : 2 * 44 + (portrait ? 2 : 1);
    const compactRow = 44 + 2;
    let height = Math.min(h, 480);
    let compactPad = narrow ? 134 : 96;
    let toolRow = 48;
    let clearance = 20;
    if (portraitActions) {
      const gameplay = minPad + 44 + 2;
      // Reserve only essential rows before fitting the picture at any scale.
      const twoRows = gameplay + 2 * compactRow;
      const reserve = fitsCombined ? gameplay + clearance + compactRow : twoRows + 12;
      const picture = Math.floor(Math.min(w / 9, (h - reserve) / 14)) * 14;
      height = Math.min(352, h - picture);
      // On wide halves we can offset START from X horizontally, leaving
      // just 10px between the A/B and pad rows to keep direct audio.
      const rows = fitsCombined && height < twoRows + 10 ? 1 : 2;
      clearance = Math.min(clearance, height - gameplay - rows * compactRow);
      // Restore 4px gaps before sharing any surplus between the pad and A/B.
      const room = height - gameplay - clearance;
      if (room < rows * toolRow) toolRow = compactRow;
      compactPad = Math.min(compactPad, minPad + Math.floor((room - rows * toolRow) / 2));
    } else if (portrait && vertical) {
      // Narrow vertical layouts need a separate START row.
      height = Math.max(304, Math.min(352, h - Math.floor(w / 9) * 14));
    } else if (portrait) {
      // Fit both pads on the left and two tool rows, A/B and START on
      // the right. Only use space left by the picture for save rows.
      const pads = 2 * compactPad + 4;
      const actionsHeight = 2 * toolRow + 45 + clearance + 44;
      const picture = Math.floor(w / 14) * 9;
      height = Math.max(pads, actionsHeight, Math.min(352, h - picture));
    }
    let leftGap = 4;
    let pad: number;
    if (vertical) {
      pad = below ? 92 : narrow ? Math.min(compactPad, height - 97)
        : Math.min(height - 98, height < 272 ? compactPad : 108);
    } else {
      // Fit whole save rows above the two pads. In landscape, try 2px
      // gaps and the shortest safe pads before sending a row to More.
      const shortest = portrait ? compactPad : minPad;
      const saveRows = Math.min(2, Math.floor((height - 2 * shortest - buttonGap) / (44 + buttonGap)));
      if (height < 2 * shortest + 4 + saveRows * 48) leftGap = buttonGap;
      const pairHeight = height - leftGap - saveRows * (44 + leftGap);
      pad = Math.min(narrow ? compactPad : 108, Math.floor(pairHeight / 2));
    }
    // Prefer the lower START row in horizontal games when it fits.
    const alongside = stacked || ((vertical || height < 205) && actionWidth >= alongsideWidth);
    const inlineMultiplier = width >= speedWidth;
    const maxToolRows = inlineMultiplier ? 3 : 4;
    if (horizontalLandscape && !alongside) {
      // Reserve A/B, START and their clearance. Keep at least two rows
      // for More/fullscreen and the holds, even when audio cannot fit.
      const room = height - 45 - 44 - clearance;
      const rows = fitsCombined ? 2 : Math.max(2, Math.min(maxToolRows, Math.floor(room / compactRow)));
      if (room < rows * toolRow) toolRow = compactRow;
    } else if (vertical && !portrait) {
      // Only reduce START clearance to keep More and fullscreen on the
      // right when they cannot share a row with the holds.
      const gaps = alongside ? 1 : 2;
      const remaining = height - 45 - (alongside ? 0 : 44);
      const maxGap = Math.floor((remaining - minPad - 2 * compactRow) / gaps);
      if (maxGap >= (fitsCombined ? clearance : 12)) {
        clearance = Math.min(clearance, maxGap);
        const room = remaining - gaps * clearance;
        // Compact before hiding audio or speed. Two rows suffice when
        // audio fits beside More and the multiplier fits beside the holds.
        const rows = Math.min(fitsCombined ? 2 : maxToolRows, Math.floor((room - minPad) / compactRow));
        if (room < minPad + rows * toolRow) toolRow = compactRow;
        pad = Math.min(pad, room - rows * toolRow);
      }
    }
    layout.classList.toggle("portrait", portrait);
    layout.classList.toggle("wide-actions", actionWidth > width);
    layout.classList.toggle("below", below);
    layout.classList.toggle("stacked", stacked);
    layout.classList.toggle("narrow", narrow);
    layout.style.setProperty("--gutter", `${gutter}px`);
    layout.style.setProperty("--side", `${side}px`);
    layout.style.setProperty("--action-width", `${actionWidth}px`);
    layout.style.setProperty("--pad", `${pad}px`);
    layout.style.setProperty("--rows", `${height}px`);
    if (vertical) move(x, right);
    move(status, layout);

    // Budget the actual hit boxes first. Keep START below A/B, or inside
    // the right column beside A/B and clear of X on wide vertical layouts.
    const gap = toolRow - 44;
    left.style.rowGap = `${leftGap}px`;
    right.style.rowGap = `${gap}px`;
    const available = stacked ? 100 : height - (vertical ? pad + gap : 0);
    let spare = height - (vertical ? pad : 2 * pad + leftGap);
    // At least one hold row and a slightly staggered pair of face buttons.
    const free = available - toolRow - 45;
    // X follows the actions with a flex gap. When START sits between
    // the two groups, split the remaining clearance across both edges.
    const between = Math.floor((free - 44 + gap) / 2);
    const separate = vertical && !alongside && between < 12;
    if (alongside) clearance = Math.min(clearance, actionWidth - 136, vertical ? free + gap : 20);
    else if (vertical) clearance = separate ? 0 : Math.min(clearance, between);
    else clearance = Math.min(20, free - 44 - toolRow); // START and More/fullscreen
    const startRow = alongside || separate ? 0 : 44 + clearance;
    const padGap = vertical && !separate ? clearance - gap : 0;
    const room = available - startRow - padGap - 44;
    // More/fullscreen, audio, holds and (only on narrow sides) multiplier.
    // Leave any unused rows to the diagonal A/B arrangement.
    const toolRows = Math.min(maxToolRows, Math.floor((room - 1) / toolRow));
    const offset = Math.min(24, room - toolRows * toolRow);
    let extra = toolRows - 1; // always reserve both hold buttons
    const offsetStart = portraitActions && fitsCombined && clearance < 20;
    layout.classList.toggle("offset-start", offsetStart);
    layout.classList.toggle("alongside", alongside);
    layout.style.setProperty("--clearance", `${offsetStart ? 20 : clearance}px`);
    layout.style.setProperty("--pad-gap", `${padGap}px`);
    layout.style.setProperty("--offset", `${offset}px`);
    if (separate) {
      // Two narrow pads and less than three rows above X. Isolate
      // START at the opposite end of the left column from Y.
      move(start, left, settings);
      spare -= 48;
    }
    const combined = stacked || (extra === 0 && fitsCombined);
    const toolsLeft = !combined && extra === 0;
    move(tools, toolsLeft ? left : right, toolsLeft ? settings : actions);
    const inMenu = combined && !fitsCombined;
    move(active ? exit : find("#fullscreen"), inMenu ? overflow : tools);
    if (!active) move(find("#fullscreen-status"), inMenu ? menu : layout, inMenu ? overflow : null);
    if (toolsLeft) spare -= 48;
    else if (!combined) extra--;
    move(speed, combined ? tools : right, combined ? null : actions);
    const inline = !combined && inlineMultiplier;
    layout.classList.toggle("inline-speed", inline);
    if (!inline) {
      if (extra) extra--;
      else move(multiplier, overflow);
    }

    // Mute can share the More/fullscreen row even when the slider cannot.
    const shareTools = !extra && !combined && !toolsLeft;
    tools.classList.toggle("compact", fitsCombined ? (combined || shareTools) && width < 188
      : shareTools && width >= muteWidth && width < 140);
    if (extra) move(audio, right, speed);
    else if (shareTools && fitsCombined) move(audio, tools, more);
    else if (shareTools && width >= muteWidth) {
      move(find("#sound"), tools, more);
      move(audio, overflow);
    } else move(audio, overflow);

    const quick = spare >= 44 + leftGap;
    move(target, spare >= 2 * (44 + leftGap) ? settings : overflow);
    move(states, quick ? left : overflow, quick ? y : null);
    if (refocus && !document.querySelector("dialog[open]")) canvas.focus({ preventScroll: true });
    return true;
  }

  return { menu, update, touch };
}
