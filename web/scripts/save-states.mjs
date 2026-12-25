import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { transformWithOxc } from 'vite';
import { chooseRemembered, openCartridges } from './rom-library.mjs';
import { installPlayerClock, stepPlayerClock } from './player-clock.mjs';

const databaseName = 'wonderswan-rust:save-states';
const fixture = async name => ({
  name: `${name}.ws`,
  mimeType: 'application/octet-stream',
  buffer: await readFile(new URL(`../../fixtures/generated/${name}.ws`, import.meta.url)),
});
const saveSlot = file => `wonderswan:save:v1:${createHash('sha256').update(file.buffer).digest('hex')}`;
const status = (page, selector, text) => page.waitForFunction(
  ({ selector, text }) => document.querySelector(selector).textContent.includes(text),
  { selector, text }, { polling: 30 },
);
const stateIdle = page => page.locator('#state-picker[aria-busy="false"]').waitFor({ state: 'attached' });
const choices = page => page.locator('#state-list .state-choice');

async function localRom(page, file) {
  await openCartridges(page);
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#open-local-rom').click();
  await (await chooser).setFiles(file);
  await status(page, '#rom-status', 'Running');
  await page.evaluate(stepPlayerClock, 0);
  await page.evaluate(stepPlayerClock, 70);
}

async function picker(page, touch = false) {
  await page.locator('#select-state')[touch ? 'tap' : 'click']();
  await stateIdle(page);
  await page.locator('#state-picker').waitFor({ state: 'visible' });
}

async function clickSave(page) {
  await page.locator('#save-state').click();
  await status(page, '#state-status', 'Save state saved.');
  await stateIdle(page);
}

async function clickLoad(page) {
  await page.locator('#load-state').click();
  await status(page, '#state-status', 'Save state loaded.');
  await stateIdle(page);
}

async function fullscreenChecks(page, rom) {
  const scope = `${saveSlot(rom)}:crystal`;
  const frame = () => page.locator('#screen').evaluate(canvas => canvas.toDataURL());
  const selected = () => page.locator('#state-selection').textContent();
  const active = () => page.evaluate(() => document.fullscreenElement?.id);
  const focus = () => page.evaluate(() => document.activeElement.id);
  async function play(key, time) {
    await page.locator('#screen').focus();
    await page.keyboard.down(key);
    await page.evaluate(stepPlayerClock, time);
    await page.keyboard.up(key);
  }

  await localRom(page, rom);
  const firstFrame = await frame();
  await clickSave(page);
  const firstSelection = await selected();
  const firstHistory = await history(page, 'list', scope);
  await page.locator('#game').evaluate(game => {
    const request = game.requestFullscreen;
    game.requestFullscreen = function () {
      game.requestFullscreen = request;
      const entering = request.call(this);
      document.querySelector('#select-state').click();
      return entering;
    };
  });
  await page.locator('#fullscreen').click();
  await page.waitForFunction(() => document.fullscreenElement?.id === 'game'
    && document.querySelector('.fullscreen-management #select-state'), undefined, { polling: 30 });
  await stateIdle(page);
  assert.equal(await focus(), 'state-close', 'the picker keeps focus during fullscreen entry');
  assert.ok(await page.locator('#state-close').evaluate(button => {
    const box = button.getBoundingClientRect();
    return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === button;
  }), 'the dialog stays above gameplay during fullscreen entry');
  assert.equal(await selected(), firstSelection);
  await page.keyboard.press('Tab');
  assert.equal(await focus(), 'state-new');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('.is-pressed').count(), 0);
  await page.keyboard.press('Escape');
  await page.locator('#state-picker').waitFor({ state: 'hidden' });
  assert.equal(await active(), 'game');
  assert.equal(await focus(), 'select-state');

  await picker(page);
  await page.locator('#state-new').click();
  assert.equal(await selected(), 'New state');
  assert.equal(await page.locator('#load-state').isDisabled(), true);
  assert.equal(await frame(), firstFrame);
  assert.deepEqual(await history(page, 'list', scope), firstHistory);
  await play('ArrowRight', 120);
  const secondFrame = await frame();
  assert.notEqual(secondFrame, firstFrame);
  await page.evaluate(() => { window.stateNow += 1000; });
  await clickSave(page);
  assert.equal(await focus(), 'save-state');
  const afterSave = await history(page, 'list', scope);
  assert.equal(afterSave.length, 2);
  await play('ArrowUp', 170);
  const overwrittenFrame = await frame();
  assert.notEqual(overwrittenFrame, secondFrame);
  await page.evaluate(() => { window.stateNow += 1000; });
  await clickSave(page);
  const afterOverwrite = await history(page, 'list', scope);
  assert.deepEqual(afterOverwrite.map(entry => entry.id), afterSave.map(entry => entry.id));
  const overwrittenSelection = await selected();

  await picker(page);
  await page.getByRole('button', { name: firstSelection, exact: true }).click();
  assert.equal(await frame(), overwrittenFrame, 'selection leaves the guest frame intact');
  await clickLoad(page);
  assert.equal(await frame(), firstFrame);
  assert.equal(await focus(), 'screen');
  assert.equal(await active(), 'game');
  await status(page, '#rom-status', 'Running');
  assert.deepEqual(await history(page, 'list', scope), afterOverwrite, 'Load creates no backup');

  await picker(page);
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: `Export ${overwrittenSelection}` }).click();
  const exported = await readFile(await (await downloading).path());
  await importState(page, exported);
  await status(page, '#state-picker-status', 'Save state imported.');
  const remove = page.getByRole('button', { name: /^Delete Imported state/ });
  await remove.click();
  const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
  assert.equal(await cancel.evaluate(button => document.activeElement === button), true);
  await cancel.click();
  assert.equal(await choices(page).count(), 3);
  await remove.click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await status(page, '#state-picker-status', 'Save state deleted.');
  assert.deepEqual(await history(page, 'list', scope), afterOverwrite);
  assert.equal(await active(), 'game');

  const chooser = page.waitForEvent('filechooser');
  await page.locator('#state-import').click();
  await (await chooser).setFiles([]);
  assert.equal(await focus(), 'state-import');
  const pending = page.waitForEvent('filechooser');
  await page.locator('#state-import').click();
  const file = await pending;
  await page.evaluate(() => document.exitFullscreen());
  await page.waitForFunction(() => !document.fullscreenElement && !document.querySelector('.brand').inert,
    undefined, { polling: 30 });
  assert.equal(await focus(), 'state-import');
  await file.setFiles({ name: 'export.wsstate', mimeType: 'application/octet-stream', buffer: exported });
  await status(page, '#state-picker-status', 'Save state imported.');
  assert.equal(await selected(), firstSelection);
  assert.equal(await choices(page).count(), 3);
  await page.locator('#state-close').click();
  assert.equal(await focus(), 'select-state');
  await picker(page);
  await page.getByRole('button', { name: overwrittenSelection, exact: true }).click();
  await clickLoad(page);
  assert.equal(await frame(), overwrittenFrame, 'windowed Load restores the fullscreen overwrite');
}

async function importState(page, bytes) {
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#state-import').click();
  await (await chooser).setFiles({ name: 'export.wsstate', mimeType: 'application/octet-stream', buffer: bytes });
  await stateIdle(page);
}

async function history(page, operation, scope) {
  return page.evaluate(async ({ name, operation, scope }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const tx = db.transaction(['metadata', 'snapshots'], operation === 'list' ? 'readonly' : 'readwrite');
      const metadata = tx.objectStore('metadata');
      const bodies = tx.objectStore('snapshots');
      const all = metadata.getAll();
      if (operation === 'seed') {
        all.onsuccess = () => {
          const base = all.result.find(entry => entry.scope === scope);
          // Populate the real index with a second page. Browsing needs no bodies.
          for (let i = 1; i <= 21; i++) {
            metadata.put({ ...base, id: `test-${i}`, timestamp: base.timestamp - i });
          }
        };
      }
      if (operation === 'remove') {
        all.onsuccess = () => {
          const { id } = all.result.find(entry => entry.scope === scope);
          metadata.delete([scope,id]);
          bodies.delete([scope,id]);
        };
      }
      if (operation === 'corrupt') {
        all.onsuccess = () => {
          const entry = all.result.find(entry => entry.scope === scope && !entry.label);
          bodies.put(new Uint8Array([1, 2, 3]), [scope, entry.id]);
        };
      }
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      return all.result.filter(entry => entry.scope === scope)
        .map(({ id, timestamp, label, thumbnail }) => ({ id, timestamp, label, size: thumbnail.size }));
    } finally { db.close(); }
  }, { name: databaseName, operation, scope });
}

async function checkThumbnail(page, vertical) {
  const result = await page.evaluate(async vertical => {
    const image = document.querySelector('#state-list img');
    await image.decode();
    const frame = document.querySelector('#screen');
    const screenshot = document.createElement('canvas');
    screenshot.width = image.naturalWidth;
    screenshot.height = image.naturalHeight;
    const ctx = screenshot.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const expected = frame.getContext('2d').getImageData(0, 0, 224, 144).data;
    const actual = ctx.getImageData(0, 0, screenshot.width, screenshot.height).data;
    return {
      width: screenshot.width, height: screenshot.height,
      varying: expected.some(byte => byte < 255),
      equal: expected.every((byte, i) => {
        if (!vertical) return byte === actual[i];
        const pixel = i >> 2;
        const rotated = ((223 - pixel % 224) * 144 + Math.floor(pixel / 224)) * 4 + (i & 3);
        return byte === actual[rotated];
      }),
    };
  }, vertical);
  assert.deepEqual(result, vertical
    ? { width: 144, height: 224, varying: true, equal: true }
    : { width: 224, height: 144, varying: true, equal: true });
}

function observeStorage() {
  window.stateNow = Number(sessionStorage.getItem("test-clock") ?? 10_000);
  Date.now = () => window.stateNow;
  const interval = window.setInterval;
  window.setInterval = (callback, delay, ...args) => {
    if (delay === 1000) { window.stateAutosave = callback; return 0; }
    if (delay === 5000) { window.checkpoint = callback; return 0; }
    return interval(callback, delay, ...args);
  };
  const write = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (key === window.failNativeKey) {
      window.failNativeKey = null;
      throw new DOMException('Injected native write failure', 'QuotaExceededError');
    }
    write.call(this, key, value);
  };
  window.stateReads = 0;
  window.stateWrites = 0;
  const read = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (...args) {
    if (this.name === 'snapshots') window.stateReads++;
    return read.apply(this, args);
  };
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (...args) {
    const request = put.apply(this, args);
    if (this.name === 'checkpoint') {
      this.transaction.addEventListener('complete', () => { window.lastCheckpoint = args[0].timeline; });
      if (window.failCheckpoint) request.addEventListener('success', () => this.transaction.abort(), { once: true });
    }
    if (this.name === 'snapshots') {
      window.stateWrites++;
      if (window.failStateWrite) {
        window.failStateWrite = false;
        request.addEventListener('success', () => this.transaction.abort(), { once: true });
      }
    }
    return request;
  };
}

function observeLiveRtc() {
  // Read the actual player clock without sampling wall time or triggering autosave.
  const wrap = result => {
    const exports = { ...result.instance.exports };
    const read = exports.webmachine_rtc_data;
    exports.webmachine_rtc_data = machine => {
      window.readLiveRtc = () => {
        const [ptr, length] = read(machine);
        const bytes = Array.from(new Uint8Array(exports.memory.buffer, ptr, length));
        exports.__wbindgen_free(ptr, length, 1);
        return bytes;
      };
      return read(machine);
    };
    return { ...result, instance: { exports } };
  };
  const streaming = WebAssembly.instantiateStreaming.bind(WebAssembly);
  WebAssembly.instantiateStreaming = async (...args) => wrap(await streaming(...args));
  const instantiate = WebAssembly.instantiate.bind(WebAssembly);
  WebAssembly.instantiate = async (...args) => {
    const result = await instantiate(...args);
    return result.instance ? wrap(result) : result;
  };
}

async function withPlayer(browser, base, errors, run, options) {
  const context = await browser.newContext(options);
  await context.addInitScript(installPlayerClock);
  await context.addInitScript(observeStorage);
  await context.addInitScript(observeLiveRtc);
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(base);
    await page.locator('#load-rom:not(:disabled)').waitFor();
    await run(page);
  } finally { await context.close(); }
}

async function persistenceChecks(page, rom) {
  await page.addInitScript(() => {
    window.storageCalls = [];
    Object.defineProperty(navigator, 'storage', { configurable: true, value: {
      async persisted() {
        window.storageCalls.push('persisted');
        return window.persistenceMode === 'already';
      },
      async persist() {
        window.storageCalls.push('persist');
        if (window.persistenceMode === 'rejected') throw new Error('Persistence unavailable');
        if (window.persistenceMode === 'pending') return new Promise(() => {});
        return window.persistenceMode === 'granted';
      },
    } });
  });
  const calls = () => page.evaluate(() => window.storageCalls);
  for (const mode of ['denied', 'granted', 'already', 'rejected', 'pending', 'unavailable']) {
    await page.reload();
    await page.locator('#load-rom:not(:disabled)').waitFor();
    assert.deepEqual(await calls(), [], 'startup does not request persistence');
    await page.evaluate(mode => {
      window.persistenceMode = mode;
      if (mode === 'unavailable') Object.defineProperty(navigator, 'storage', { value: undefined });
    }, mode);
    if (mode === 'denied') {
      await localRom(page, rom);
    } else {
      await chooseRemembered(page, rom.name);
      await status(page, '#rom-status', 'Running');
    }
    const expected = mode === 'unavailable' ? [] : mode === 'already' ? ['persisted'] : ['persisted', 'persist'];
    assert.deepEqual(await calls(), expected, mode);
    if (mode === 'granted') {
      await picker(page);
      await choices(page).click();
      await clickLoad(page);
    }
    await clickSave(page);
    assert.deepEqual(await calls(), expected, 'saving does not repeat the request');
    if (mode === 'unavailable') {
      // Expose only persist() at Save time to isolate the explicit save trigger.
      await page.evaluate(() => Object.defineProperty(navigator, 'storage', { value: {
        async persist() { window.storageCalls.push('persist'); return true; },
      } }));
      await clickSave(page);
      assert.deepEqual(await calls(), ['persist']);
    }
  }
  console.log('Best-effort persistence on local import, remembered reopen and explicit Save passed');
}

async function pickerChecks(page, horizontal, vertical) {
  const scope = `${saveSlot(horizontal)}:crystal`;
  const frame = () => page.locator('#screen').evaluate(canvas => canvas.toDataURL());
  assert.equal(await page.locator('#load-state').isDisabled(), true);
  await localRom(page, horizontal);
  assert.equal(await page.locator('#state-selection').textContent(), 'New state');
  const firstFrame = await frame();
  await clickSave(page);
  const initial = await history(page, 'list', scope);
  assert.equal(initial.length, 1);
  await page.locator('#select-state').focus();
  await page.keyboard.press('Enter');
  await stateIdle(page);
  assert.equal(await choices(page).getAttribute('aria-pressed'), 'true');
  await checkThumbnail(page, false);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#select-state').evaluate(button => document.activeElement === button), true);
  await page.locator('#screen').focus();
  await page.keyboard.down('ArrowRight');
  await page.evaluate(stepPlayerClock, 120);
  await page.keyboard.up('ArrowRight');
  const changedFrame = await frame();
  assert.notEqual(changedFrame, firstFrame);
  await page.locator('#pause').click();
  await status(page, '#rom-status', 'Paused');

  // Database failure preserves ID, timestamp, and screenshot of the selected target.
  await page.evaluate(() => { window.stateNow += 1000; window.failStateWrite = true; });
  await page.locator('#save-state').click();
  await status(page, '#state-status', 'Could not save state.');
  assert.match(await page.locator('#state-status').textContent(), /free device space and retry/);
  assert.deepEqual(await history(page, 'list', scope), initial);
  await clickLoad(page);
  assert.equal(await frame(), firstFrame);
  assert.deepEqual(await history(page, 'list', scope), initial);
  await page.locator('#pause').click();
  await page.keyboard.down('ArrowUp');
  await page.evaluate(stepPlayerClock, 0);
  await page.evaluate(stepPlayerClock, 70);
  await page.keyboard.up('ArrowUp');
  await page.locator('#pause').click();
  await clickSave(page);
  const overwrittenFrame = await frame();
  assert.notEqual(overwrittenFrame, firstFrame);
  const overwritten = await history(page, 'list', scope);
  assert.equal(overwritten.length, 1);
  assert.equal(overwritten[0].id, initial[0].id);
  assert.ok(overwritten[0].timestamp > initial[0].timestamp);

  await picker(page);
  await checkThumbnail(page, false);
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: /^Export / }).click();
  const exported = await readFile(await (await downloading).path());
  assert.equal(exported.subarray(0, 8).toString(), 'WSRSTATE');
  await importState(page, exported);
  await status(page, '#state-picker-status', 'Save state imported.');
  assert.equal(await choices(page).count(), 2);
  const importedHistory = await history(page, 'list', scope);
  assert.equal(await page.locator('#state-list [aria-pressed="true"]').count(), 1);
  const selected = await page.locator('#state-selection').textContent();
  await importState(page, Buffer.from('bad snapshot'));
  await status(page, '#state-picker-status', 'Invalid save-state file');
  assert.equal(await page.locator('#state-selection').textContent(), selected);
  assert.equal(await choices(page).count(), 2);
  await page.locator('#state-new').click();
  assert.equal(await page.locator('#load-state').isDisabled(), true);
  await picker(page);
  const imported = choices(page).filter({ hasText: 'Imported state' });
  await imported.focus();
  await page.keyboard.press('Enter');
  await status(page, '#rom-status', 'Paused');
  assert.equal(await frame(), overwrittenFrame);

  // The selected destination and scope survive a console switch during the session.
  await page.locator('#model').selectOption('color');
  assert.equal(await page.locator('#state-selection').textContent(), 'New state');
  await picker(page);
  assert.equal(await choices(page).count(), 0);
  await page.locator('#state-close').click();
  await page.locator('#model').selectOption('crystal');
  assert.match(await page.locator('#state-selection').textContent(), /Imported state/);
  const resetFrame = await frame();
  assert.notEqual(resetFrame, overwrittenFrame);
  await picker(page);
  await choices(page).filter({ hasText: 'Imported state' }).click();
  assert.equal(await frame(), resetFrame, 'selection alone leaves the reset frame intact');
  await clickLoad(page);
  await status(page, '#rom-status', 'Running');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await status(page, '#rom-status', 'Paused');
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await status(page, '#rom-status', 'Running');
  await page.evaluate(stepPlayerClock, 0);
  await page.evaluate(stepPlayerClock, 40);
  await page.locator('#pause').click();
  await status(page, '#rom-status', 'Paused');
  await clickLoad(page);
  assert.equal(await page.locator('#pause').textContent(), 'Resume');
  assert.equal(await frame(), overwrittenFrame);
  assert.deepEqual(await history(page, 'list', scope), importedHistory);

  await picker(page);
  await page.getByRole('button', { name: /^Delete Imported state/ }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await choices(page).count(), 2);
  await page.getByRole('button', { name: /^Delete Imported state/ }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await status(page, '#state-picker-status', 'Save state deleted.');
  assert.equal(await choices(page).count(), 1);
  await page.locator('#state-close').click();
  assert.equal(await page.locator('#load-state').isDisabled(), true);

  await localRom(page, vertical);
  assert.deepEqual(await history(page, 'list', scope), overwritten);
  await picker(page);
  assert.equal(await choices(page).count(), 0);
  await page.locator('#state-new').click();
  await clickSave(page);
  assert.equal((await history(page, 'list', `${saveSlot(vertical)}:crystal`)).length, 1);
  await picker(page);
  await checkThumbnail(page, true);
  await page.locator('#state-close').click();
  await page.reload();
  await chooseRemembered(page, horizontal.name);
  await status(page, '#rom-status', 'Running');
  await page.locator('#pause').click();
  await picker(page);
  assert.equal(await choices(page).count(), 1);
  await choices(page).click();
  await history(page, 'corrupt', scope);
  const beforeInvalidLoad = await frame();
  await page.locator('#load-state').click();
  await status(page, '#state-status', 'Invalid save-state file');
  assert.equal(await page.locator('#pause').textContent(), 'Resume');
  assert.equal(await frame(), beforeInvalidLoad);
  assert.deepEqual(await history(page, 'list', scope), overwritten);

  await history(page, 'seed', scope);
  const before = await page.evaluate(() => window.stateReads);
  await picker(page);
  assert.equal(await choices(page).count(), 20);
  await page.locator('#state-older').click();
  await stateIdle(page);
  assert.equal(await choices(page).count(), 2);
  await page.locator('#state-newer').click();
  await stateIdle(page);
  assert.equal(await choices(page).count(), 20);
  assert.equal(await page.evaluate(() => window.stateReads), before);
}

async function rtcLoadChecks(page, file) {
  const romKey = saveSlot(file);
  const scope = `${romKey}:crystal`;
  const rtcKey = romKey.replace(':save:', ':rtc:');
  const storedSave = () => page.evaluate(key => localStorage.getItem(key), romKey);
  const storedClock = () => page.evaluate(key => {
    const data = atob(JSON.parse(localStorage.getItem(key)).data);
    return Array.from(data, byte => byte.charCodeAt(0));
  }, rtcKey);
  const liveClock = () => page.evaluate(() => window.readLiveRtc());
  const autosave = () => page.evaluate(() => window.stateAutosave());

  await localRom(page, file);
  await page.locator('#pause').click();
  await clickSave(page);
  const initial = await history(page, 'list', scope);
  const capturedSave = await storedSave();
  const capturedClock = await storedClock();
  assert.deepEqual(capturedClock.slice(8, 11), [0, 0, 0]);

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.stateNow += 60_500;
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
    window.failStateWrite = true;
  });
  assert.deepEqual(await liveClock(), capturedClock, 'the paused clock has yet to sample the elapsed time');
  await clickLoad(page);
  const rebasedClock = await liveClock();
  assert.deepEqual(rebasedClock.slice(0, 16), capturedClock.slice(0, 16), 'Load restores the guest clock');
  assert.notDeepEqual(rebasedClock.slice(16), capturedClock.slice(16), 'Load rebases the host anchor');
  assert.equal(await page.locator('#pause').textContent(), 'Resume');
  assert.deepEqual(await storedClock(), capturedClock);
  await page.evaluate(() => { window.stateNow += 2_000; });
  await autosave();
  assert.deepEqual((await storedClock()).slice(8, 11), [0, 0, 2], 'only elapsed time since Load advances the clock');

  // Reset and play until the original fixture writes a newer boot count to SRAM.
  await page.locator('#reset').click();
  await page.evaluate(stepPlayerClock, 0);
  await page.evaluate(stepPlayerClock, 70);
  await autosave();
  const newerSave = await storedSave();
  assert.equal(Buffer.from(newerSave, 'base64')[0], Buffer.from(capturedSave, 'base64')[0] + 1);
  await page.evaluate(key => { window.failNativeKey = key; }, romKey);
  await clickLoad(page);
  assert.equal(await page.locator('#pause').textContent(), 'Pause');
  assert.deepEqual((await liveClock()).slice(0, 16), capturedClock.slice(0, 16));
  assert.equal(await storedSave(), newerSave);
  await autosave();
  await status(page, '#notice', 'Local save storage is unavailable or full.');
  assert.match(await page.locator('#notice').textContent(), /free device space.*retry automatically/);
  assert.equal(await storedSave(), newerSave);
  await autosave();
  assert.equal(await storedSave(), capturedSave);
  assert.deepEqual(await storedClock(), await liveClock());
  assert.deepEqual(await history(page, 'list', scope), initial);
  assert.deepEqual(await page.evaluate(() => [window.stateWrites, window.failStateWrite]), [1, true]);
}

async function eepromLoadChecks(page, file, key, offset) {
  const scope = `${saveSlot(file)}:crystal`;
  const data = () => page.evaluate(key => localStorage.getItem(key), key);
  const count = record => Buffer.from(record, 'base64')[offset];
  await localRom(page, file);
  await page.locator('#pause').click();
  await clickSave(page);
  const initial = await history(page, 'list', scope);
  const captured = await data();
  assert.equal(count(captured), 1);
  await page.locator('#reset').click();
  await page.evaluate(stepPlayerClock, 0);
  await page.evaluate(stepPlayerClock, 70);
  await page.locator('#pause').click();
  const newer = await data();
  assert.equal(count(newer), 2);
  await clickLoad(page);
  assert.equal(await data(), newer);
  await page.evaluate(() => window.stateAutosave());
  assert.equal(await data(), captured);
  assert.deepEqual(await history(page, 'list', scope), initial);
  assert.equal(await page.evaluate(() => window.stateWrites), 1);
}

async function touchChecks(page, horizontal, vertical) {
  await page.locator('#more').tap();
  await page.locator('#x-input').selectOption('dpad');
  await page.locator('#y-input').selectOption('dpad');
  await page.locator('#menu-close').tap();
  for (const [width, height] of [[375, 812], [812, 375], [320, 568]]) {
    await page.setViewportSize({ width, height });
    for (const rom of [horizontal, vertical]) {
      await localRom(page, rom);
      await picker(page, true);
      const close = page.locator('#state-close');
      const box = await close.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= height);
      await page.touchscreen.tap(2, 2); // Outside the dialog and away from gameplay controls.
      await page.locator('#state-picker').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#load-state').isDisabled(), true);
      const controls = await page.locator('[data-button]').all();
      assert.equal(controls.length, 11);
      for (const control of controls) {
        await control.scrollIntoViewIfNeeded();
        const hit = await control.evaluate(button => {
          const rect = button.getBoundingClientRect();
          return rect.width >= 44 && rect.height >= 44
            && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === button;
        });
        assert.ok(hit, `unreachable control at ${width}×${height} with ${rom.name}`);
      }
    }
  }
}

// A short slide can still synthesize a click on release, even after a long hold.
async function checkTouchSlide(page, session, from, to, start = 'edge') {
  const activity = () => page.evaluate(() => [window.stateReads, window.stateWrites]);
  const before = await activity();
  const dispatch = (type, ...touchPoints) => session.send('Input.dispatchTouchEvent', { type, touchPoints });
  const a = await page.locator(from).boundingBox();
  const b = await page.locator(to).boundingBox();
  const dx = a.x < b.x ? 7 : -7;
  const edge = dx > 0 ? a.x + a.width : a.x;
  const next = dx > 0 ? b.x : b.x + b.width;
  const x = start === 'gap' ? (edge + next) / 2 : edge - Math.sign(dx);
  const y = b.y + b.height / 2;
  const hit = x => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('button, canvas')?.id, { x, y });
  assert.equal(await hit(x), start === 'gap' ? undefined : from.slice(1));
  assert.equal(await hit(x + dx), to.slice(1));
  await dispatch('touchStart', { id: 1, x, y });
  await page.waitForTimeout(850);
  await dispatch('touchMove', { id: 1, x: x + dx, y });
  await dispatch('touchEnd');
  await stateIdle(page);
  assert.deepEqual(await activity(), before, `${start} slide from ${from} to ${to} must not load or save`);
}

async function touchSlideChecks(page, rom, session) {
  await page.locator('#save-state').tap();
  await status(page, '#state-status', 'Save state saved.');
  const scope = `${saveSlot(rom)}:crystal`;
  const initial = await history(page, 'list', scope);
  assert.equal(initial.length, 1);
  await page.evaluate(() => { window.stateNow += 1000; });
  for (const start of ['gap', 'edge']) {
    await checkTouchSlide(page, session, '#load-state', '#save-state', start);
    await checkTouchSlide(page, session, '#save-state', '#load-state', start);
    await checkTouchSlide(page, session, '#more', '#fullscreen', start);
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
  }
  await checkTouchSlide(page, session, '#fullscreen', '#more', 'gap');
  assert.equal(await page.locator('#play-menu').isVisible(), false);
  assert.deepEqual(await history(page, 'list', scope), initial, 'slides must not overwrite the selected save');

  await page.locator('#load-state').press('Enter');
  await status(page, '#state-status', 'Save state loaded.');
}

async function fullscreenTouchChecks(page, rom) {
  const targets = page.locator('#screen, #touch-controls button');
  const geometry = () => targets.evaluateAll(elements => elements.map(element => element.getBoundingClientRect().toJSON()));
  await localRom(page, rom);
  const session = await page.context().newCDPSession(page);
  await touchSlideChecks(page, rom, session);
  await page.locator('#fullscreen').tap();
  await page.waitForFunction(() => document.fullscreenElement?.id === 'game', undefined, { polling: 30 });
  await picker(page, true);
  const start = page.locator('#touch-controls .start');
  const box = await start.boundingBox();
  await start.evaluate(button => {
    window.gameplayPointerDown = 0;
    button.addEventListener('pointerdown', () => window.gameplayPointerDown++);
  });
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await page.locator('#state-picker').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.gameplayPointerDown), 0, 'backdrop taps never reach the controller');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'select-state');
  await picker(page, true);
  await page.locator('#state-new').tap();
  const gameplayGeometry = await geometry();
  await page.locator('#save-state').tap();
  await status(page, '#state-status', 'Save state saved.');
  assert.deepEqual(await geometry(), gameplayGeometry);
  const feedback = page.locator('#state-status');
  assert.ok(await feedback.isVisible());
  assert.equal(await feedback.evaluate(element => getComputedStyle(element).pointerEvents), 'none');
  await page.evaluate(() => { window.failStateWrite = true; });
  await page.locator('#save-state').tap();
  await status(page, '#state-status', 'Could not save state.');
  assert.ok(await feedback.isVisible());
  assert.deepEqual(await geometry(), gameplayGeometry);
  await start.tap();
  assert.equal(await page.evaluate(() => window.gameplayPointerDown), 1);

  // A failed write remains actionable after rotation and after the toast fades.
  await session.send('Emulation.setDeviceMetricsOverride', {width:844,height:390,mobile:true,deviceScaleFactor:1});
  // More is available in both orientations. Wait for the resized image.
  await page.waitForFunction(() => document.querySelector('#screen').getBoundingClientRect().width === 602,
    undefined, { polling: 30 });
  const landscape = await geometry();
  await checkTouchSlide(page, session, '#screen', '#load-state');
  await page.locator('#more').tap();
  await status(page, '#play-menu #state-status', 'Could not save state.');
  await page.locator('#menu-close').tap();
  await page.locator('#save-state').tap();
  await status(page, '#state-status', 'Save state saved.');
  await page.locator('#load-state').tap();
  await status(page, '#state-status', 'Save state loaded.');
  assert.deepEqual(await geometry(), landscape);
  await page.locator('#exit-fullscreen').tap();
  await session.detach();
  await page.waitForFunction(() => !document.fullscreenElement && document.activeElement.id === 'fullscreen',
    undefined, { polling: 30 });
}

async function historyChecks() {
  // Use the project's TS transformer so this also runs on Node 22.12.
  const source = await readFile(new URL('../src/rewind.ts', import.meta.url), 'utf8');
  const { code } = await transformWithOxc(source, 'rewind.ts');
  const { RewindHistory } = await import('data:text/javascript,' + encodeURIComponent(code));
  const history = new RewindHistory();
  const block = new Float32Array(4);
  const machine = { capture_snapshot: () => new Uint8Array([block[0]]) };
  for (let i = 0; i < 20; i += 2) {
    block.set([i, -i, i+1, -i-1]);
    history.beforeFrame(machine);
    history.afterFrame(block);
  }
  block.fill(999);
  for (const [start, end, ms] of [[16,20,15], [0,16,60]]) {
    const { pcm, duration } = history.step();
    assert.equal(duration, ms);
    assert.equal(history.displayed[0], start);
    assert.deepEqual([...pcm], Array.from({length:end-start}, (_,i) => [end-i-1, -(end-i-1)]).flat());
  }
  assert.equal(history.step(), undefined);
  history.finish(false);
  assert.equal(history.step().duration, 15, 'cancel preserves the partial interval');
  history.finish(true);
  assert.equal(history.step().duration, 60, 'release drops the future and its sound');
  history.finish(true);
  assert.equal(history.available, false);

  // 64 full MiB of snapshots would fit alone. PCM including the partial
  // last interval must force eviction, with no extra duration cutoff.
  const state = new Uint8Array(1024 * 1024);
  const large = { capture_snapshot: () => state };
  for (let i = 0; i < 63 * 8 + 1; i++) {
    history.beforeFrame(large);
    history.afterFrame(block);
  }
  let count = 0;
  while (history.step()) count++;
  assert.equal(count, 63);
}

function checkpointCommitted(page) {
  return page.waitForFunction(() => window.lastCheckpoint &&
    window.lastCheckpoint === JSON.parse(localStorage.getItem('wonderswan:session:v1')).timeline,
    null, { polling: 20 });
}

async function rewindAndResume(page, rom) {
  const frame = () => page.locator('#screen').evaluate(canvas => canvas.toDataURL());
  const reload = async () => {
    await page.reload();
    await page.locator('#load-rom:enabled').waitFor();
  };
  await page.locator('#model').selectOption('color');
  await page.locator('#settings').click();
  await page.locator('#rtc-mode').selectOption('absent');
  await page.locator('#help-close').click();
  await page.locator('#rom').setInputFiles(rom);
  await status(page, '#rom-status', 'Running');
  await page.locator('#screen').focus();
  await page.evaluate(stepPlayerClock, 0);
  const screens = [];
  const scope = saveSlot(rom) + ':color';
  for (const key of ['ArrowLeft','ArrowUp','ArrowRight','ArrowDown']) {
    await page.locator('#screen').focus();
    await page.keyboard.down(key);
    const start = screens.length * 107;
    await page.evaluate(stepPlayerClock, start + 53);
    await page.evaluate(stepPlayerClock, start + 107);
    await page.keyboard.up(key);
    screens.push(await frame());
    if (screens.length === 1) await clickSave(page);
  }
  assert.equal(new Set(screens).size, 4);
  await page.evaluate(() => { window.lastCheckpoint = null; window.checkpoint(); });
  await checkpointCommitted(page);
  const manual = await history(page, 'list', scope);
  const selected = await page.locator('#state-selection').textContent();
  // Advance reverse previews individually without relying on wall time.
  await page.evaluate(() => {
    const timeout = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 60) { window.preview = callback; return 1; }
      return timeout(callback, delay, ...args);
    };
  });
  await page.keyboard.down('f');
  await page.keyboard.down('r');
  assert.equal(await page.locator('#hold-speed').getAttribute('aria-pressed'), 'false');
  assert.equal(await frame(), screens[2]);
  await page.evaluate(() => window.preview());
  assert.equal(await frame(), screens[1]);
  await page.keyboard.up('r');
  await page.keyboard.up('f');
  assert.equal(await frame(), screens[1]);
  assert.equal(await page.locator('#rom-status').textContent(), 'Running');
  await page.locator('#pause').click();
  const button = page.locator('#hold-rewind');
  await button.hover();
  await page.mouse.down();
  assert.equal(await frame(), screens[0]);
  await page.evaluate(() => window.preview());
  const oldest = await frame();
  await page.evaluate(() => window.preview());
  assert.equal(await frame(), oldest);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.mouse.up();
  assert.equal(await frame(), screens[1], 'cancellation preserves the live machine');
  assert.equal(await page.locator('#rom-status').textContent(), 'Paused');
  await reload();
  assert.equal(await frame(), screens[1], 'reopen restores play beyond the selected save');
  assert.equal(await page.locator('#model').inputValue(), 'color');
  assert.equal(await page.locator('#rtc-mode').inputValue(), 'absent');
  assert.equal(await page.locator('#state-selection').textContent(), selected);
  assert.equal(await page.locator('#rom-status').textContent(), 'Paused');
  assert.deepEqual(await history(page, 'list', scope), manual);
  assert.ok(await button.isDisabled(), 'resume never persists rewind history');
  await picker(page);
  await page.locator('#state-new').click();
  await reload();
  assert.equal(await page.locator('#state-selection').textContent(), 'New state');
  assert.equal(await frame(), screens[1]);
  await picker(page);
  await choices(page).click();
  await clickLoad(page);
  assert.equal(await frame(), screens[0]);
  await checkpointCommitted(page);
  await reload();
  assert.equal(await frame(), screens[0], 'Load starts a new resume timeline');
  assert.deepEqual(await history(page, 'list', scope), manual);
  await page.evaluate(() => { window.failCheckpoint = true; });
  await page.locator('#pause').click();
  await status(page, '#session-notice', 'Could not save automatic resume');
  await reload();
  assert.equal(await frame(), screens[0], 'an aborted replacement retains the last checkpoint');
  assert.equal(await page.locator('#rom-status').textContent(), 'Running');
  assert.equal(await page.locator('#game').getAttribute('data-orientation'), 'vertical');
  assert.match(await page.locator('#sound-status.visually-hidden').textContent(), /Audio suspended/,
    'reopening waits quietly for gameplay input');
  await history(page, 'remove', scope);
  await reload();
  assert.equal(await page.locator('#state-selection').textContent(), 'New state');
  assert.ok(await page.locator('#load-state').isDisabled());
  await status(page, '#session-notice', 'Saved target unavailable');

  // Even a matching ROM and model must reject the previous branch when
  // the first replacement after a reset could not commit.
  await page.evaluate(() => { window.failCheckpoint = true; });
  await page.locator('#reset').click();
  await status(page, '#session-notice', 'Could not save automatic resume');
  assert.ok(await button.isDisabled());
  await reload();
  await status(page, '#session-notice', 'current save data');
  assert.equal(await frame(), oldest);
}

async function staleResume(page, rom) {
  await localRom(page, rom);
  await checkpointCommitted(page);
  await page.evaluate(() => { window.lastCheckpoint = null; });
  await page.locator('#pause').click();
  const clock = () => page.evaluate(() => window.readLiveRtc());
  const original = await clock();
  await page.evaluate(() => sessionStorage.setItem('test-clock', '13000'));
  await checkpointCommitted(page);
  await page.reload();
  await page.locator('#load-rom:enabled').waitFor();
  assert.equal(await page.locator('#session-notice').textContent(), '');
  assert.equal((await clock())[10], original[10] + 3, 'the cartridge clock advances across reopen');
  await page.addInitScript(key => {
    const current = atob(localStorage.getItem(key));
    localStorage.setItem(key, btoa('Z' + current.slice(1)));
  }, saveSlot(rom));
  await page.reload();
  await status(page, '#session-notice', 'current save data');
  await page.evaluate(() => window.stateAutosave());
  assert.equal(await page.evaluate(key => atob(localStorage.getItem(key))[0], saveSlot(rom)), 'Z');
}

async function rewindNative(page, rom, key, offset) {
  const record = () => page.evaluate(key => localStorage.getItem(key), key);
  await localRom(page, rom);
  await page.locator('#pause').click();
  const live = await record();
  assert.equal(Buffer.from(live, 'base64')[offset], 1);
  await page.locator('#screen').focus();
  // Fail the second key on the RTC cartridge to exercise rollback of SRAM.
  await page.evaluate(key => { window.stateNow += 1000; window.failNativeKey = key; },
    rom.name === 'sram128-2003.ws' ? key.replace(':save:', ':rtc:') : key);
  await page.keyboard.down('r');
  assert.equal(await record(), live, 'preview never writes native data');
  await page.keyboard.up('r');
  await status(page, '#session-notice', 'Kept the live game');
  assert.equal(await record(), live, 'earlier writes were rolled back');
  await page.evaluate(() => window.stateAutosave());
  assert.equal(await record(), live, 'failed rewind leaves live native data intact');
  await page.keyboard.press('r');
  assert.ok(await page.locator('#hold-rewind').isDisabled());
  assert.notEqual(await record(), live, 'retry commits pre-boot native data');
  await page.evaluate(() => window.stateAutosave());
  assert.notEqual(await record(), live);
}

export async function saveStateChecks(browser, base, errors) {
  const [horizontal, vertical, rtc, cartridgeEeprom, internalEeprom] = await Promise.all([
    fixture('keypad-horizontal'), fixture('keypad-vertical'), fixture('sram128-2003'),
    fixture('eeprom128'), fixture('internal-eeprom'),
  ]);
  await historyChecks();
  await withPlayer(browser, base, errors, page => rewindAndResume(page, vertical));
  await withPlayer(browser, base, errors, page => staleResume(page, rtc));
  await withPlayer(browser, base, errors, page => rewindNative(page, rtc, saveSlot(rtc), 0));
  await withPlayer(browser, base, errors, page => rewindNative(page, cartridgeEeprom, saveSlot(cartridgeEeprom), 0));
  await withPlayer(browser, base, errors, page => rewindNative(page, internalEeprom, 'wonderswan:console:v1:crystal', 2));
  console.log('Historical keypad frames, stereo PCM, eviction, native rollback and paused session resume passed');
  await withPlayer(browser, base, errors, page => persistenceChecks(page, horizontal));
  await withPlayer(browser, base, errors, page => pickerChecks(page, horizontal, vertical));
  await withPlayer(browser, base, errors, page => fullscreenChecks(page, horizontal));
  await withPlayer(browser, base, errors, page => rtcLoadChecks(page, rtc));
  await withPlayer(browser, base, errors, page => eepromLoadChecks(page, cartridgeEeprom, saveSlot(cartridgeEeprom), 0));
  await withPlayer(browser, base, errors, page => eepromLoadChecks(page, internalEeprom, 'wonderswan:console:v1:crystal', 2));
  const mobile = { isMobile: true, hasTouch: true, viewport: { width: 375, height: 812 } };
  await withPlayer(browser, base, errors, page => touchChecks(page, horizontal, vertical), mobile);
  await withPlayer(browser, base, errors, page => fullscreenTouchChecks(page, horizontal), mobile);
  console.log('Save states: windowed and native fullscreen workflows, atomic overwrite, rotated screenshots, import/export, paging, identity, direct Load with no history growth, native SRAM/EEPROM/RTC persistence, keyboard and touch passed');
}
