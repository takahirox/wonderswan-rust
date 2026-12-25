// Production PWA checks using the existing Wasm build and original CC0 fixtures.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { chooseRemembered, importFile } from './rom-library.mjs';

const appPath = '/wonderswan-rust/';
const web = fileURLToPath(new URL('../', import.meta.url));
const sibling = 'nes-rust-neo:app-shell:test';
const mime = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json', '.png': 'image/png',
};
const fixture = async name => ({
  name: name + '.ws', mimeType: 'application/octet-stream',
  buffer: await readFile(new URL(`../../fixtures/generated/${name}.ws`, import.meta.url)),
});
const [color, vertical] = await Promise.all([fixture('sram32-common'), fixture('keypad-vertical')]);
const slot = 'wonderswan:save:v1:' + createHash('sha256').update(color.buffer).digest('hex');

async function files(dir) {
  const paths = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'));
  return new Map(await Promise.all(paths.map(async path => [path, await readFile(join(dir, path))])));
}

async function playColor(page, count) {
  await page.waitForFunction(() => {
    if (document.querySelector('#rom-status').textContent !== 'Running') return false;
    const ctx = document.querySelector('#screen').getContext('2d');
    return [[0, 0, 0, 255, 0], [9, 9, 255, 0, 0], [16, 16, 0, 0, 255]].every(([x, y, ...rgb]) =>
      rgb.every((value, i) => ctx.getImageData(x, y, 1, 1).data[i] === value));
  });
  assert.equal(await page.locator('#game').getAttribute('data-orientation'), 'horizontal');
  await page.locator('#pause').click(); // Flush the probe's incremented native SRAM boot count.
  await saved(page, count);
}

function saved(page, count) {
  return page.waitForFunction(({ slot, count }) => atob(localStorage.getItem(slot) ?? '').charCodeAt(0) === count,
    { slot, count });
}

async function loadState(page) {
  await page.locator('#select-state').click();
  await page.locator('#state-list .state-choice').click();
  await page.locator('#load-state').click();
  await page.locator('#state-status').getByText('Save state loaded.', { exact: true }).waitFor();
}

async function installChecks(page, context, base) {
  const cdp = await context.newCDPSession(page);
  try {
    const { url, errors, data } = await cdp.send('Page.getAppManifest');
    assert.equal(url, base + 'app.webmanifest');
    assert.deepEqual(errors, []);
    const manifest = JSON.parse(data);
    for (const property of ['id', 'start_url', 'scope']) assert.equal(new URL(manifest[property], url).href, base);
    assert.equal((await cdp.send('Page.getAppId')).appId, base);
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.orientation, undefined);
    const theme = await page.locator('meta[name=theme-color]').getAttribute('content');
    assert.equal(manifest.theme_color, theme);
    assert.equal(manifest.background_color, theme);
    const appleIcon = await page.locator('link[rel=apple-touch-icon]').getAttribute('href');
    assert.deepEqual(manifest.icons.map(icon => icon.sizes), ['192x192', '512x512']);
    for (const icon of [...manifest.icons, { src: appleIcon, sizes: '180x180' }]) {
      const dimensions = await page.evaluate(async src => {
        const image = new Image();
        image.src = src;
        await image.decode();
        return `${image.naturalWidth}x${image.naturalHeight}`;
      }, new URL(icon.src, url).href);
      assert.equal(dimensions, icon.sizes);
    }
    const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
    assert.deepEqual(installabilityErrors, []);
    assert.equal(await page.getByRole('button', { name: /install|add to home screen/i }).count(), 0);
    console.log('Chromium reports no installability errors. Manifest, icons and worker scope passed.');
  } finally {
    await cdp.detach();
  }
}

async function managedCache(page, base, release) {
  const { names, urls } = await page.evaluate(async prefix => {
    const names = await caches.keys();
    const own = names.find(name => name.startsWith(prefix));
    const cache = own ? await caches.open(own) : null;
    return { names, urls: (await cache?.keys())?.map(request => request.url).sort() };
  }, `wonderswan-rust:app-shell:${base}:`);
  assert.equal(names.length, 2, 'one release cache and the sibling cache');
  assert.ok(names.includes(sibling));
  assert.deepEqual(urls, [...release.keys()].filter(path => path !== 'service-worker.js')
    .sort().map(path => base + path));
  return names.find(name => name !== sibling);
}

async function openRelease(page, base, path, release) {
  const responses = new Map();
  const collect = response => responses.set(response.url(), response);
  page.on('response', collect);
  try {
    const entry = await page.goto(base + path);
    await page.locator('#load-rom:enabled').waitFor();
    assert.ok(entry.fromServiceWorker(), 'entry navigation is served by the worker');
    assert.deepEqual(await entry.body(), release.get('index.html'));
    const assets = [...responses.keys()].filter(url => url.startsWith(base + 'assets/'));
    assert.ok(assets.some(url => url.endsWith('.js')) && assets.some(url => url.endsWith('.wasm')));
    for (const url of assets) {
      const response = responses.get(url);
      assert.ok(response.fromServiceWorker(), `${url} is served by the worker`);
      assert.deepEqual(await response.body(), release.get(url.slice(base.length)), `${url} matches the release`);
    }
  } finally {
    page.off('response', collect);
  }
}

async function waitForActivation(page, base, oldCache) {
  const deadline = performance.now() + 15_000;
  do {
    // Evaluate and await each result before deciding whether to poll again.
    const activated = await page.evaluate(async ({ base, oldCache }) => {
      const registration = await navigator.serviceWorker.getRegistration(base);
      return registration?.active?.state === 'activated' && !registration.waiting
        && (oldCache === undefined || !(await caches.has(oldCache)));
    }, { base, oldCache });
    if (activated) return;
    await delay(50);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for service worker activation${oldCache ? ' and obsolete cache removal' : ''}`);
}

async function requestUpdate(page, expected) {
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    window.updateState = '';
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      const report = () => { window.updateState = worker.state; };
      worker.addEventListener('statechange', report);
      report();
    }, { once: true });
    await registration.update();
  });
  await page.waitForFunction(state => window.updateState === state, expected, { timeout: 15_000 });
}

const first = await files(join(web, 'dist'));
const wasm = [...first.keys()].find(path => path.endsWith('.wasm'));
assert.ok(wasm, 'build the production app with real Wasm before running this test');
const updateDir = await mkdtemp(join(tmpdir(), 'wonderswan-pwa-'));
let current = first;
let staleWasm = false;
const server = createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  const path = pathname.startsWith(appPath) ? pathname.slice(appPath.length) || 'index.html' : null;
  const body = staleWasm && path === wasm ? first.get(path) : current.get(path);
  response.setHeader('Cache-Control', 'no-store');
  if (pathname === '/sibling/control') return response.end('sibling');
  if (body && request.method === 'GET') {
    response.setHeader('Content-Type', mime[extname(path)]);
    return response.end(body);
  }
  response.writeHead(body ? 405 : 404).end('network response');
});

let browser, context;
try {
  await build({
    root: web, logLevel: 'error', build: { outDir: updateDir },
    plugins: [{
      name: 'pwa-test-update',
      transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'test-release', content: 'updated' } }],
      renderChunk: (code, chunk) => chunk.isEntry ? code + '\n;globalThis.testRelease = "updated";' : null,
      generateBundle(_options, bundle) {
        // Make a distinct, valid Wasm at the same URL to simulate a mixed deployment.
        bundle[wasm].source = Buffer.concat([bundle[wasm].source, Buffer.from([0, 2, 1, 0x62])]);
      },
    }],
  });
  const second = await files(updateDir);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}${appPath}`;
  browser = await chromium.launch();
  console.log(`Chromium ${browser.version()} (${process.platform} ${process.arch})`);

  const denied = await browser.newContext({ serviceWorkers: 'block' });
  let page = await denied.newPage();
  await page.goto(base);
  await importFile(page, color);
  await playColor(page, 1);
  assert.equal(await page.evaluate(() => navigator.serviceWorker.getRegistration()), undefined);
  await denied.close();
  await browser.close();
  console.log('Online cartridge gameplay works with service worker registration blocked.');

  // Chromium's installability diagnostics require a non-incognito profile.
  context = await chromium.launchPersistentContext('', { channel: 'chromium' });
  page = await context.newPage();
  await page.goto(base);
  await waitForActivation(page, base);
  assert.deepEqual(await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return [registration.scope, registration.active.scriptURL, navigator.serviceWorker.controller];
  }), [base, base + 'service-worker.js', null]);
  await installChecks(page, context, base);
  await page.evaluate(async sibling => {
    const cache = await caches.open(sibling);
    await cache.put('/sibling/control', new Response('cached sibling'));
  }, sibling);
  await importFile(page, color);
  await playColor(page, 1);

  await context.setOffline(true);
  await page.close();
  page = await context.newPage();
  await openRelease(page, base, '', first);
  assert.equal(await page.locator('#rom-title').textContent(), color.name);
  assert.equal(await page.locator('#rom-status').textContent(), 'Paused');
  await saved(page, 1);
  await page.locator('#reset').click();
  await playColor(page, 2);
  await page.locator('#save-state').click();
  await page.locator('#state-status').getByText('Save state saved.', { exact: true }).waitFor();
  await importFile(page, vertical);
  await page.locator('#game[data-orientation=vertical]').waitFor();
  // The vertical fixture renders X1 from ArrowUp as a black tile in B5 row 2.
  await page.locator('#screen').focus();
  await page.keyboard.down('ArrowUp');
  await page.waitForFunction(() => {
    const ctx = document.querySelector('#screen').getContext('2d');
    return ctx.getImageData(3, 35, 1, 1).data[0] === 0 && ctx.getImageData(11, 35, 1, 1).data[0] === 255;
  });
  await page.keyboard.up('ArrowUp');
  const oldCache = await managedCache(page, base, first);

  await page.close();
  page = await context.newPage();
  await openRelease(page, base, 'index.html?offline=1', first);
  assert.equal(await page.locator('#rom-title').textContent(), vertical.name);
  assert.equal(await page.locator('#game').getAttribute('data-orientation'), 'vertical');
  await chooseRemembered(page, color.name);
  await playColor(page, 3);
  await loadState(page);
  await saved(page, 2);
  console.log('Offline entry and index.html served the expected assets. Local and remembered ROMs, native SRAM and save states passed.');

  await context.setOffline(false);
  assert.deepEqual(await page.evaluate(async () => [
    await (await fetch('/sibling/control')).text(),
    (await fetch('unknown')).status,
    (await fetch('index.html', { method: 'POST' })).status,
  ]), ['sibling', 404, 405]);
  await page.locator('#pause').click(); // Keep the old cartridge running through both update attempts.
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  current = second;
  staleWasm = true;
  await requestUpdate(page, 'redundant');
  assert.deepEqual(await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return [registration.active.state, registration.waiting];
  }), ['activated', null]);
  assert.equal(await page.locator('#rom-status').textContent(), 'Running');

  staleWasm = false;
  await requestUpdate(page, 'installed');
  const oldNavigation = await context.newPage();
  await openRelease(oldNavigation, base, '', first);
  await oldNavigation.close();
  assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin);
  assert.equal(await page.locator('#rom-title').textContent(), color.name);
  assert.equal(await page.locator('#rom-status').textContent(), 'Running');

  await page.close();
  page = await context.newPage();
  await page.goto(new URL('/sibling/control', base).href);
  await waitForActivation(page, base, oldCache);
  await openRelease(page, base, '', second);
  assert.equal(await page.evaluate(() => window.testRelease), 'updated');
  assert.equal(await page.locator('#rom-title').textContent(), color.name);
  await playColor(page, 2);
  await loadState(page);
  await saved(page, 2);
  assert.notEqual(await managedCache(page, base, second), oldCache);
  assert.equal(await page.evaluate(async sibling =>
    (await (await caches.match('/sibling/control', { cacheName: sibling })).text()), sibling), 'cached sibling');
  console.log('Mixed Wasm rejected, complete update waited, and the new release preserved ROMs, saves, states and sibling cache.');

  // Reopen the updated app shell offline at a standalone phone's viewport.
  await page.locator('#settings').click();
  await page.locator('#x-input').selectOption('fixed');
  await page.locator('#y-input').selectOption('floating');
  await page.locator('#slide-input').uncheck();
  await page.locator('#adjacent-buttons').uncheck();
  await page.locator('#keep-awake').uncheck();
  await page.locator('#help-close').click();
  await context.setOffline(true);
  await page.close();
  page = await context.newPage();
  const mobile = await context.newCDPSession(page);
  await mobile.send('Emulation.setTouchEmulationEnabled', {enabled:true, maxTouchPoints:2});
  for (const [width,height,w,h] of [[390,844,378,243],[844,390,602,387]]) {
    await mobile.send('Emulation.setDeviceMetricsOverride', {width,height,mobile:true,deviceScaleFactor:1});
    if (page.url() === 'about:blank') await openRelease(page, base, '', second);
    await page.waitForFunction(([w,h]) => {
      const box = document.querySelector('#screen').getBoundingClientRect();
      return box.width === w && box.height === h;
    }, [w,h]);
    assert.equal(await page.locator('#rom-title').textContent(), color.name);
    assert.ok(await page.locator('.left-side #select-state').isVisible());
    assert.ok(await page.locator('.right-side #volume').isVisible());
    assert.ok(await page.locator('.right-side #hold-speed').isVisible());
    assert.ok(await page.locator('.x-pad[data-input="fixed"] .joystick').isVisible());
    assert.ok(await page.locator('.y-pad[data-input="floating"] .joystick').isVisible());
    assert.equal(await page.locator('#directional-input input:checked').count(), 0);
    assert.equal(await page.locator('#keep-awake').isChecked(), false);
    assert.ok(await page.locator('#face-pair').isHidden());
    if (width < height) {
      if (await page.locator('#rom-status').textContent() === 'Paused') await page.locator('#pause').evaluate(el => el.click());
      const pad = await page.locator('.y-pad').boundingBox();
      const start = {id:1,x:pad.x+pad.width+14,y:pad.y+pad.height/2};
      await mobile.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[start]});
      await mobile.send('Input.dispatchTouchEvent', {type:'touchMove',touchPoints:[{...start,y:start.y+25}]});
      await page.locator('.y-pad .is-deflected').waitFor();
    } else {
      assert.equal(await page.locator('.is-held, .is-pressed').count(),0, 'rotation clears offline input');
      await mobile.send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
    }
  }
  console.log('Updated offline app shell retained the cartridge and touch layout through phone rotation.');
} finally {
  await context?.close();
  await browser?.close();
  server.close();
  await rm(updateDir, { recursive: true, force: true });
}
