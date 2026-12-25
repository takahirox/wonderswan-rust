import {
  Saves, romIdentity, consoleKey, RtcRecords, rtcKey, orientationKey,
  commitRewind, readSession, readCheckpoint, ResumeWriter,
} from "./saves";
import { RewindHistory } from "./rewind";
import { touchControls } from "./landscape";
import { joystick } from "./joystick";
import { controlPreference } from "./control-preference.ts";
import { screenWakeLock } from "./wake-lock";
import { Sound } from "./audio";
import { Display, stateThumbnail, type DisplayEffect } from "./display";
import { isRomIdentity, maxRomBytes, readCartridge, type CartridgeEntry } from "./cartridge-library";
import { cartridgePicker } from "./cartridge-picker";
import { statePicker } from "./state-picker";
import init, { max_snapshot_bytes, WebMachine } from "../pkg/ws_web.js";

const element = <T extends HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!;
const modelSelect = element<HTMLSelectElement>("model");
const resetButton = element<HTMLButtonElement>("reset");
const pauseButton = element<HTMLButtonElement>("pause");
const loadButton = element<HTMLButtonElement>("load-rom");
const romInput = element<HTMLInputElement>("rom");
const romStatus = element<HTMLParagraphElement>("rom-status");
const errorStatus = element<HTMLParagraphElement>("error");
const canvas = element<HTMLCanvasElement>("screen");
const player = element<HTMLElement>("player");
const toolbar = element("controls");
const speedControls = element("speed-controls");
const rewindButton = element<HTMLButtonElement>("hold-rewind");
const speedButton = element<HTMLButtonElement>("hold-speed");
const speedSelect = element<HTMLSelectElement>("speed-multiplier");
const speedPreference = "wonderswan:speed:v1";
const game = element("game");
const screenFrame = element("display");
const orientationSelect = element<HTMLSelectElement>("orientation");
const help = element<HTMLDialogElement>("help");
const settingsButton = element<HTMLButtonElement>("settings");
const debugToggle = element<HTMLInputElement>("debug-toggle");
const debugPanel = element<HTMLElement>("debug-panel");
const fullscreenButton = element<HTMLButtonElement>("fullscreen");
const exitFullscreenButton = element<HTMLButtonElement>("exit-fullscreen");
const retryButton = element<HTMLButtonElement>("retry");
const touchButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-button]")];

// Controls move between the toolbar, game and dialogs as the viewport changes.
function isGameplaySurface(target: Element | null) {
  return !!target?.closest("#game, #controls, .brand .state-controls")
    && !target.closest('dialog, [role="status"], [role="alert"], input, textarea, select, [contenteditable]');
}

for (const type of ["selectstart", "dragstart", "contextmenu"]) {
  player.addEventListener(type, event => {
    const target = event.target instanceof Element ? event.target : (event.target as Node).parentElement;
    if (isGameplaySurface(target)) event.preventDefault();
  });
}

// Chromium can direct a tap to a nearby button on release. Use the physical
// hits at both ends since the touch target stays fixed throughout a slide.
const gameplayTouches = new Map<number, Element | null>();
player.addEventListener("touchstart", event => {
  for (const touch of event.changedTouches) {
    const hit = document.elementFromPoint(touch.clientX, touch.clientY);
    if (hit && isGameplaySurface(hit)) {
      gameplayTouches.set(touch.identifier, hit.closest("button, label, canvas, .joystick"));
    }
  }
}, { passive: true });
for (const type of ["touchend", "touchcancel"] as const) {
  player.addEventListener(type, event => {
    for (const touch of event.changedTouches) {
      const origin = gameplayTouches.get(touch.identifier);
      gameplayTouches.delete(touch.identifier);
      if (origin === undefined || type === "touchcancel" || !event.cancelable) continue;
      // Cancel only the generated tap for gap starts and releases outside
      // the original control, leaving scrolling and pointer capture alone.
      if (!origin?.contains(document.elementFromPoint(touch.clientX, touch.clientY))) event.preventDefault();
    }
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let persistenceRequested = false;
async function requestPersistentStorage() {
  if (persistenceRequested) return;
  try {
    const storage = navigator.storage;
    if (!storage?.persist) return;
    persistenceRequested = true;
    if (!await storage.persisted?.()) await storage.persist();
  } catch {
    // Ordinary storage still works without eviction protection.
  }
}

async function main() {
  retryButton.hidden = true;
  romStatus.textContent = "Loading WebAssembly…";
  romStatus.classList.remove("visually-hidden");
  errorStatus.textContent = "";
  await init();
  const machine = new WebMachine();
  canvas.width = machine.frame_width();
  canvas.height = machine.frame_height();
  const display = new Display(canvas, element<HTMLCanvasElement>("screen-effect"),
    message => { element("display-notice").textContent = message; });
  const effectSelect = element<HTMLSelectElement>("display-effect");
  let loaded: { name: string; key: string } | null = null;
  let orientation: "horizontal" | "vertical" = "horizontal";
  effectSelect.value = display.effect;
  effectSelect.addEventListener("change", () => display.select(effectSelect.value as DisplayEffect));
  effectSelect.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && loaded) {
      canvas.focus();
    }
  });
  const report = (message: string) => { element("notice").textContent = message; };
  const saves = new Saves(report);
  const rtcMode = element<HTMLSelectElement>("rtc-mode");
  const clocks = new RtcRecords(message => { element("rtc-notice").textContent = message; });
  function syncClock() { if (loaded) machine.sync_rtc(Date.now()); }
  function restoreClock() {
    if (!loaded || !machine.rtc_data().length) return;
    clocks.restore(rtcKey(loaded.key), data => machine.load_rtc_data(data));
    syncClock();
  }
  const consoles = new Saves(message => { element("console-notice").textContent = `${machine.model_name()}: ${message}`; }, true);
  const restoredConsoles = new Set<string>();
  function restoreConsole() {
    const model = machine.model();
    if (restoredConsoles.has(model)) return;
    const restored = consoles.restore(consoleKey(model), machine.console_data().length);
    if (restored) machine.load_console_data(restored);
    restoredConsoles.add(model);
  }
  restoreConsole();
  const soundButton = element<HTMLButtonElement>("sound");
  const volume = element<HTMLInputElement>("volume");
  const sound = new Sound(refreshSound);
  function refreshSound() {
    soundButton.setAttribute("aria-pressed", String(sound.muted));
    soundButton.title = sound.muted ? "Unmute" : "Mute";
    volume.value = String(sound.volume);
    element("volume-value").textContent = `${sound.volume}%`;
    const status = element("sound-status");
    status.textContent = sound.status;
    status.classList.toggle("visually-hidden", !sound.hasWarning);
  }
  let initializing = true;
  function persist() {
    if (initializing) return;
    syncClock();
    if (loaded) {
      saves.store(loaded.key, machine.save_data());
      clocks.store(rtcKey(loaded.key), machine.rtc_data());
    }
    consoles.store(consoleKey(machine.model()), machine.console_data());
  }
  let readRevision = 0;
  let loading = false;
  let wantsPlayback = false;
  let running = false;
  let faulted = false;
  let pageAway = false;
  let visibilityRevision = 0;
  let animation: number | null = null;
  let production: number | null = null;
  let lastTime = 0;
  let elapsed = 0;
  let playbackSpeed = 1;
  let rewind = new RewindHistory();
  let previewTimer: number | undefined;
  const rewindKeys = new Set<string>();
  const rewindPointers = new Set<number>();
  const sessionNotice = (text: string) => { element("session-notice").textContent = text; };
  const writer = new ResumeWriter(sessionNotice);
  let timeline = "";
  function checkpoint() {
    if (initializing || !loaded || loading || faulted || rewind.active || !timeline) return;
    const time = Date.now();
    machine.sync_rtc(time);
    writer.save({
      key: loaded.key, model: machine.model(), clock: rtcMode.value,
      target: states.target, playing: wantsPlayback, timeline,
    }, () => machine.capture_snapshot(), time);
  }
  function newTimeline() {
    sessionNotice("");
    rewind = new RewindHistory();
    rewindButton.disabled = true;
    timeline = crypto.randomUUID();
    checkpoint();
  }
  const speedKeys = new Set<string>();
  const speedPointers = new Set<number>();
  const speedOptions = new Set([...speedSelect.options].map(option => option.value));
  let selectedSpeed = "2";
  try {
    const stored = localStorage.getItem(speedPreference);
    if (stored !== null && speedOptions.has(stored)) selectedSpeed = stored;
  } catch { /* Use the default when storage is unavailable. */ }
  speedSelect.value = selectedSpeed;
  speedButton.toggleAttribute("data-slow", Number(selectedSpeed) < 1);
  let dirty = false;
  let framePending = false;
  const pressed = new Set<string>();
  const pointers = new Map<number, { owner: HTMLElement; mask: number }>();
  const face = document.querySelector<HTMLElement>(".action-buttons")!;
  const pair = element("face-pair");
  const slide = element<HTMLInputElement>("slide-input");
  const adjacent = element<HTMLInputElement>("adjacent-buttons");
  const keepAwake = element<HTMLInputElement>("keep-awake");
  const wakeLock = screenWakeLock(status => {
    element("wake-lock-status").textContent = `Screen wake lock: ${status}`;
    element("debug-wake-lock").textContent = status;
  });
  controlPreference(keepAwake, null, value => {
    keepAwake.checked = value !== "false";
    syncWakeLock();
  });
  controlPreference(slide, clearKeys, value => { slide.checked = value !== "false"; });
  controlPreference(adjacent, clearKeys, value => {
    adjacent.checked = value !== "false";
    pair.hidden = !adjacent.checked;
  });
  const activated = new Map<string, HTMLButtonElement>();
  const sticks = (["x", "y"] as const).map(key => joystick(key, clearKeys, updateButtons, beginTouch));
  const groups = [face, ...sticks.map(stick => stick.pad)];
  const start = document.querySelector<HTMLElement>(".start")!;
  const targets = [...groups, start];
  const bindings: Record<string, number> = {
    ArrowUp: 16, KeyW: 16, ArrowRight: 32, KeyD: 32,
    ArrowDown: 64, KeyS: 64, ArrowLeft: 128, KeyA: 128,
    KeyI: 256, KeyL: 512, KeyK: 1024, KeyJ: 2048,
    Enter: 2, KeyZ: 4, KeyX: 8,
  };

  function updateButtons() {
    let mask = [...pressed].reduce((mask, code) => mask | bindings[code], 0);
    for (const pointer of pointers.values()) mask |= pointer.mask;
    for (const button of activated.values()) mask |= Number(button.dataset.button);
    for (const stick of sticks) mask |= stick.mask(orientation === "vertical");
    machine.set_buttons(mask);
    for (const button of touchButtons) button.classList.toggle("is-pressed", (mask & Number(button.dataset.button)) !== 0);
  }
  function clearGameInput() {
    pressed.clear();
    for (const [id, { owner }] of pointers) {
      if (owner.hasPointerCapture(id)) owner.releasePointerCapture(id);
    }
    pointers.clear();
    for (const stick of sticks) stick.clear();
    activated.clear();
    updateButtons();
  }
  function resetPacing() {
    if (production !== null) clearTimeout(production);
    lastTime = performance.now();
    elapsed = 0;
    production = running && !rewind.active ? window.setTimeout(tick, 0) : null;
  }
  function updateSpeed() {
    const speed = speedKeys.size || speedPointers.size ? Number(selectedSpeed) : 1;
    if (speed === playbackSpeed) return;
    playbackSpeed = speed;
    speedButton.setAttribute("aria-pressed", String(speed !== 1));
    sound.flush();
    // Start a fresh budget at the new rate, even if a production callback was pending.
    resetPacing();
  }
  function clearSpeed() {
    speedKeys.clear();
    for (const id of speedPointers) {
      if (speedButton.hasPointerCapture(id)) speedButton.releasePointerCapture(id);
    }
    speedPointers.clear();
    updateSpeed();
  }
  // Both operations run synchronously. Keep a prepared copy of the live
  // machine until native writes or the startup consistency check succeed.
  function installChecked(bytes: Uint8Array, anchor: number, check: () => void) {
    const live = machine.prepare_snapshot(machine.capture_snapshot());
    try {
      machine.apply_snapshot(machine.prepare_snapshot(bytes), anchor);
    } catch (error) {
      live.free();
      throw error;
    }
    try {
      machine.set_buttons(0);
      check();
    } catch (error) {
      machine.apply_snapshot(live, Date.now());
      throw error;
    }
    live.free();
  }

  function finishRewind(commit: boolean) {
    rewindKeys.clear();
    for (const id of rewindPointers) {
      if (rewindButton.hasPointerCapture(id)) rewindButton.releasePointerCapture(id);
    }
    rewindPointers.clear();
    if (!rewind.active) return;
    window.clearTimeout(previewTimer);
    sound.flush();
    if (commit) {
      const key = loaded!.key;
      try {
        syncClock();
        installChecked(rewind.displayed, Date.now(), () => commitRewind(
          saves.rewindRecord(key, machine.save_data()),
          clocks.rewindRecord(rtcKey(key), machine.rtc_data()),
          consoles.rewindRecord(consoleKey(machine.model()), machine.console_data()),
        ));
      } catch {
        commit = false;
        sessionNotice("Could not restore rewind progress. Kept the live game.");
      }
    }
    rewind.finish(commit);
    syncWakeLock();
    rewindButton.setAttribute("aria-pressed", "false");
    clearGameInput();
    display.resetHistory();
    draw();
    resetPacing();
    refresh();
    if (commit) {
      sessionNotice("");
      timeline = crypto.randomUUID();
      checkpoint();
    }
  }

  function previewRewind() {
    const start = performance.now();
    try {
      const step = rewind.step();
      if (!step) {
        sound.flush();
        return;
      }
      const candidate = machine.prepare_snapshot(rewind.displayed);
      try {
        display.resetHistory();
        captureFrame(candidate.framebuffer());
        display.present();
      } finally { candidate.free(); }
      sound.push(step.pcm, machine.sample_rate(), 1, step.duration);
      previewTimer = window.setTimeout(previewRewind, Math.max(0, step.duration - (performance.now() - start)));
    } catch {
      finishRewind(false);
      sessionNotice("Could not preview rewind. Kept the live game.");
    }
  }

  function updateRewind() {
    if (!rewindKeys.size && !rewindPointers.size) {
      finishRewind(true);
      return;
    }
    if (rewind.active) return;
    clearGameInput();
    clearSpeed();
    sound.flush();
    dirty = false;
    if (production !== null) clearTimeout(production);
    production = null;
    rewindButton.setAttribute("aria-pressed", "true");
    previewRewind();
    syncWakeLock();
    refresh();
  }
  function clearKeys() {
    finishRewind(false);
    clearGameInput();
    clearSpeed();
  }
  function captureFrame(pixels = machine.framebuffer()) {
    framePending = false;
    const rgba = pixels.buffer instanceof ArrayBuffer
      ? new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength)
      : new Uint8ClampedArray(pixels);
    display.advance(rgba, machine.model());
  }
  function draw() {
    captureFrame();
    display.present();
  }
  function state() {
    return loading ? "Loading ROM…" : !loaded ? "No ROM loaded" : faulted ? "Stopped" : running ? "Running" : "Paused";
  }
  function updateDiagnostics() {
    if (debugPanel.hidden) return;
    element("debug-model").textContent = machine.model_name();
    element("debug-rom").textContent = loaded?.name ?? "None";
    element("debug-bytes").textContent = String(machine.rom_len());
    element("debug-state").textContent = state();
    element("debug-frames").textContent = String(machine.frame_number());
    element("debug-error").textContent = errorStatus.textContent || element("notice").textContent || "None";
  }
  function refresh() {
    orientationSelect.disabled = !loaded || loading || states.busy;
    modelSelect.disabled = states.busy;
    loadButton.disabled = states.busy;
    rtcMode.disabled = states.busy;
    modelSelect.value = machine.model();
    const title = element("rom-title");
    title.textContent = loaded?.name ?? "No ROM loaded";
    title.title = loaded?.name ?? "";
    romStatus.textContent = state();
    romStatus.classList.toggle("visually-hidden", !loading);
    element("empty-state").hidden = loaded !== null;
    element("controls").setAttribute("aria-busy", String(loading));
    pauseButton.disabled = loaded === null || faulted || loading;
    resetButton.disabled = loaded === null || states.busy;
    pauseButton.textContent = running ? "Pause" : loaded ? "Resume" : "Play";
    rewindButton.disabled = !rewind.available || loading || faulted || states.busy;
    speedButton.disabled = !running || rewind.active;
    for (const button of touchButtons) button.disabled = !running || rewind.active;
    for (const stick of sticks) stick.region.ariaDisabled = String(!running || rewind.active);
    states.refresh();
    updateDiagnostics();
    sizeScreen();
  }
  function canEmulate() {
    return !initializing && loaded !== null && !loading && !faulted
      && !pageAway && !document.hidden && !help.open;
  }
  function syncWakeLock(retry = false) {
    wakeLock(keepAwake.checked && canEmulate() && (running || rewind.active), retry);
  }
  function syncPlayback() {
    if (initializing) return;
    const canRun = wantsPlayback && canEmulate();
    if (running === canRun) {
      syncWakeLock();
      refresh();
      return;
    }
    if (framePending) captureFrame();
    running = canRun;
    syncWakeLock();
    if (animation !== null) cancelAnimationFrame(animation);
    animation = null;
    dirty = false;
    clearKeys();
    resetPacing();
    if (running) {
      display.resetHistory();
      sound.resume();
      animation = requestAnimationFrame(present);
    }
    else { sound.pause(); persist(); }
    refresh();
  }
  function failed(error: unknown) {
    framePending = false;
    faulted = true;
    wantsPlayback = false;
    errorStatus.textContent = `Execution stopped: ${message(error)} Try Reset or load another ROM.`;
    syncPlayback();
  }
  function present() {
    animation = null;
    if (!running) return;
    try {
      if (dirty) {
        if (framePending) captureFrame();
        display.present();
        dirty = false;
      }
      animation = requestAnimationFrame(present);
    } catch (error) { failed(error); }
  }
  function tick() {
    production = null;
    if (!running) return;
    const time = performance.now();
    // Presentation cadence must not determine how much PCM is produced. Bound
    // both backlog and work per turn after stalls; a suspended page is paused.
    elapsed = Math.min(elapsed + (time - lastTime) * playbackSpeed, sound.catchUpMs);
    lastTime = time;
    syncClock();
    try {
      let frames = 0;
      while (frames < 8 && performance.now() - time < 8) {
        const frameDuration = 1000 / machine.frame_rate();
        if (elapsed < frameDuration) break;
        rewind.beforeFrame(machine);
        machine.run_frame();
        const samples = machine.audio_samples();
        rewind.afterFrame(samples);
        sound.push(samples, machine.sample_rate(), playbackSpeed);
        // LCD mixes each emulated frame into its history. Clean and CRT only
        // need the latest frame when the browser is about to present it.
        if (display.tracksHistory) captureFrame();
        else framePending = true;
        elapsed -= frameDuration;
        frames++;
      }
      if (frames && !states.busy) rewindButton.disabled = !rewind.available;
      dirty ||= frames > 0;
      const remaining = (1000 / machine.frame_rate() - elapsed) / playbackSpeed;
      production = window.setTimeout(tick, Math.max(0, Math.min(8, remaining - (performance.now() - time))));
    } catch (error) { failed(error); }
  }
  function focusGame() {
    canvas.focus({ preventScroll: true });
    if (game.hasAttribute("data-touch")) {
      game.scrollIntoView({ block: "start", inline: "nearest" });
      return;
    }
    const bounds = game.getBoundingClientRect();
    const toolbarTop = toolbar.getBoundingClientRect().top;
    const scrollMargins = getComputedStyle(game);
    const safeTop = parseFloat(scrollMargins.scrollMarginTop);
    const height = window.innerHeight - safeTop - parseFloat(scrollMargins.scrollMarginBottom);
    // Match scrollIntoView's safe-area margins when deciding what fits together.
    const revealToolbar = toolbarTop < safeTop && bounds.bottom - toolbarTop <= height;
    const target = bounds.height <= height ? game : screenFrame;
    target.scrollIntoView({ block: revealToolbar ? "end" : "nearest", inline: "nearest" });
  }
  function applyOrientation() {
    const preference = orientationSelect.value;
    const next = preference === "horizontal" || preference === "vertical"
      ? preference : machine.orientation() === "vertical" ? "vertical" : "horizontal";
    if (orientation === next) return;
    clearKeys();
    orientation = next;
    game.dataset.orientation = orientation;
  }
  function load(name: string, bytes: Uint8Array, key: string) {
    persist();
    machine.load_rom(bytes); // Validation errors preserve the previous machine.
    display.resetHistory();
    machine.configure_rtc(rtcMode.value);
    loaded = { name, key };
    let savedOrientation: string | null = null;
    try { savedOrientation = localStorage.getItem(orientationKey(key)); } catch { /* Use Auto. */ }
    orientationSelect.value = savedOrientation === "horizontal" || savedOrientation === "vertical"
      ? savedOrientation : "auto";
    applyOrientation();
    element("rtc-notice").textContent = "";
    restoreClock();
    element("notice").textContent = "";
    const restored = saves.restore(key, machine.save_data().length);
    if (restored) machine.load_save(restored);
    faulted = false;
    errorStatus.textContent = "";
    draw();
    wantsPlayback = true;
  }
  function restart(model: string) {
    if (states.busy) return;
    readRevision++; // Invalidate any in-flight file read.
    loading = false;
    wantsPlayback = false;
    clearKeys();
    if (!running) persist();
    syncPlayback();
    errorStatus.textContent = "";
    try {
      machine.change_model(model);
      applyOrientation();
      display.resetHistory();
      draw();
      restoreConsole();
      faulted = false;
      wantsPlayback = loaded !== null;
      newTimeline();
      syncPlayback();
      if (running && !picker.open) focusGame();
    } catch (error) {
      errorStatus.textContent = `Could not reset: ${message(error)} Choose a compatible model or load another ROM.`;
    }
    display.present();
    refresh();
  }
  async function readROM(name: string, read: () => Promise<Uint8Array>, entry?: CartridgeEntry) {
    if (states.busy) return;
    const revision = ++readRevision;
    const visibleRevision = visibilityRevision;
    const sourceFocus = document.activeElement;
    let verified = !entry;
    clearKeys();
    loading = true;
    if (!faulted) errorStatus.textContent = "";
    syncPlayback();
    try {
      const bytes = await read();
      if (revision !== readRevision) return;
      const key = await romIdentity(bytes);
      if (revision !== readRevision) return;
      if (entry && key !== entry.key) throw new Error("Saved ROM identity mismatch.");
      verified = true;
      // An identical cartridge keeps its frame, playback state, and inserted name.
      if (key !== loaded?.key) {
        load(name, bytes, key);
        newTimeline();
      }
      void requestPersistentStorage();
      if (entry) picker.clearProblem(entry.key);
      else void picker.remember(key, name, bytes);
      if (visibleRevision === visibilityRevision && canFocusGame() && document.activeElement === sourceFocus) focusGame();
    } catch (error) {
      if (revision === readRevision) {
        if (entry && !verified) picker.readFailed(entry.key);
        else {
          errorStatus.textContent = `Could not load “${name}”: ${message(error)} Choose another ROM.`;
          if (visibleRevision === visibilityRevision && canFocusGame() && document.activeElement === loadButton) {
            loadButton.scrollIntoView({ block: "nearest", inline: "nearest" });
          }
        }
      }
    } finally {
      if (revision === readRevision) {
        loading = false;
        syncPlayback();
        checkpoint();
      }
    }
  }
  soundButton.addEventListener("click", () => {
    sound.setMuted(!sound.muted);
    if (!sound.muted) sound.unlock();
  });
  // A native range can change on touchstart, before the tap guard on touchend.
  volume.addEventListener("touchstart", event => {
    for (const touch of event.changedTouches) {
      if (isGameplaySurface(document.elementFromPoint(touch.clientX, touch.clientY))) {
        event.preventDefault();
      }
    }
  }, { passive: false });
  volume.addEventListener("input", () => {
    sound.setVolume(Number(volume.value));
    // Raising the level does not override an explicit mute preference.
    if (sound.volume > 0 && sound.needsUnlock) sound.unlock();
  });
  rtcMode.addEventListener("change", () => {
    if (!loaded || states.busy) return;
    persist();
    clearKeys();
    sound.flush();
    machine.configure_rtc(rtcMode.value);
    restoreClock();
    newTimeline();
  });
  orientationSelect.addEventListener("change", () => {
    if (!loaded || loading || states.busy) return;
    const key = orientationKey(loaded.key);
    try {
      if (orientationSelect.value === "auto") localStorage.removeItem(key);
      else localStorage.setItem(key, orientationSelect.value);
    } catch { /* Keep the live choice. */ }
    applyOrientation();
    if (framePending) captureFrame();
    sizeScreen();
  });
  window.setInterval(() => { if (!pageAway && !document.hidden && !rewind.active) persist(); }, 1000);
  window.setInterval(() => { if (running) checkpoint(); }, 5000);
  function suspendForDeparture() {
    visibilityRevision++;
    if (!running) {
      clearKeys();
      persist();
    }
    syncPlayback();
    checkpoint();
  }
  window.addEventListener("pagehide", event => {
    pageAway = true;
    if (!event.persisted) {
      readRevision++;
      loading = false;
    }
    suspendForDeparture();
  });
  window.addEventListener("pageshow", event => {
    if (!event.persisted || !pageAway) return;
    pageAway = false;
    syncPlayback();
    restoreWindowedView();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) suspendForDeparture();
    else {
      syncPlayback();
      restoreWindowedView();
    }
  });
  modelSelect.addEventListener("change", () => restart(modelSelect.value));
  resetButton.addEventListener("click", () => restart(machine.model()));
  pauseButton.addEventListener("click", () => {
    wantsPlayback = !wantsPlayback;
    clearKeys();
    if (wantsPlayback) sound.unlock();
    syncPlayback();
    checkpoint();
    if (running) canvas.focus({ preventScroll: true });
  });
  const picker = cartridgePicker(loadButton, () => {
    clearKeys();
    if (loading) {
      readRevision++;
      loading = false;
      syncPlayback();
    }
  }, () => {
    sound.unlock();
    romInput.click();
  }, entry => {
    if (isRomIdentity(entry.key)) sound.unlock();
    void readROM(entry.name, async () => (await readCartridge(entry.key)).bytes, entry);
  });
  const states = statePicker({
    scope: () => loaded && !loading ? `${loaded.key}:${machine.model()}` : null,
    canSave: () => !faulted && !rewind.active,
    onOpen: clearKeys,
    onLoad: clearKeys,
    onSelection: checkpoint,
    onBusy: refresh,
    maxBytes: max_snapshot_bytes(),
    async capture() {
      void requestPersistentStorage();
      syncClock();
      const timestamp = Date.now();
      const bytes = machine.capture_snapshot();
      const thumbnail = await stateThumbnail(machine.framebuffer(), orientation === "vertical");
      return { bytes, thumbnail, timestamp };
    },
    async inspect(bytes) {
      const candidate = machine.prepare_snapshot(bytes);
      try {
        return await stateThumbnail(candidate.framebuffer(), orientation === "vertical");
      } finally {
        candidate.free();
      }
    },
    restore(bytes) {
      // Prepare and apply in the same turn, before updating the player or scheduler.
      const candidate = machine.prepare_snapshot(bytes);
      machine.apply_snapshot(candidate, Date.now());
      clearKeys();
      sound.flush();
      display.resetHistory();
      faulted = false;
      errorStatus.textContent = "";
      dirty = false;
      draw();
      newTimeline();
      resetPacing();
      syncPlayback();
      if (running && canFocusGame()) canvas.focus({ preventScroll: true });
    },
  });
  romInput.addEventListener("change", () => {
    const file = romInput.files?.[0];
    romInput.value = "";
    if (!file) return;
    void readROM(file.name, async () => {
      if (file.size > maxRomBytes) throw new Error("Supported ROM size is at most 64 MiB (mapper dependent).");
      return new Uint8Array(await file.arrayBuffer());
    });
  });

  const sides = touchControls(game, clearKeys);
  function canFocusGame() {
    return !pageAway && !document.hidden && !help.open && !picker.open && !states.open && !sides.menu.open;
  }
  settingsButton.addEventListener("click", () => {
    clearKeys();
    help.showModal();
    syncPlayback();
  });
  element("help-close").addEventListener("click", () => help.close());
  help.addEventListener("close", () => {
    syncPlayback();
    if (canFocusGame()) (running ? canvas : settingsButton).focus({ preventScroll: true });
  });
  function toggleDebug(enabled: boolean) {
    debugToggle.checked = enabled;
    debugPanel.hidden = !enabled;
    updateDiagnostics();
  }
  debugToggle.addEventListener("change", () => toggleDebug(debugToggle.checked));
  element("debug-close").addEventListener("click", () => {
    toggleDebug(false);
    canvas.focus({ preventScroll: true });
  });
  // Read the actual core counter at most twice a second, outside frame execution.
  window.setInterval(() => {
    if (!document.hidden && debugPanel.querySelector("details")!.open) updateDiagnostics();
  }, 500);

  let windowedScroll: ScrollToOptions | undefined;
  let fullscreenExitPending = false;
  function restoreWindowedView() {
    if (!fullscreenExitPending || pageAway || document.hidden) return;
    fullscreenExitPending = false;
    if (canFocusGame()) {
      const trigger = fullscreenButton.closest("dialog:not([open])") ? element("more") : fullscreenButton;
      trigger.focus({ preventScroll: true });
    }
    if (windowedScroll) window.scrollTo(windowedScroll);
    windowedScroll = undefined;
  }
  fullscreenButton.addEventListener("click", async () => {
    clearKeys();
    const notice = element("fullscreen-status");
    function showFailure(message: string) {
      notice.textContent = message;
      // A repeated failure can reuse the previous, already faded animation.
      for (const animation of notice.getAnimations()) animation.currentTime = 0;
    }
    notice.textContent = "";
    if (!document.fullscreenEnabled || !game.requestFullscreen) {
      showFailure("Fullscreen is unavailable.");
      return;
    }
    windowedScroll = { left: window.scrollX, top: window.scrollY };
    try {
      await game.requestFullscreen();
    } catch {
      windowedScroll = undefined;
      showFailure("Could not enter fullscreen.");
    }
  });
  function exitFullscreen() {
    if (document.fullscreenElement === game) {
      void document.exitFullscreen().catch(() => {});
    }
  }
  exitFullscreenButton.addEventListener("click", exitFullscreen);
  const fullscreenViewport = game.querySelector(".fullscreen-viewport")!;
  const playerChrome = [...player.querySelectorAll<HTMLElement>(":scope > :not(#game)"), debugPanel];
  let gameplayFullscreen = false;
  document.addEventListener("fullscreenchange", () => {
    const active = document.fullscreenElement === game;
    if (active === gameplayFullscreen) return;
    gameplayFullscreen = active;
    syncWakeLock(true);
    if (active) fullscreenViewport.scrollTo(0, 0);
    // A dialog outside the fullscreen target may have opened during the request.
    const outsideDialogOpen = help.open || picker.open;
    if (active && outsideDialogOpen) exitFullscreen();
    for (const item of playerChrome) item.inert = active && !outsideDialogOpen;
    clearKeys();
    if (framePending) captureFrame();
    sizeScreen();
    if (active) {
      if (canFocusGame()) canvas.focus({ preventScroll: true });
    } else {
      fullscreenExitPending = true;
      restoreWindowedView();
    }
  });
  // Touch play always uses the largest whole-edge fit. Elsewhere
  // retain the integer preference and the existing 4× limit.
  function sizeScreen() {
    const vertical = orientation === "vertical";
    const fit = sides.update(gameplayFullscreen, vertical);
    const width = vertical ? 144 : 224;
    const height = vertical ? 224 : 144;
    const bounds = screenFrame.getBoundingClientRect();
    const left = Math.ceil(bounds.left);
    const top = Math.ceil(bounds.top);
    const spaceWidth = Math.max(0, Math.floor(bounds.right) - left);
    const spaceHeight = Math.max(0, Math.floor(bounds.bottom) - top);
    const available = Math.min(spaceWidth / width, spaceHeight / height);
    // 224 and 144 share a factor of 16. Fractional steps of 1/16 keep both
    // edges on whole CSS pixels, avoiding composited blur at rotated boundaries.
    const scale = !fit && available >= 2 ? Math.min(4, Math.floor(available)) : Math.floor(available * 16) / 16;
    const presentation = element("screen-presentation");
    presentation.style.width = `${width * scale}px`;
    presentation.style.height = `${height * scale}px`;
    presentation.style.left = `${left - bounds.left + Math.floor((spaceWidth - width * scale) / 2)}px`;
    presentation.style.top = `${top - bounds.top + Math.floor((spaceHeight - height * scale) / 2)}px`;
    display.resize(scale);
  }
  const resize = new ResizeObserver(sizeScreen);
  resize.observe(screenFrame);
  resize.observe(game);
  sides.touch.addEventListener("change", sizeScreen);
  window.addEventListener("resize", () => {
    if (sides.touch.matches) clearKeys();
    else clearGameInput();
  });

  matchMedia("(orientation: portrait)").addEventListener("change", () => syncWakeLock(true));
  function onGameInteraction(event: Event) {
    if (!event.isTrusted || !canFocusGame()) return;
    syncWakeLock(true);
    if (running && sound.needsUnlock) sound.unlock();
  }
  // Mouse presses grant activation on down, touch and pen on release.
  for (const control of [screenFrame, ...targets, speedButton, rewindButton]) {
    control.addEventListener("pointerdown", event => {
      if (event.pointerType === "mouse" && event.button === 0) onGameInteraction(event);
    });
    control.addEventListener("pointerup", event => {
      if (event.pointerType !== "mouse" && event.button === 0) onGameInteraction(event);
    });
  }
  speedSelect.addEventListener("change", event => {
    if (!speedOptions.has(speedSelect.value)) return;
    onGameInteraction(event);
    selectedSpeed = speedSelect.value;
    try { localStorage.setItem(speedPreference, selectedSpeed); } catch { /* Keep the live choice. */ }
    speedButton.toggleAttribute("data-slow", Number(selectedSpeed) < 1);
    updateSpeed();
    if (document.activeElement === speedSelect && running && canFocusGame()) {
      canvas.focus({ preventScroll: true });
    }
  });
  function beginTouch(event: PointerEvent, target: HTMLElement) {
    if (target === rewindButton ? rewindButton.disabled : !running || rewind.active) return false;
    if (!canFocusGame() || event.button !== 0) return false;
    event.preventDefault();
    // The two hold controls still receive their own pointerdown events,
    // which can be retargeted from a nearby gap.
    if ((target === speedButton || target === rewindButton)
      && !target.contains(document.elementFromPoint(event.clientX, event.clientY))) return false;
    if (target !== speedButton || document.activeElement !== speedButton) canvas.focus({ preventScroll: true });
    target.setPointerCapture(event.pointerId);
    return true;
  }
  rewindButton.addEventListener("pointerdown", event => {
    if (!beginTouch(event, rewindButton)) return;
    rewindPointers.add(event.pointerId);
    updateRewind();
  });
  rewindButton.addEventListener("pointerup", event => {
    if (rewindPointers.delete(event.pointerId)) updateRewind();
  });
  for (const type of ["pointercancel", "lostpointercapture"] as const) {
    rewindButton.addEventListener(type, event => {
      if (rewindPointers.has(event.pointerId)) clearKeys();
    });
  }
  speedButton.addEventListener("pointerdown", event => {
    if (!beginTouch(event, speedButton)) return;
    speedPointers.add(event.pointerId);
    updateSpeed();
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
    speedButton.addEventListener(type, event => {
      if (speedPointers.delete(event.pointerId)) updateSpeed();
    });
  }

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && gameplayFullscreen && !help.open && !picker.open && !states.open && !sides.menu.open) {
      exitFullscreen();
      return;
    }
    if (!canFocusGame() || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = document.activeElement;
    const shortcut = target === speedSelect
      || !(target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select")));
    const rewindActivation = target === rewindButton && (event.code === "Enter" || event.code === "Space");
    if (!rewindButton.disabled && !event.shiftKey && ((event.code === "KeyR" && shortcut) || rewindActivation)) {
      event.preventDefault();
      if (!event.repeat) {
        onGameInteraction(event);
        if (target === speedSelect || target === speedButton) canvas.focus({ preventScroll: true });
        rewindKeys.add(event.code);
        updateRewind();
      }
      return;
    }
    if (!running || rewind.active) return;
    const speedShortcut = event.code === "KeyF" && shortcut;
    const speedActivation = target === speedButton && (event.code === "Enter" || event.code === "Space");
    if (!event.shiftKey && (speedShortcut || speedActivation || speedKeys.has(event.code))) {
      event.preventDefault();
      if (!event.repeat) {
        onGameInteraction(event);
        if (target === speedSelect) canvas.focus({ preventScroll: true });
        speedKeys.add(event.code);
        updateSpeed();
      }
      return;
    }
    if ((target !== canvas && target !== speedButton && target !== rewindButton) || !(event.code in bindings)
      || (event.code === "Enter" && (target !== canvas || (event.repeat && !pressed.has(event.code))))) return;
    event.preventDefault();
    if (!event.repeat) onGameInteraction(event);
    pressed.add(event.code);
    updateButtons();
  });
  window.addEventListener("keyup", (event) => {
    if (rewindKeys.delete(event.code)) {
      event.preventDefault();
      updateRewind();
    }
    if (speedKeys.delete(event.code)) {
      event.preventDefault();
      updateSpeed();
    }
    if (!pressed.delete(event.code)) return;
    event.preventDefault();
    updateButtons();
  });
  function clearGameInputOnFocusExit(event: FocusEvent) {
    const next = event.relatedTarget;
    if (next !== canvas && !(next instanceof Node && speedControls.contains(next))) {
      clearGameInput();
      finishRewind(false);
    }
  }
  canvas.addEventListener("blur", clearGameInputOnFocusExit);
  speedControls.addEventListener("focusout", clearGameInputOnFocusExit);

  // Only blank controller surfaces can extend a group. Split shared gaps
  // by distance to the displayed edges, within roughly a thumb's width.
  function landingGroup(hit: Element | null, x: number, y: number) {
    if (!hit?.matches(".fullscreen-layout, .left-side, .right-side, .side-actions")) return null;
    let nearest = null;
    let distance = Infinity;
    for (const group of groups) {
      const box = group.getBoundingClientRect();
      if (!box.width) continue;
      const gap = Math.hypot(Math.max(box.left - x, x - box.right, 0), Math.max(box.top - y, y - box.bottom, 0));
      if (gap < distance && gap <= Math.min(36, box.width * 0.3)) {
        nearest = group;
        distance = gap;
      }
    }
    return nearest;
  }
  // Gaps have no touch-action rule. Block panning only for a landing,
  // leaving the rest of the page and the native controls scrollable.
  game.addEventListener("touchstart", event => {
    if (!running || rewind.active || !event.cancelable || !canFocusGame()) return;
    for (const { clientX: x, clientY: y } of event.changedTouches) {
      const group = landingGroup(document.elementFromPoint(x, y), x, y);
      if (group && (group !== face || slide.checked)) event.preventDefault();
    }
  }, { passive: false });

  function groupMask(owner: HTMLElement, hit: Element | null) {
    if (!owner.contains(hit)) return 0;
    if (hit === pair) return 4 | 8;
    return hit instanceof HTMLButtonElement ? Number(hit.dataset.button) : 0;
  }
  // Wide touches can be retargeted before pointerdown, even to a sibling.
  // Choose the owner once from physical coordinates, then capture on it.
  player.addEventListener("pointerdown", event => {
    const hit = document.elementFromPoint(event.clientX, event.clientY);
    const owner = targets.find(target => target.contains(hit)) ?? landingGroup(hit, event.clientX, event.clientY);
    if (!owner) return;
    const stick = sticks.find(stick => stick.pad === owner && !stick.region.hidden);
    if (stick) {
      stick.begin(event);
      return;
    }
    const mask = groupMask(owner, hit);
    if (owner === face && !slide.checked && !mask) return;
    if (!beginTouch(event, owner)) return;
    pointers.set(event.pointerId, { owner, mask });
    updateButtons();
  }, true);

  for (const owner of targets) {
    owner.addEventListener("click", event => event.preventDefault());
    owner.addEventListener("pointermove", event => {
      const pointer = pointers.get(event.pointerId);
      if (pointer?.owner !== owner || owner === start || (owner === face && !slide.checked)) return;
      const mask = groupMask(owner, document.elementFromPoint(event.clientX, event.clientY));
      if (mask === pointer.mask) return;
      pointer.mask = mask;
      updateButtons();
    });
    const release = (event: PointerEvent) => {
      if (pointers.get(event.pointerId)?.owner === owner) {
        pointers.delete(event.pointerId);
        updateButtons();
      }
    };
    owner.addEventListener("pointerup", release);
    owner.addEventListener("pointercancel", release);
    owner.addEventListener("lostpointercapture", release);
  }
  for (const button of touchButtons) {
    // Also make the on-screen controls usable with keyboard activation.
    button.addEventListener("keydown", (event) => {
      if (running && !help.open && !states.open && (event.code === "Space" || event.code === "Enter")) {
        event.preventDefault();
        if (!event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey) onGameInteraction(event);
        activated.set(event.code, button);
        updateButtons();
      }
    });
    button.addEventListener("keyup", (event) => {
      if (event.code === "Space" || event.code === "Enter") {
        event.preventDefault();
        activated.delete(event.code);
        updateButtons();
      }
    });
    button.addEventListener("blur", clearGameInput);
  }
  window.addEventListener("blur", clearKeys);

  async function reopen() {
    try {
      const session = readSession();
      if (!session) return;
      const { bytes, name } = await readCartridge(session.key);
      if (await romIdentity(bytes) !== session.key) throw new Error("ROM identity mismatch.");
      machine.change_model(session.model);
      restoreConsole();
      rtcMode.value = session.clock;
      load(name, bytes, session.key);
      wantsPlayback = session.playing;
      timeline = session.timeline;
      if (session.target) {
        try { await states.restoreTarget(session.target); }
        catch { sessionNotice("Saved target unavailable. New state selected."); }
      }
      try {
        const saved = await readCheckpoint(timeline);
        // Compare both clocks at the same wall time. Resume preserves time
        // away and in-flight commands, while explicit loads rebase to now.
        const now = Date.now();
        machine.sync_rtc(now);
        const native = () => [machine.save_data(), machine.console_data(), machine.rtc_data()];
        const current = native();
        installChecked(saved.bytes, saved.time, () => {
          machine.sync_rtc(now);
          if (native().some((data, i) => data.length !== current[i].length
            || data.some((byte, j) => byte !== current[i][j]))) throw new Error("Native data changed.");
        });
      } catch {
        sessionNotice("Could not resume the checkpoint. Opened the game with current save data.");
        timeline = crypto.randomUUID();
      }
    } catch {
      sessionNotice("Last game unavailable. Insert a cartridge to play.");
    }
  }
  await reopen();
  initializing = false;
  display.resetHistory();
  draw();
  toggleDebug(false);
  for (const control of [modelSelect, effectSelect, speedSelect, loadButton, settingsButton, fullscreenButton, soundButton, volume]) control.disabled = false;
  refreshSound();
  syncPlayback();
}

function initialize() {
  void main().catch((error: unknown) => {
    romStatus.textContent = "Emulator unavailable";
    romStatus.classList.add("visually-hidden");
    errorStatus.textContent = `Could not initialize the player: ${message(error)} Retry initialization or reload the page.`;
    retryButton.hidden = false;
  });
}
retryButton.addEventListener("click", initialize);
initialize();

if (import.meta.env.PROD && navigator.serviceWorker) {
  const base = import.meta.env.BASE_URL;
  void navigator.serviceWorker.register(`${base}service-worker.js`, { scope: base })
    .catch(error => console.warn("Could not enable offline play:", error));
}
