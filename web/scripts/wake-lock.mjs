import assert from 'node:assert/strict';

export function mockWakeLock() {
  const state = window.locks = { requests: 0, live: new Set(), overlaps: 0, pending: false };
  const api = {
    async request(type) {
      if (type !== 'screen') throw new TypeError(type);
      if (state.pending || state.live.size) state.overlaps++;
      state.requests++;
      if (state.deny) throw new DOMException('Denied', 'NotAllowedError');
      if (state.defer) {
        state.pending = true;
        await new Promise(resolve => { state.grant = resolve; });
        state.pending = false;
      }
      const lock = new EventTarget();
      lock.released = false;
      lock.release = async () => {
        if (state.failRelease) throw new Error('Release failed');
        if (state.delayRelease) await new Promise(resolve => { state.finish = resolve; });
        lock.released = true;
        state.live.delete(lock);
        lock.dispatchEvent(new Event('release'));
      };
      state.live.add(lock);
      return lock;
    },
  };
  Object.defineProperty(navigator, 'wakeLock', { value: location.search === '?unsupported' ? undefined : api });
}

export async function wakeLockChecks(browser, base, rom, observeFrameProgress) {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block',
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(observeFrameProgress);
  await page.addInitScript(mockWakeLock);
  const setting = page.getByRole('checkbox', { name: 'Keep screen awake while playing' });
  const status = page.locator('#wake-lock-status');
  const check = async (requests, live, text) => {
    assert.deepEqual(await page.evaluate(() => [locks.requests, locks.live.size, locks.overlaps]),
      [requests, live, 0]);
    assert.equal(await status.textContent(), 'Screen wake lock: ' + text);
  };
  const progress = async () => {
    const before = await page.evaluate(() => window.executedFrames);
    await page.waitForFunction(n => window.executedFrames > n + 3, before);
  };
  const pause = () => page.locator('#pause').evaluate(button => button.click());
  await page.goto(base);
  await page.waitForFunction(() => !document.querySelector('#model').disabled);
  await page.locator('#more').tap();
  assert.ok(await setting.isChecked());
  await check(0, 0, 'Idle');
  await page.locator('#menu-close').tap();
  await page.locator('#sound').tap();
  assert.equal(await page.locator('#sound').getAttribute('aria-pressed'), 'true');
  await page.locator('#rom').setInputFiles(rom);
  await progress();
  await check(1, 1, 'Active');
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await page.locator('#fullscreen').tap();
    await page.waitForFunction(() => document.fullscreenElement);
    const metrics = await page.context().newCDPSession(page);
    await metrics.send('Emulation.setDeviceMetricsOverride', {
      width: 844, height: 390, mobile: true, deviceScaleFactor: 1,
    });
    await progress();
    await check(1, 1, 'Active');
    await page.evaluate(() => document.exitFullscreen());
    await metrics.send('Emulation.clearDeviceMetricsOverride');
    await metrics.detach();
    await check(1, 1, 'Active');
  }
  for (const speed of ['2', '0.5']) {
    await page.locator('#speed-multiplier').selectOption(speed);
    await page.keyboard.down('f');
    await progress();
    await page.keyboard.up('f');
  }
  await page.keyboard.down('r');
  assert.equal(await page.locator('#hold-rewind').getAttribute('aria-pressed'), 'true');
  await check(1, 1, 'Active');
  await page.keyboard.up('r');
  await progress();
  await pause();
  await check(1, 0, 'Idle');
  await page.locator('#screen').focus();
  await page.keyboard.down('r');
  await check(2, 1, 'Active');
  await page.keyboard.up('r');
  await check(2, 0, 'Idle');

  // A grant from before suspension must be released even after rapid Resume.
  await page.evaluate(() => { locks.defer = true; });
  await pause();
  await pause();
  await pause();
  await check(3, 0, 'Requesting…');
  await page.evaluate(() => { locks.defer = false; locks.delayRelease = true; locks.grant(); });
  await check(3, 1, 'Releasing…');
  await page.evaluate(() => { locks.delayRelease = false; locks.finish(); });
  await check(4, 1, 'Active');
  await page.locator('#more').tap();
  await progress();
  await setting.uncheck();
  await check(4, 0, 'Idle');
  await page.evaluate(() => { locks.defer = true; });
  await setting.check();
  await setting.uncheck();
  await page.evaluate(() => { locks.defer = false; locks.grant(); });
  await check(5, 0, 'Idle');
  await setting.check();
  await check(6, 1, 'Active');
  await page.locator('#menu-close').tap();

  // Revocation and denial must wait for another eligible gesture.
  await page.evaluate(() => [...locks.live][0].release());
  await progress();
  await check(6, 0, 'Unavailable');
  await page.evaluate(() => { locks.deny = true; });
  await page.locator('#screen').tap();
  await progress();
  await check(7, 0, 'Unavailable');
  await page.evaluate(() => { locks.deny = false; });
  await page.locator('#screen').tap();
  await check(8, 1, 'Active');
  await page.evaluate(() => { locks.failRelease = true; });
  await pause();
  await check(8, 1, 'Release failed');
  await page.evaluate(() => { locks.failRelease = false; });
  await pause();
  await check(8, 1, 'Active');
  await pause();
  await check(8, 0, 'Idle');

  await page.evaluate(() => { locks.defer = true; });
  await pause();
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    locks.defer = false;
    locks.grant();
  });
  await check(9, 0, 'Idle');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await check(10, 1, 'Active');
  await page.locator('#more').tap();
  await setting.uncheck();
  await page.reload();
  await progress();
  assert.equal(await page.locator('#keep-awake').isChecked(), false);
  await check(0, 0, 'Idle');

  await page.evaluate(() => localStorage.setItem('wonderswan:keep-awake:v1', 'invalid'));
  await page.goto(base + '?unsupported');
  await progress();
  assert.ok(await page.locator('#keep-awake').isChecked());
  await check(0, 0, 'Unavailable');
  assert.deepEqual(errors, []);
  await page.close();
  console.log('Screen wake lock playback, paused rewind, preferences, races, revocation and API failures passed');
}
