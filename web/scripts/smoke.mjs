// Production-preview browser acceptance. Run after building and starting Vite preview.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { romLibraryChecks } from './rom-library.mjs';
import { saveStateChecks } from './save-states.mjs';
import { installPlayerClock } from './player-clock.mjs';
import { joystickChecks } from './joystick.mjs';
import { faceButtonChecks } from './face-buttons.mjs';
import { mockWakeLock, wakeLockChecks } from './wake-lock.mjs';

const base = process.env.WS_PREVIEW_URL ?? 'http://127.0.0.1:4173/wonderswan-rust/';
const rom = fileURLToPath(new URL('../../fixtures/generated/keypad-horizontal.ws', import.meta.url));
const verticalRom = fileURLToPath(new URL('../../fixtures/generated/keypad-vertical.ws', import.meta.url));
const emptyRom = {name:'empty.ws',mimeType:'application/octet-stream',buffer:Buffer.alloc(0)};
const browser = await chromium.launch({ headless: true });
let page = await browser.newPage({ viewport: { width:1280, height:800 }, serviceWorkers:'block' });
console.log(`Chromium ${browser.version()} (${process.platform} ${process.arch})`);
// Observe genuine emulation progress: presentation no longer drives the CPU.
function observeFrameProgress(observeClock = false) {
  window.executedFrames=0;
  window.reboots=0;
  const wrap=result=>{
    const exports={...result.instance.exports},run=exports.webmachine_run_frame;
    exports.webmachine_run_frame=(...args)=>{
      const ret=run(...args);window.executedFrames++;return ret;
    };
    const reboot=exports.webmachine_change_model;
    exports.webmachine_change_model=(...args)=>{
      const ret=reboot(...args);window.reboots++;return ret;
    };
    if (observeClock) {
      const sync = exports.webmachine_sync_rtc;
      exports.webmachine_sync_rtc = (machine, time) => {
        window.lastRtcSync = time;
        return sync(machine, time);
      };
    }
    return {...result,instance:{exports}};
  };
  const streaming=WebAssembly.instantiateStreaming.bind(WebAssembly);
  WebAssembly.instantiateStreaming=async(...args)=>wrap(await streaming(...args));
  const instantiate=WebAssembly.instantiate.bind(WebAssembly);
  WebAssembly.instantiate=async(...args)=>{
    const result=await instantiate(...args);return result.instance?wrap(result):result;
  };
}
await page.addInitScript(observeFrameProgress);
await page.addInitScript(mockWakeLock);
const locks = () => page.evaluate(() => window.locks.live.size);
const artifacts = process.env.WS_SMOKE_ARTIFACTS;
if (artifacts) await mkdir(artifacts, { recursive:true });
const errors = [];
const requests = [];
page.on('pageerror', error => errors.push(error.message));
page.on('request', request => requests.push({ url: request.url(), method: request.method() }));
page.on('response', response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });

// Independent CC0 keypad fixture renders CPU IN B5 results as bit tiles.
async function expectInput(y=0, x=0, a=0) {
  const expected = [0,0x10|y,0x20|x,0x30|y|x,0x40|a,0x50|y|a,0x60|x|a,0x70|y|x|a];
  await page.waitForFunction(expected => {
    const context = document.querySelector('#screen').getContext('2d');
    return expected.every((value,row) => {
      let actual = 0;
      for (let bit=0;bit<8;bit++) {
        if (context.getImageData(bit*8+3,row*8+19,1,1).data[0] === 0) actual |= 1<<bit;
      }
      return actual === value;
    });
  }, expected);
}
async function initial() {
  await page.waitForFunction(() => document.querySelector('#rom-status').textContent === 'Running');
  await expectInput();
}
async function load(file=rom, activate='click') {
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#load-rom')[activate]();
  await page.locator('#open-local-rom')[activate]();
  await (await chooser).setFiles(file);
  await initial();
}
async function cancelPicker() {
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#load-rom').click();
  await page.locator('#open-local-rom').click();
  await (await chooser).setFiles([]);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'load-rom');
}
async function rejectEmptyRom() {
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#load-rom').click();
  await page.locator('#open-local-rom').click();
  await (await chooser).setFiles(emptyRom);
  await page.waitForFunction(() => document.querySelector('#error').textContent.includes('Expected a 128 KiB'));
}
async function checkInViewport(selector, {top = 0, right = 0, bottom = 0, left = 0} = {}) {
  const box = await page.locator(selector).boundingBox();
  const {width, height} = await page.evaluate(() => ({width:innerWidth,height:innerHeight}));
  assert.ok(box && box.width > 0 && box.height > 0 && box.x >= left && box.y >= top
    && box.x + box.width <= width - right && box.y + box.height <= height - bottom,
  `${selector} (${JSON.stringify(box)}) fits viewport bounds (${left}, ${top})–(${width - right}, ${height - bottom})`);
  return box;
}
function luminance(color) {
  const [red, green, blue] = color.match(/\d+/g).map(value => {
    const channel = Number(value) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}
// Hold/release through two genuine emulator frames, then present. Paused input
// still exercises the handlers without expecting the CPU to advance.
async function inputFrames() {
  await page.evaluate(() => new Promise((resolve,reject) => {
    const before=window.executedFrames,deadline=performance.now()+3000;
    const poll=()=>{
      if(document.querySelector('#rom-status').textContent!=='Running'||window.executedFrames>=before+2){
        requestAnimationFrame(resolve);return;
      }
      if(performance.now()>deadline){reject(new Error('No emulator progress with input held/released'));return;}
      setTimeout(poll,4);
    };
    poll();
  }));
}
async function tap(key) {
  await page.keyboard.down(key);
  await inputFrames();
  await page.keyboard.up(key);
  await inputFrames();
}
async function frame() {
  const pixels = await page.locator('#screen').evaluate(c => c.toDataURL());
  return createHash('sha256').update(pixels).digest('hex');
}
async function screenshot(name, fullPage = true) {
  if (artifacts) await page.screenshot({ path:join(artifacts, `${name}.png`), fullPage });
}
function waitForFullscreenExit() {
  return page.waitForFunction(() => !document.fullscreenElement
    && !document.querySelector('#controls').inert && document.activeElement.id === (document.querySelector('#fullscreen').closest('dialog') ? 'more' : 'fullscreen'));
}
async function checkIconButton(name) {
  const button = page.getByRole('button', { name, exact:true });
  assert.equal(await button.getAttribute('title'), name);
  assert.equal((await button.textContent()).trim(), '');
  assert.equal(await button.locator('svg[aria-hidden="true"]').isVisible(), true);
}
async function checkLayout({ orientation = 'horizontal', kind = 'desktop', fullscreen = false,
  insets, minStartGap } = {}) {
  // Let ResizeObserver snap the canvas edges after the grid reflows.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const layout = await page.locator('#screen').evaluate(canvas => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const viewport = document.querySelector('.fullscreen-viewport');
    const game = document.querySelector('#game');
    const padding = getComputedStyle(game);
    const safe = {
      left: parseFloat(padding.paddingLeft), right: innerWidth - parseFloat(padding.paddingRight),
      top: parseFloat(padding.paddingTop), bottom: innerHeight - parseFloat(padding.paddingBottom),
    };
    const sides = game.hasAttribute('data-touch');
    const management = [...document.querySelectorAll(sides
      ? '.fullscreen-layout :is(button:not([data-button]), select, input)'
      : '.fullscreen-management :is(button, select)')].map(control => {
      const box = control.getBoundingClientRect();
      return { id:control.id, ...box.toJSON(), hit: control.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) };
    });
    const pair = rect('#face-pair');
    return {
      pair, pairHit:document.elementFromPoint(pair.x + pair.width/2, pair.y + pair.height/2)?.id,
      image:rect('#screen'), frame:rect('#display'), effect:rect('#screen-effect'),
      safe, sides, stacked:!!game.querySelector('.stacked'), below:!!game.querySelector('.below'),
      management, viewport:[innerWidth,innerHeight],
      fullscreenOverflow:[viewport, game].map(element =>
        [element.scrollWidth - element.clientWidth, element.scrollHeight - element.clientHeight]),
      game:rect('#game'), toolbar:rect('#controls'), cartridge:rect('.cartridge'),
      toolbarTargets:[rect('#sound'), rect('#fullscreen'), rect('#hold-rewind'), rect('#hold-speed'), rect('#speed-multiplier')],
      fullscreen:document.fullscreenElement?.id,
      xPad:rect('.x-pad'), yPad:rect('.y-pad'),
      touch:[...document.querySelectorAll('#touch-controls [data-button]')].map(button => {
        const box = button.getBoundingClientRect();
        const center = box.top + box.height/2;
        return {mask:Number(button.dataset.button), ...box.toJSON(),
          hit: document.elementFromPoint(box.left + box.width/2, center) === button};
      }),
      overflow:document.documentElement.scrollWidth > innerWidth,
      backing:[canvas.width,canvas.height], pixels:getComputedStyle(canvas).imageRendering,
    };
  });
  const { image, frame, effect, safe, game, toolbar, cartridge, touch, xPad, yPad } = layout;
  const overlaps = (a,b) => a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left;
  const withinSafeArea = box => box.left >= safe.left && box.right <= safe.right
    && box.top >= safe.top && box.bottom <= safe.bottom;
  assert.equal(layout.overflow, false, 'no horizontal overflow');
  assert.equal(layout.fullscreen, fullscreen ? 'game' : undefined);
  assert.deepEqual(layout.backing, [224,144]);
  const ratio = orientation === 'vertical' ? 144/224 : 224/144;
  assert.ok(Math.abs(image.width / image.height - ratio) < 0.01, 'screen aspect ratio');
  assert.equal(layout.pixels, 'pixelated');
  assert.ok(image.left >= frame.left && image.top >= frame.top && image.right <= frame.right && image.bottom <= frame.bottom);
  assert.ok(Math.abs(image.left + image.right - frame.left - frame.right) <= 3, 'picture is horizontally centered');
  assert.ok(Math.abs(image.top + image.bottom - frame.top - frame.bottom) <= 3, 'picture is vertically centered');
  if (effect.width) assert.deepEqual(effect, image, 'shader covers the same image bounds');
  const sides = kind !== 'desktop';
  assert.equal(layout.sides, sides);
  if (insets) {
    const [width, height] = layout.viewport;
    assert.deepEqual([safe.left,safe.top,safe.right,safe.bottom],
      [insets.left,insets.top,width - insets.right,height - insets.bottom], 'game keeps the simulated safe area');
  }
  if (fullscreen || sides) {
    assert.ok(withinSafeArea(image), 'picture fits inside the safe area');
    assert.deepEqual(layout.fullscreenOverflow, [[0,0],[0,0]], 'game and controls fit without scrolling');
    for (const [index, target] of layout.management.entries()) {
      assert.ok(withinSafeArea(target) && target.hit && target.width >= 44 && target.height >= 44,
        `${target.id} has a reachable 44×44 hit target at ${layout.viewport} (${target.x},${target.y})`);
      assert.ok((sides ? !overlaps(target, image) : target.bottom < frame.top) && touch.every(button => !overlaps(target, button)));
      assert.ok(layout.management.slice(index + 1).every(other => !overlaps(target, other)), target.id);
    }
  }
  if (fullscreen) {
    assert.equal(await page.locator('#player > :not(#game):not([inert]), #debug-panel:not([inert])').count(), 0);
    // Use Chromium's accessibility tree to verify native inert semantics.
    const session = await page.context().newCDPSession(page);
    const {nodes} = await session.send('Accessibility.getFullAXTree');
    await session.detach();
    const exposed = nodes.filter(node => !node.ignored);
    const buttons = exposed.filter(node => node.role?.value === 'button').map(node => node.name.value);
    if (sides) {
      assert.ok(buttons.includes('More'));
      for (const name of ['Hold to rewind', 'Hold to change speed', 'Start (Enter)']) assert.ok(buttons.includes(name));
    } else {
      assert.equal(buttons.length, 6);
      assert.ok(buttons.some(name => name.startsWith('Save state ')));
      for (const name of ['Save', 'Load', 'Hold to rewind', 'Hold to change speed', 'Exit fullscreen']) assert.ok(buttons.includes(name), name);
      assert.deepEqual(exposed.filter(node => node.role?.value === 'combobox').map(node => node.name.value), ['Hold speed multiplier']);
      assert.equal(exposed.some(node => ['heading','link','slider'].includes(node.role?.value)), false);
      assert.equal(layout.management.length, 7);
    }
    if (kind === 'desktop') assert.ok(touch.every(target => target.width === 0));
  } else if (!sides) {
    assert.ok(toolbar.bottom <= game.top, 'toolbar precedes gameplay');
    assert.ok(layout.toolbarTargets.every(({width,height}) => width >= 44 && height >= 44),
      'Mute, Fullscreen and speed controls have 44×44 hit targets');
  }
  if (kind === 'desktop' && !fullscreen) {
    assert.ok(frame.right < cartridge.left && cartridge.top === frame.top, 'slot sits beside the screen');
    assert.ok(frame.width > cartridge.width * 1.8, 'screen dominates the desktop layout');
  } else if (kind !== 'desktop') {
    if (!fullscreen) assert.ok(cartridge.top >= game.bottom + 24, 'slot is separated from gameplay');
    assert.deepEqual(touch.map(b => b.mask).sort((a,b) => a-b), [2,4,8,16,32,64,128,256,512,1024,2048]);
    const button = mask => touch.find(b => b.mask === mask);
    const a = button(4), b = button(8), start = button(2);
    const {pair} = layout;
    assert.equal(layout.pairHit, 'face-pair');
    assert.ok(pair.width >= 24 && pair.height >= 24 && withinSafeArea(pair));
    assert.equal(pair.left + pair.right, Math.min(a.left,b.left) + Math.max(a.right,b.right));
    assert.equal(pair.top + pair.bottom, a.top + b.bottom);
    assert.ok(!overlaps(pair,start) && layout.management.every(target => !overlaps(target,pair)));
    for (const [index,target] of touch.entries()) {
      assert.ok(target.width >= 44 && target.height >= 44, `button ${target.mask} has a practical touch target`);
      assert.ok(target.hit, `button ${target.mask} receives hits at its center`);
      assert.ok(withinSafeArea(target), `button ${target.mask} fits the safe area`);
      assert.ok(!overlaps(target,frame), `button ${target.mask} clears the screen`);
      assert.ok(touch.slice(index+1).every(other => !overlaps(target,other)), `button ${target.mask} clears other targets`);
    }
    for (const masks of [[16,32,64,128],[256,512,1024,2048]]) {
      const order = orientation === 'horizontal' ? masks : [...masks.slice(1),masks[0]];
      const [up,right,down,left] = order.map(button);
      assert.ok(up.top < left.top && left.top === right.top && down.top > left.top);
      assert.ok(left.left < up.left && up.left === down.left && down.left < right.left);
    }
    assert.ok(a.top < b.top, 'A is above B');
    const middle = (safe.left + safe.right) / 2;
    const gap = Math.min(...touch.filter(t => t !== start).map(t => Math.hypot(
      Math.max(0, t.left - start.right, start.left - t.right),
      Math.max(0, t.top - start.bottom, start.top - t.bottom))));
    const cramped = safe.bottom - safe.top < 230 || safe.right - safe.left < 330;
    assert.ok(gap >= (minStartGap ?? (cramped ? 12 : 20)), `START clearance ${gap}px at ${layout.viewport} ${orientation}`);
    const onRight = t => (layout.stacked ? t.left + t.width / 2 : t.left) >= middle;
    assert.ok(yPad.right <= middle && onRight(a) && onRight(b), `${orientation} controls at ${layout.viewport}`);
    if (!cramped || layout.stacked) assert.ok(start.left >= middle);
    if (orientation === 'horizontal') {
      assert.ok(yPad.bottom < xPad.top && yPad.left === xPad.left && a.left > b.left);
      if (layout.stacked) assert.ok(xPad.right <= image.left && image.bottom <= a.top && image.bottom <= start.top);
    } else {
      assert.ok(xPad.left >= middle && yPad.top === xPad.top && a.left < b.left);
      assert.ok(b.bottom <= xPad.top);
    }
    const controls = layout.management;
    for (const id of ['hold-rewind','hold-speed','more']) assert.ok(controls.some(t => t.id === id), id);
    if (!cramped) assert.ok(controls.some(t => t.id === (fullscreen ? 'exit-fullscreen' : 'fullscreen')));
    for (const t of controls) {
      if (['save-state','load-state','select-state'].includes(t.id)) assert.ok(t.right <= middle, t.id);
      else if (!cramped || ['hold-rewind','hold-speed','sound','volume'].includes(t.id)) assert.ok(onRight(t), t.id);
    }
    assert.ok([image.x,image.y,image.width,image.height].every(Number.isInteger));
    if (kind === 'portrait') {
      assert.ok(touch.concat(controls).every(t => t.top >= image.bottom), 'picture above controller');
    } else if (!layout.stacked) {
      assert.ok(Math.abs(image.left + image.right - safe.left - safe.right) <= 1);
      if (!layout.below) assert.ok(Math.abs(image.top + image.bottom - safe.top - safe.bottom) <= 1);
    }
    if (!fullscreen) assert.ok(toolbar.top >= game.bottom);
  }
  const management = ['#model','#pause','#reset','#load-rom','#settings','#display-effect'];
  for (const selector of fullscreen ? [] : management) {
    const box = await page.locator(selector).boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= layout.viewport[0], `${selector} fits viewport`);
    assert.ok(box.width >= 44 && box.height >= 44, `${selector} has practical touch target`);
  }
  return frame;
}
async function checkHorizontalTools(saveRows) {
  for (const id of ['sound','volume','speed-multiplier']) {
    assert.ok(await page.locator(`.right-side #${id}`).isVisible(), id);
  }
  for (const id of ['save-state','load-state']) {
    assert.equal(await page.locator(`.left-side #${id}`).isVisible(),saveRows >= 1,id);
  }
  assert.equal(await page.locator('.left-side #select-state').isVisible(),saveRows === 2);
}
// Exercise the live DOM after the player moves controls into and out of dialogs.
async function checkNativeGestures(gameplay, native) {
  await page.evaluate(({gameplay, native}) => {
    for (const selector of [...gameplay, ...native]) {
      const target = document.querySelector(selector);
      if (!target) throw Error(`Missing ${selector}`);
      const protectedArea = gameplay.includes(selector);
      if ((getComputedStyle(target).userSelect === 'none') !== protectedArea) {
        throw Error(`Unexpected selection policy on ${selector}`);
      }
      for (const type of ['selectstart', 'dragstart', 'contextmenu']) {
        const event = new Event(type, {bubbles:true, cancelable:true});
        target.dispatchEvent(event);
        if (event.defaultPrevented !== protectedArea) throw Error(`Unexpected ${type} on ${selector}`);
      }
    }
  }, {gameplay, native});
}
async function checkToolbarGap(x,y,endX,endY) {
  await page.evaluate(() => { delete window.gapMenuPrevented; });
  await page.evaluate(() => document.addEventListener('contextmenu', event => {
    window.gapMenuPrevented = event.defaultPrevented;
  }, {once:true}));
  await page.mouse.click(x,y,{button:'right'});
  assert.equal(await page.evaluate(() => window.gapMenuPrevented), true, 'menu in toolbar gap');
  await page.mouse.move(x,y);
  await page.mouse.down();
  await page.mouse.move(endX,endY,{steps:10});
  await page.mouse.up();
  assert.ok(await page.evaluate(() => getSelection().isCollapsed), 'drag from toolbar gap');
}
async function checkVolumeGap(session) {
  const mute = await page.locator('#sound').boundingBox();
  const slider = page.locator('#volume');
  const track = await slider.boundingBox();
  const x = (mute.x + mute.width + track.x) / 2;
  const y = track.y + track.height / 2;
  assert.ok(mute.x + mute.width < x && x < track.x);
  const preference = () => page.evaluate(() => localStorage.getItem('wonderswan:audio:v1'));
  const before = await preference();
  const level = await slider.inputValue();
  assert.notEqual(level, '0');
  await session.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[{id:1,x,y}]});
  assert.equal(await slider.inputValue(), level, 'touch beside the slider leaves volume unchanged before release');
  await session.send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
  assert.equal(await preference(), before, 'gap touch does not change saved audio settings');
  await slider.tap({position:{x:2,y:22}});
  assert.equal(await slider.inputValue(), '0', 'touch just inside the slider adjusts volume');
  await slider.tap();
}
async function checkTouchGaps(session) {
  const dispatch = (type, ...touchPoints) => session.send('Input.dispatchTouchEvent', {type,touchPoints});
  const pressed = page.locator('#speed-controls [aria-pressed="true"], .is-pressed');
  for (const [left,right,count] of [['#hold-rewind','#hold-speed',0], ['[data-button="8"]','[data-button="4"]',2]]) {
    const a = await page.locator(left).boundingBox();
    const b = await page.locator(right).boundingBox();
    const x = (a.x + a.width + b.x) / 2;
    const y = (a.y + b.y + b.height) / 2;
    assert.ok(a.x + a.width < x && x < b.x);
    await dispatch('touchStart', {id:1,x,y});
    assert.equal(await pressed.count(), count, `touch between ${left} and ${right} at (${x},${y})`);
    await dispatch('touchMove', {id:1,x:b.x + b.width / 2,y:b.y + b.height / 2});
    await inputFrames();
    assert.equal(await pressed.count(), count ? 1 : 0, `slide from gap onto ${right}`);
    await dispatch('touchEnd');
    await expectInput();
  }
}
async function checkLandscapePlay(session, point, dispatch) {
  const picture = () => page.locator('#screen').boundingBox();
  const speed = page.locator('#hold-speed');
  const focus = () => page.evaluate(() => document.activeElement.id);
  const tap = id => page.locator('#' + id).tap();
  const targetCode = async selector => {
    const label = page.locator(selector + ' .state-code');
    assert.ok(await label.isVisible(), selector);
    assert.ok(await label.evaluate(span => {
      const button = span.closest('button');
      const bounds = button.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(span);
      const text = range.getBoundingClientRect();
      return text.left >= bounds.left + button.clientLeft && text.right <= bounds.right - button.clientLeft
        && text.top >= bounds.top && text.bottom <= bounds.bottom && range.getClientRects().length === 1
        && button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight;
    }), selector + ' displays the complete destination inside the button');
    return label.textContent();
  };
  const chooseTarget = async code => {
    await tap('select-state');
    const choice = page.locator('.state-choice').filter({hasText:code});
    await choice.locator('.state-code').waitFor();
    await choice.tap();
    assert.equal(await targetCode('#select-state'),code);
  };
  const resize = async (width, height, expected, left = 0, right = 0) => {
    const insets = {top:0,left,right,bottom:left || right ? 21 : 0};
    await session.send('Emulation.setDeviceMetricsOverride', {width,height,mobile:true,deviceScaleFactor:1,
      screenOrientation:right ? {type:'landscapeSecondary',angle:270} : {type:'landscapePrimary',angle:90}});
    await session.send('Emulation.setSafeAreaInsetsOverride', {insets});
    await checkLayout({kind:'landscape',fullscreen:true,insets});
    const box = await picture();
    assert.deepEqual([box.width,box.height],expected, `${width}×${height} maximizes the whole-edge picture`);
    return box;
  };
  // Two three-row pads and their gap need 268px. Below that, stacking
  // the right buttons can still beat wide side gutters, even at 480px.
  await resize(480,267,[252,162]);
  await resize(480,268,[280,180]);
  for (const width of [479,480,481]) await resize(width,275,[280,180]);
  await resize(480,276,[280,180]);
  await resize(480,360,[378,243]);
  await resize(812,375,[574,369]);
  await resize(812,375,[546,351],44,0);
  await resize(812,375,[546,351],0,44);
  await resize(844,390,[602,387]);
  await checkTouchGaps(session);
  await checkVolumeGap(session);
  assert.ok(await page.locator('.right-side #sound').isVisible());
  assert.ok(await page.locator('.right-side #volume').isVisible());

  const wide = await resize(932,430,[658,423]);
  await checkNativeGestures(['#screen', '.left-side', '#hold-rewind svg', '#state-selection'],
    ['#volume', '#speed-multiplier', '#state-status']);
  for (const id of ['save-state','load-state','select-state','sound','volume','exit-fullscreen','speed-multiplier']) {
    assert.ok(await page.locator('#' + id).isVisible(),id);
  }
  const volume = page.getByRole('slider',{name:'Volume'});
  await volume.tap({position:{x:20,y:22}});
  const level = await volume.inputValue();
  await tap('sound');
  assert.equal(await page.locator('#sound').getAttribute('aria-pressed'),'true');
  await tap('sound');
  await tap('save-state');
  await page.waitForFunction(() => document.querySelector('#state-status').textContent.includes('saved.'));
  const selected = await page.locator('#state-selection').textContent();
  const first = await targetCode('#select-state');
  await tap('select-state');
  await page.locator('.state-choice').waitFor();
  await checkNativeGestures([], ['#state-picker-title', '#state-list', '#state-picker-status']);
  await tap('state-new');
  assert.ok(await page.locator('#load-state').isDisabled());
  assert.match(await page.locator('#select-state').innerText(), /New state/);
  await tap('save-state');
  await page.waitForFunction(() => document.querySelector('#state-status').textContent.includes('saved.'));
  const second = await targetCode('#select-state');
  assert.notEqual(second,first);
  await chooseTarget(first);
  assert.deepEqual(await picture(),wide);
  await resize(667,375,[462,297]);
  assert.equal(await targetCode('#select-state'),first);
  await chooseTarget(second);
  await resize(834,390,[602,387]);
  assert.equal(await targetCode('#select-state'),second);

  // The wide pads leave exactly one quick row at 226px.
  await resize(532,226,[252,162]);
  assert.ok(await page.locator('.left-side #save-state').isVisible());
  const compact = await resize(532,225,[252,162]);
  assert.equal(await page.locator('#save-state').isVisible(),false);
  assert.ok(await page.locator('.right-side #sound').isVisible());
  await tap('sound');
  await tap('sound');
  await tap('more');
  assert.equal(await focus(),'menu-close');
  assert.equal(await volume.inputValue(),level);
  await volume.tap();
  await page.locator('#speed-multiplier').selectOption('2');
  assert.equal(await targetCode('#select-state'),second);
  await chooseTarget(first);
  assert.equal(await focus(),'select-state');
  assert.equal(await page.locator('#state-selection').textContent(),selected);
  await tap('load-state');
  await page.waitForFunction(() => document.querySelector('#state-status').textContent.includes('loaded.'));
  await tap('pause');
  assert.ok(await speed.isDisabled());
  await tap('pause');
  await page.keyboard.press('Escape');
  assert.equal(await focus(),'more');
  assert.deepEqual(await picture(),compact);

  await resize(732,240,[364,234]);
  await checkHorizontalTools(1);
  await resize(640,300,[448,288]);
  await checkHorizontalTools(0);
  const quick = await resize(640,315,[448,288]);
  await checkHorizontalTools(1);
  assert.equal(await targetCode('#save-state'),first);
  await tap('more');
  await chooseTarget(second);
  await tap('menu-close');
  assert.equal(await targetCode('#save-state'),second);
  assert.deepEqual(await picture(),quick);
  const normal = await resize(640,360,[448,288]);
  await checkHorizontalTools(2);
  assert.equal(await targetCode('#select-state'),second);
  assert.equal(await page.locator('#speed-multiplier').inputValue(),'2');
  await page.locator('#speed-multiplier').selectOption('3');
  const direction = await point('[data-button="16"]',1);
  const fast = await point('#hold-speed',2);
  await page.evaluate(() => {
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function(...args) {
      window.audioRate = this.playbackRate.value;
      return start.apply(this,args);
    };
  });
  for (const first of [fast,direction]) {
    await dispatch('touchStart',[direction]);
    await dispatch('touchStart',[direction,fast]);
    await expectInput(0,1);
    await page.waitForFunction(() => window.audioRate === 3);
    await inputFrames();
    await expectInput(0,1);
    await dispatch('touchEnd',[first]);
    assert.equal(await speed.getAttribute('aria-pressed'),String(first === direction));
    await expectInput(0,first === fast ? 1 : 0);
    await dispatch('touchEnd',[]);
    await expectInput();
    await page.waitForFunction(() => Math.abs(window.audioRate - 1) < 0.01);
  }
  await dispatch('touchStart',[direction,fast]);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  assert.equal(await speed.getAttribute('aria-pressed'),'false');
  await expectInput();
  await dispatch('touchCancel',[]);
  await dispatch('touchStart',[await point('#hold-rewind',1)]);
  assert.equal(await page.locator('#hold-rewind').getAttribute('aria-pressed'),'true');
  await dispatch('touchEnd',[]);
  assert.equal(await page.locator('#hold-rewind').getAttribute('aria-pressed'),'false');
  assert.deepEqual(await picture(),normal);
  await tap('more');
  await session.send('Emulation.setDeviceMetricsOverride',{width:375,height:812,mobile:true,deviceScaleFactor:1});
  await checkLayout({kind:'portrait',fullscreen:true});
  assert.equal(await page.locator('#play-menu').isVisible(),false);
  assert.equal(await focus(),'screen');
  console.log('Touch fullscreen rotation, maximum picture, menu, state target, volume and independent direction/speed holds passed');
}
async function visibility(hidden) {
  await page.evaluate(hidden => {
    if (hidden) Object.defineProperty(document, 'hidden', { configurable:true, value:true });
    else delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}
const frames = () => page.evaluate(() => window.executedFrames);
async function expectNoFrames() {
  const before = await frames();
  await page.waitForTimeout(120);
  assert.equal(await frames(), before, 'suspension stops actual Wasm frames');
}
async function expectNewFrames(before) {
  await page.waitForFunction(before => window.executedFrames > before + 1, before);
}
function pageTransition(type, persisted = true) {
  return page.evaluate(({type,persisted}) => window.dispatchEvent(new PageTransitionEvent(type,{persisted})),
    {type,persisted});
}
async function openHelp() {
  await page.locator('#settings').click();
  await page.waitForFunction(() => document.querySelector('#help').open);
  assert.equal(await page.locator('#pause').textContent(),
    await page.locator('#empty-state').isVisible() ? 'Play' : 'Resume');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'help-close');
}
async function closeHelp(keyboard = false) {
  if (keyboard) await page.keyboard.press('Escape');
  else await page.locator('#help-close').click();
  await page.waitForFunction(() => !document.querySelector('#help').open);
  // Wait for the native dialog's queued close event and playback restoration.
  await page.waitForTimeout(50);
}
function checksum(bytes) {
  const sum = bytes.subarray(0,-2).reduce((sum, byte) => (sum + byte) & 0xffff, 0);
  bytes.writeUInt16LE(sum, bytes.length-2);
  return bytes;
}
async function speedKeyboardChecks() {
  await page.addInitScript(installPlayerClock);
  await page.addInitScript(observeFrameProgress, true);
  const button = page.getByRole('button', { name:'Hold to change speed' });
  const select = page.getByRole('combobox', { name:'Hold speed multiplier' });
  const held = () => button.getAttribute('aria-pressed');
  const advance = (from, to) => page.evaluate(([from, to]) => {
    const before = window.executedFrames;
    for (let ms = from; ms <= to; ms += 5) window.playerClock.step(ms);
    assertSingleChain();
    return window.executedFrames - before;

    function assertSingleChain() {
      if (window.playerClock.timers.size !== 1 || window.playerClock.frames.size !== 1) {
        throw new Error('Expected one production timer and one presentation callback');
      }
    }
  }, [from, to]);
  async function insert() {
    await page.locator('#rom').setInputFiles(rom);
    await page.waitForFunction(() => document.querySelector('#rom-status').textContent === 'Running',
      undefined, { polling:20 });
    await page.locator('#screen').focus();
  }

  await page.goto(base);
  await select.waitFor();
  assert.equal(await select.inputValue(), '2');
  assert.deepEqual(await select.locator('option').allTextContents(), ['0.25×','0.5×','0.75×','1.5×','2×','3×','4×','8×']);
  await insert();
  const beforeRtcSync = Date.now();
  assert.equal(await advance(0, 200), 15, 'startup uses the native frame rate');
  for (const [rate, expected] of [['0.5', 7], ['2', 30], ['4', 60]]) {
    await select.selectOption(rate);
    assert.equal(await held(), 'false');
    assert.equal(await advance(205, 400), 15, 'selecting alone keeps normal speed');
    await page.keyboard.down('f');
    assert.equal(await held(), 'true');
    assert.equal(await advance(0, 200), expected, `${rate}× follows the native frame duration`);
    await page.keyboard.up('f');
    assert.equal(await advance(0, 0), 0, 'release discards the previous rate’s budget');
    assert.equal(await advance(5, 200), 15, 'release restores the native frame rate');
  }
  const rtcSync = await page.evaluate(() => window.lastRtcSync);
  assert.ok(rtcSync >= beforeRtcSync && rtcSync <= Date.now(), 'RTC sync receives actual epoch milliseconds');

  await select.selectOption('2');
  await select.focus();
  await page.keyboard.down('f');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'screen');
  await select.focus();
  await page.keyboard.press('4');
  assert.equal(await select.inputValue(), '4', 'typing commits a multiplier through the native selector');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'screen', 'a committed change returns focus to gameplay');
  assert.equal(await held(), 'true', 'selecting with the keyboard preserves the F hold');
  await page.keyboard.down('ArrowRight');
  await page.keyboard.down('Enter');
  await advance(0, 80);
  await expectInput(0, 2, 2);
  assert.equal(await held(), 'true', 'guest direction and Start leave the F hold active');
  await page.keyboard.up('Enter');
  await page.keyboard.up('ArrowRight');
  await page.keyboard.up('f');
  assert.equal(await held(), 'false');
  await page.keyboard.down('z');
  await advance(0, 80);
  await expectInput(0, 0, 4);
  await page.keyboard.up('z');

  await page.keyboard.down('f');
  await select.selectOption('0.5');
  assert.equal(await button.locator('.speed-slow').isVisible(), true);
  assert.equal(await advance(0, 200), 7, 'an active multiplier change resets the budget');
  const box = await button.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.keyboard.up('f');
  assert.equal(await held(), 'true', 'releasing F leaves a mouse hold active');
  await page.mouse.move(box.x + box.width + 10, box.y + box.height);
  await page.keyboard.down('z');
  await advance(205, 265);
  await expectInput(0, 0, 4);
  await page.keyboard.up('z');
  await page.mouse.up();
  assert.equal(await held(), 'false', 'pointer capture handles release outside the button');
  for (const key of ['Space', 'Enter']) {
    await button.focus();
    await page.keyboard.down(key);
    assert.equal(await held(), 'true');
    await advance(0, 80);
    await expectInput();
    await page.keyboard.up(key);
    assert.equal(await held(), 'false');
  }

  await page.locator('#save-state').click();
  for (const cancel of [
    () => page.evaluate(() => window.dispatchEvent(new Event('blur'))),
    async () => { await visibility(true); await visibility(false); },
    async () => { await page.locator('#pause').click(); await page.locator('#pause').click(); },
    () => page.locator('#reset').click(),
    () => page.locator('#load-state').click(),
    async () => { await page.locator('#select-state').click(); await page.locator('#state-close').click(); },
  ]) {
    await page.keyboard.down('f');
    assert.equal(await held(), 'true');
    await cancel();
    await page.keyboard.down('f');
    assert.equal(await held(), 'false', 'a held key repeat cannot reactivate after cleanup');
    await page.keyboard.up('f');
  }
  await page.reload();
  await insert();
  assert.equal(await select.inputValue(), '0.5');
  assert.equal(await held(), 'false');
  assert.equal(await advance(0, 200), 15, 'reload restores the choice and starts at 1×');
  console.log('Hold speed: deterministic native, 0.5×, 2× and 4× pacing, wall-clock RTC, preference reload, keyboard/mouse overlap and lifecycle cleanup passed');
}
try {
  await page.goto(base);
  await page.waitForFunction(() => !document.querySelector('#model').disabled);
  assert.equal(await page.getByRole('heading', { name:'wonderswan-rust',exact:true }).count(), 1);
  assert.equal(await page.getByRole('link', { name:'GitHub' }).getAttribute('href'), 'https://github.com/takahirox/wonderswan-rust');
  assert.equal(await page.getByRole('button', { name:'Help',exact:true }).isVisible(), true);
  assert.equal(await page.getByRole('combobox', { name:'Display',exact:true }).isVisible(), true);
  assert.equal(await page.locator('#display-effect').inputValue(), 'retro-crt');
  assert.equal(await page.locator('#debug-toggle').isChecked(), false);
  assert.equal(await page.locator('#debug-panel').isVisible(), false);
  assert.equal(await page.locator('#help').isVisible(), false);
  assert.equal(await page.locator('#touch-controls').isVisible(), false);
  await checkIconButton('Mute');
  await checkIconButton('Fullscreen');
  const initialScreen = await checkLayout();
  const speedBox = await page.locator('#hold-speed').boundingBox();
  const picture = await page.locator('#display').boundingBox();
  const speedX = speedBox.x + speedBox.width / 2;
  await checkToolbarGap(speedX, (speedBox.y + speedBox.height + picture.y) / 2, speedX, speedBox.y + 3);
  const state = await page.locator('#select-state').boundingBox();
  const fullscreen = await page.locator('#fullscreen').boundingBox();
  await checkToolbarGap(fullscreen.x + fullscreen.width / 2, (state.y + state.height + fullscreen.y) / 2,
    picture.x + picture.width / 2, picture.y + picture.height / 2);
  await checkNativeGestures(['#game', '#screen', '#controls', '#pause', '#hold-speed', '#volume-value', '#state-selection'],
    ['.brand h1', '.brand a', '#volume', '#speed-multiplier', '#error', '#help p', '#cartridge-picker-title', '#rom-title']);
  await screenshot('desktop-empty');
  await page.setViewportSize({ width:744,height:800 });
  await checkLayout();
  await page.setViewportSize({ width:1280,height:800 });
  await page.locator('#display-effect').selectOption('clean');
  await page.locator('#display-effect').focus();
  for (const id of ['fullscreen','screen','load-rom']) {
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id),id);
    assert.equal(await page.locator(`#${id}`).evaluate(el => el.matches(':focus-visible')),true);
  }
  assert.equal(await page.locator('#model').inputValue(), 'crystal');
  assert.equal(await page.locator('#model option').count(), 3);
  assert.equal(await page.locator('#screen').getAttribute('width'), '224');
  assert.equal(await page.locator('#screen').getAttribute('height'), '144');
  assert.equal(await page.locator('#rom-status').textContent(), 'No ROM loaded');
  assert.equal(await page.evaluate(() => window.locks.requests), 0);
  assert.equal(await page.locator('#rom-title').textContent(), 'No ROM loaded');
  assert.equal(await page.locator('#empty-state').isVisible(), true);
  assert.equal(await page.getByRole('button', {name:'Insert cartridge',exact:true}).count(), 1);
  assert.equal(await page.locator('#rom').getAttribute('accept'), '.ws,.wsc');
  assert.equal(await page.locator('#pause').isDisabled(), true);
  assert.equal(await page.locator('#reset').isDisabled(), true);
  // Simulate Safari's pointer activation without native button focus.
  await page.locator('#settings').evaluate(button => {
    button.addEventListener('mousedown', event => event.preventDefault(), {once:true});
  });
  await openHelp();
  await page.locator('#debug-toggle').check();
  await closeHelp(true);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'settings');
  assert.equal(await page.locator('#debug-rom').textContent(), 'None');
  assert.equal(await page.locator('#debug-bytes').textContent(), '0');
  assert.equal(await page.locator('#debug-frames').textContent(), '0');
  await page.locator('#debug-close').click();
  await cancelPicker();
  await visibility(true);
  await visibility(false);
  await expectNoFrames();
  assert.equal(await page.locator('#rom-status').textContent(), 'No ROM loaded');
  const countBeforeFile = requests.length;
  const longName = `${'wonder-swan-'.repeat(18)}cartridge.wsc`;
  await load({ name:longName, mimeType:'application/octet-stream', buffer:await readFile(rom) });
  assert.equal(await page.locator('#rom-title').getAttribute('title'), longName);
  assert.equal(await page.locator('#rom-title').evaluate(title => title.scrollWidth > title.clientWidth), true);
  assert.deepEqual(await checkLayout(), initialScreen, 'filename and playback status leave screen geometry stable');
  await load();
  assert.equal(await page.locator('#empty-state').isVisible(), false);
  const effectSelect = page.locator('#display-effect');
  await effectSelect.selectOption('retro-crt');
  await screenshot('desktop-playing');
  if (process.env.WS_SMOKE_SCREENSHOT) await page.screenshot({path:process.env.WS_SMOKE_SCREENSHOT,fullPage:true});
  await page.keyboard.down('ArrowRight');
  await expectInput(0,2);
  await effectSelect.focus();
  await expectInput();
  await page.keyboard.up('ArrowRight');
  await page.keyboard.press('c');
  assert.equal(await effectSelect.inputValue(),'clean');
  assert.equal(await page.locator('#screen').getAttribute('data-effect'),'clean');
  assert.equal(await page.evaluate(() => document.activeElement.id),'display-effect');
  assert.equal(await page.locator('#rom-status').textContent(),'Running');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id),'screen');
  await page.keyboard.down('ArrowRight');
  await expectInput(0,2);
  await page.keyboard.up('ArrowRight');
  await expectInput();
  for (const model of ['crystal','mono','color']) {
    if (model !== 'crystal') await page.locator('#model').selectOption(model);
    await initial();
    await page.keyboard.down('ArrowRight');
    await expectInput(0,2);
    await page.keyboard.up('ArrowRight');
    await expectInput();
  }
  await page.locator('#pause').click();
  const paused = await frame();
  await tap('ArrowRight');
  assert.equal(await frame(), paused);
  await page.locator('#pause').click();
  await page.keyboard.down('d');
  await expectInput(0,2);
  const beforeReset = await page.evaluate(() => window.reboots);
  await page.getByRole('button', { name:'Reset', exact:true }).focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => window.reboots), beforeReset + 1);
  await page.keyboard.up('d');
  await initial();
  await page.keyboard.down('ArrowRight');
  await expectInput(0,2);
  await page.locator('#model').selectOption('crystal');
  await page.keyboard.up('ArrowRight');
  await initial();
  await page.keyboard.down('ArrowRight');
  await expectInput(0,2);
  await visibility(true);
  await visibility(true);
  assert.equal(await locks(), 0);
  assert.equal(await page.locator('#pause').textContent(), 'Resume');
  await expectNoFrames();
  const beforeVisible = await frames();
  await visibility(false);
  await visibility(false);
  await expectNewFrames(beforeVisible);
  assert.equal(await locks(), 1);
  await expectInput();
  await page.keyboard.up('ArrowRight');
  await pageTransition('pagehide');
  assert.equal(await locks(), 0);
  await visibility(true);
  await visibility(false);
  assert.equal(await locks(), 0);
  await expectNoFrames();
  const beforeRestore = await frames();
  await pageTransition('pageshow');
  await pageTransition('pageshow');
  await expectNewFrames(beforeRestore);
  assert.equal(await locks(), 1);
  await page.locator('#pause').click();
  await visibility(true);
  await pageTransition('pagehide');
  await pageTransition('pageshow');
  await visibility(false);
  await expectNoFrames();
  assert.equal(await page.locator('#pause').textContent(), 'Resume', 'manual pause survives visibility and page restoration');
  assert.equal(await locks(), 0);
  await page.locator('#pause').click();
  await initial();
  await cancelPicker();
  assert.equal(await page.locator('#rom-status').textContent(), 'Running');
  await load();
  assert.equal(requests.length, countBeforeFile, 'local ROM selection must not send requests');
  assert.equal(await page.locator('#rom-title').textContent(), longName, 'reimport leaves the inserted name intact');
  await rejectEmptyRom();
  assert.equal(await page.getByRole('alert').filter({ hasText:'Could not load' }).isVisible(), true);
  assert.equal(await page.locator('#rom-title').textContent(), longName, 'invalid file preserves cartridge');
  assert.equal(await page.locator('#rom-status').textContent(), 'Running');
  await load();
  assert.equal(await page.locator('#error').textContent(), '');
  console.log('Empty startup/cancellation, three-model local ROM CPU/input, Pause/Reset/model clearing, no uploads and invalid-file recovery passed');
  // Modal input isolation, native focus confinement, Escape, and conditional resume.
  await page.locator('#settings').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#help').open);
  assert.equal(await page.locator('#pause').textContent(), 'Resume');
  const dialogFrame = await frame();
  await tap('ArrowRight');
  await tap('w');
  assert.equal(await frame(), dialogFrame);
  for (let i=0; i<20; i++) {
    await page.keyboard.press('Tab');
    // Native dialogs may send Tab to browser chrome (activeElement becomes body).
    assert.equal(await page.evaluate(() => document.activeElement === document.body || document.querySelector('#help').contains(document.activeElement)), true);
  }
  await closeHelp(true);
  assert.equal(await page.locator('#pause').textContent(), 'Pause');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'screen');
  await initial();
  await page.locator('#pause').click();
  await openHelp();
  await closeHelp();
  assert.equal(await page.locator('#pause').textContent(), 'Resume', 'manually paused stays paused');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'settings');
  await page.locator('#pause').click();
  await openHelp();
  await visibility(true);
  await visibility(false);
  await expectNoFrames();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'help-close');
  await closeHelp(true);
  await initial();
  await openHelp();
  await visibility(true);
  await closeHelp();
  await expectNoFrames();
  await visibility(false);
  await initial();
  console.log('Simulated visibility and page lifecycle suspend/resume, Help overlap, manual pause and held input passed with real Wasm frames');
  await page.locator('#screen').focus();

  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(40);
  await page.locator('#settings').click();
  await page.keyboard.up('ArrowRight');
  await closeHelp();
  await expectInput();
  const releasedFrame = await frame();
  await page.waitForTimeout(200);
  assert.equal(await frame(), releasedFrame, 'overlay clears held keys');
  await page.locator('#reset').click();
  await initial();
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(40);
  await page.locator('#model').focus();
  await page.keyboard.up('ArrowRight');
  await page.waitForTimeout(50);
  await expectInput();
  const focusFrame = await frame();
  await tap('d'); // no model label starts with D; native select typeahead does not change models
  assert.equal(await frame(), focusFrame, 'select focus clears and blocks gameplay keys');
  await page.locator('#reset').click();
  await initial();

  await openHelp();
  await page.locator('#debug-toggle').check();
  assert.equal(await locks(), 0);
  await closeHelp();
  assert.equal(await locks(), 1);
  assert.equal(await page.locator('#debug-panel').isVisible(), true);
  assert.equal(await page.locator('#debug-bytes').textContent(), '131072');
  assert.equal(await page.locator('#debug-rom').textContent(), longName);
  await page.waitForTimeout(550);
  assert.ok(Number(await page.locator('#debug-frames').textContent()) > 0);
  await page.locator('#debug-panel summary').click();
  assert.equal(await page.locator('#debug-panel details').getAttribute('open'), null);
  await page.locator('#debug-panel summary').click();
  await checkLayout();
  await screenshot('desktop-debug');
  await page.locator('#debug-close').click();
  assert.equal(await page.locator('#debug-panel').isVisible(), false);
  await openHelp();
  assert.equal(await page.locator('#debug-toggle').isChecked(), false);
  await page.locator('#debug-toggle').check();
  await page.locator('#debug-toggle').uncheck();
  await closeHelp(true);
  assert.equal(await page.locator('#debug-panel').isVisible(), false);
  console.log('Dialog focus/Escape, input isolation, conditional resume, and Debug Mode default/on/off passed');

  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await page.locator('#pause').click();
    const pausedFrame = await frame();
    const persisted = () => page.evaluate(() => Object.entries(localStorage).sort());
    const title = await page.locator('#rom-title').textContent();
    await effectSelect.selectOption('lcd-light');
    const saved = await persisted();
    const effect = await page.locator('#screen').getAttribute('data-effect');
    const beforeFullscreen = await frames();
    await page.getByRole('button', { name:'Fullscreen', exact:true }).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.fullscreenElement?.id === 'game' && document.activeElement.id === 'screen');
    const fullscreenFrame = await checkLayout({ fullscreen:true });
    await screenshot('desktop-fullscreen', false);
    for (let i=0; i<3; i++) {
      await page.keyboard.press('Tab');
      assert.ok(await page.evaluate(() => document.activeElement === document.body
        || document.fullscreenElement.contains(document.activeElement)));
    }
    // Emulate a viewport resize without changing the fullscreen window bounds.
    const metrics = await page.context().newCDPSession(page);
    await metrics.send('Emulation.setDeviceMetricsOverride', {width:682,height:732,deviceScaleFactor:1,mobile:false});
    assert.notDeepEqual(await checkLayout({ fullscreen:true }), fullscreenFrame);
    assert.equal(await frame(), pausedFrame);
    assert.equal(await frames(), beforeFullscreen, 'fullscreen and resize redraw a frozen Wasm frame');
    assert.equal(await page.locator('#screen-effect').isVisible(), true);
    await page.locator('#screen').focus();
    await page.keyboard.press('Escape');
    await waitForFullscreenExit();
    assert.equal(await page.locator('#pause').textContent(), 'Resume');
    assert.equal(await page.locator('#rom-title').textContent(), title);
    assert.equal(await page.locator('#screen').getAttribute('data-effect'), effect);
    assert.deepEqual(await persisted(), saved);
    await metrics.send('Emulation.clearDeviceMetricsOverride');
    await metrics.detach();
    await page.setViewportSize({ width:1280,height:800 });
    await page.locator('#pause').click();
    await initial();
    console.log('Actual Chromium desktop gameplay fullscreen, paused redraw, isolated Tab focus and Escape exit passed');
  } else console.log('Native fullscreen unavailable; graceful fallback tested below');
  // Deterministically exercise unsupported and rejected Fullscreen API branches.
  await page.evaluate(() => Object.defineProperty(document, 'fullscreenEnabled', { configurable:true, value:false }));
  await page.locator('#fullscreen').click();
  assert.match(await page.locator('#fullscreen-status').textContent(), /unavailable/);
  await checkInViewport('#fullscreen-status');
  await page.evaluate(() => {
    Object.defineProperty(document, 'fullscreenEnabled', { configurable:true, value:true });
    document.querySelector('#game').requestFullscreen = () => Promise.reject(new Error('test rejection'));
  });
  await page.locator('#fullscreen').click();
  await page.waitForFunction(() => document.querySelector('#fullscreen-status').textContent.includes('Could not enter'));
  assert.equal(await page.locator('#pause').textContent(), 'Pause');

  // A checksum-valid unsupported opcode exercises the real CPU error path.
  const broken = Buffer.from(await readFile(rom));
  broken[65536] = 0x0f;
  await page.locator('#rom').setInputFiles({ name:'unsupported.ws', mimeType:'application/octet-stream', buffer:checksum(broken) });
  await page.waitForFunction(() => document.querySelector('#error').textContent.includes('Execution stopped'));
  assert.equal(await page.locator('#rom-status').textContent(), 'Stopped');
  assert.equal(await page.locator('#pause').isDisabled(), true);
  assert.match(await page.locator('#error').textContent(), /Try Reset/);
  assert.equal(await locks(), 0);
  await visibility(true);
  await visibility(false);
  await expectNoFrames();
  assert.equal(await page.locator('#rom-status').textContent(), 'Stopped');
  await page.locator('#rom').setInputFiles(rom);
  await initial();
  console.log('Fullscreen fallback/rejection, stopped execution feedback, and recovery passed');

  assert.ok(requests.some(r => r.url.endsWith('.wasm')));
  assert.ok(requests.every(r => r.method === 'GET'));
  assert.ok(requests.every(r => !/\.(ws|wsc)(?:[?#]|$)/i.test(r.url)), 'no ROM network requests at startup or selection');
  assert.deepEqual(errors, []);
  console.log('Production base path, Wasm loading, local-only cartridges and no browser errors passed');

  // Isolated fault injection: no production network/service is modified.
  const recovery = await browser.newContext({ viewport:{width:812,height:375}, isMobile:true, hasTouch:true, serviceWorkers:'block' });
  await recovery.addInitScript(observeFrameProgress);
  await recovery.addInitScript(() => localStorage.setItem('wonderswan:display:v1','clean'));
  page = await recovery.newPage();
  page.on('pageerror', error => errors.push(error.message));
  let releaseWasm;
  const wasmGate = new Promise(resolve => { releaseWasm = resolve; });
  await page.route('**/*.wasm', async route => {
    await wasmGate;
    await route.fulfill({ status:503, body:'simulated unavailable Wasm' });
  });
  await page.goto(base);
  assert.equal(await page.locator('#rom-status').textContent(), 'Loading WebAssembly…');
  assert.equal(await page.locator('#load-rom').isDisabled(), true);
  for (const name of ['Mute', 'Fullscreen']) {
    assert.equal(await page.getByRole('button', { name, exact:true }).isDisabled(), true);
  }
  assert.equal(await page.locator('[data-button]:enabled').count(), 0, 'touch controls disabled before initialization');
  releaseWasm();
  await page.waitForFunction(() => !document.querySelector('#retry').hidden);
  assert.match(await page.locator('#error').textContent(), /Could not initialize/);
  await page.locator('.feedback-row').filter({has:page.locator('#retry')}).scrollIntoViewIfNeeded();
  await checkInViewport('#error');
  await checkInViewport('#retry');
  await page.unroute('**/*.wasm');
  await page.locator('#retry').click();
  await page.waitForFunction(() => !document.querySelector('#model').disabled);
  assert.equal(await page.locator('#error').textContent(), '');

  // Gate actual local Blob reads to exercise load races without a ROM server.
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    window.fileReads = [];
    Blob.prototype.arrayBuffer = function() {
      const file = this;
      return new Promise((resolve,reject) => window.fileReads.push({
        resolve:() => read.call(file).then(resolve,reject),
        reject:() => reject(new Error('simulated local read failure')),
      }));
    };
  });
  const localFile = {name:'local.wsc',mimeType:'application/octet-stream',buffer:await readFile(rom)};
  async function beginRead(file = localFile) {
    await page.locator('#rom').setInputFiles(file);
    await page.waitForFunction(() => window.fileReads.length > 0);
    assert.equal(await page.locator('#rom-status').textContent(), 'Loading ROM…');
  }
  const finishRead = (fail=false) => page.evaluate(fail => window.fileReads.shift()[fail ? 'reject' : 'resolve'](),fail);
  await beginRead();
  await finishRead(true);
  await page.waitForFunction(() => document.querySelector('#error').textContent.includes('simulated local read failure'));
  assert.equal(await page.locator('#rom-status').textContent(), 'No ROM loaded');
  assert.equal(await page.locator('#empty-state').isVisible(), true);
  await beginRead();
  await openHelp();
  await finishRead();
  await page.waitForFunction(() => document.querySelector('#rom-title').textContent === 'local.wsc');
  assert.equal(await page.locator('#pause').textContent(), 'Resume', 'late load stays paused behind modal');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'help-close', 'late load preserves dialog focus');
  await closeHelp(true);
  await initial();
  await beginRead();
  await finishRead(true);
  await page.waitForFunction(() => document.querySelector('#error').textContent.includes('simulated local read failure'));
  assert.equal(await page.locator('#rom-title').textContent(), 'local.wsc', 'failed read preserves current ROM');
  assert.equal(await page.locator('#rom-status').textContent(), 'Running');
  await page.locator('#pause').click();
  await beginRead();
  await finishRead(true);
  await page.waitForFunction(() => document.querySelector('#error').textContent.includes('simulated local read failure'));
  assert.equal(await page.locator('#rom-status').textContent(), 'Paused', 'failure preserves prior pause');
  await beginRead();
  await visibility(true);
  await visibility(false);
  await expectNoFrames();
  await finishRead();
  await page.waitForFunction(() => document.querySelector('#rom-status').textContent === 'Paused');
  await expectNoFrames();

  await page.locator('#load-rom').focus();
  await beginRead(verticalRom);
  await visibility(true);
  await finishRead();
  await page.waitForFunction(() => document.querySelector('#rom-title').textContent === 'keypad-vertical.ws');
  assert.equal(await page.locator('#rom-status').textContent(), 'Paused');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'load-rom', 'background completion leaves focus alone');
  await expectNoFrames();
  await visibility(false);
  await initial();

  // Reset/model changes and newer selections invalidate an older read.
  for (const action of ['reset','model','newer']) {
    await beginRead();
    if (action === 'newer') {
      await page.locator('#rom').setInputFiles({...localFile,name:'newer.ws'});
      await page.waitForFunction(() => window.fileReads.length === 2);
      await page.evaluate(() => window.fileReads.pop().resolve());
    } else if (action === 'model') await page.locator('#model').selectOption('mono');
    else await page.locator('#reset').click();
    await initial();
    const title = await page.locator('#rom-title').textContent();
    await finishRead(action === 'reset');
    await page.waitForTimeout(80);
    assert.equal(await page.locator('#rom-title').textContent(), title);
    assert.equal(await page.locator('#error').textContent(), '');
    assert.equal(await page.locator('#rom-status').textContent(), 'Running');
  }
  await beginRead(verticalRom);
  await pageTransition('pagehide', false);
  await finishRead();
  await pageTransition('pageshow', false);
  await visibility(false);
  await expectNoFrames();
  assert.equal(await page.locator('#rom-title').textContent(), 'newer.ws', 'departed page discards the late replacement');
  assert.deepEqual(errors, []);
  await recovery.close();
  console.log('Wasm initialization/retry, failed local reads, cartridge preservation and asynchronous read/modal/background/reset/replacement races passed');

  const mobile = await browser.newContext({ viewport:{width:375,height:812}, isMobile:true, hasTouch:true, serviceWorkers:'block' });
  await mobile.addInitScript(observeFrameProgress);
  await mobile.addInitScript(() => localStorage.setItem('wonderswan:display:v1','clean'));
  page = await mobile.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await page.waitForFunction(() => !document.querySelector('#model').disabled);
  assert.equal(await page.locator('.dpad[data-input="fixed"] .joystick:visible').count(), 2);
  assert.equal(await page.locator('#slide-input:checked, #adjacent-buttons:checked').count(), 2);
  // Exercise the eleven individual buttons in the layout sweep.
  await page.locator('#more').tap();
  await page.locator('#x-input').selectOption('dpad');
  await page.locator('#y-input').selectOption('dpad');
  await page.locator('#menu-close').tap();
  await checkLayout({ kind:'portrait' });
  assert.equal(await page.locator('#touch-controls .dpad:visible').count(), 2);
  await screenshot('mobile-empty');
  await checkNativeGestures(['.fullscreen-layout', '.x-pad', '[data-button="256"]', '.start', '#more'],
    ['#volume', '#fullscreen-status']);
  await page.locator('#more').tap();
  await checkNativeGestures([], ['#play-menu-title', '#play-menu #error', '#play-menu #x-input', '#play-menu #notice']);
  await page.locator('#play-menu-title').dblclick();
  assert.ok(await page.evaluate(() => getSelection().toString().trim()), 'More text remains selectable');
  await page.locator('#x-input').selectOption('fixed');
  await checkNativeGestures(['.x-pad .joystick'], []);
  assert.equal(await page.locator('.x-pad .joystick').getAttribute('aria-disabled'), 'true');
  await page.locator('#x-input').selectOption('dpad');
  await page.locator('#menu-close').tap();
  assert.equal(await page.getByRole('slider',{name:'Volume',exact:true}).inputValue(),'70');
  const mobileMute = page.getByRole('button', { name:'Mute', exact:true });
  await mobileMute.tap();
  assert.equal(await mobileMute.getAttribute('aria-pressed'),'true');
  await mobileMute.tap();
  assert.equal(await mobileMute.getAttribute('aria-pressed'),'false');
  await page.locator('#volume').tap();
  await page.evaluate(() => Object.defineProperty(document, 'fullscreenEnabled', { configurable:true, value:false }));
  for (const [width,height,inMenu] of [[312,229,true],[844,390,false]]) {
    await page.setViewportSize({width,height});
    if (inMenu) await page.locator('#more').tap();
    const notice = page.locator(inMenu ? '#play-menu #fullscreen-status' : '.fullscreen-layout > #fullscreen-status');
    for (let attempt = 1; attempt <= 2; attempt++) {
      await page.locator('#fullscreen').tap();
      assert.match(await notice.textContent(), /unavailable/);
      await checkInViewport('#fullscreen-status');
      // Finish the actual fade without sleeping three seconds between attempts.
      assert.deepEqual(await notice.evaluate(element => {
        const style = getComputedStyle(element);
        const before = [style.opacity, style.pointerEvents];
        element.getAnimations()[0].finish();
        return [...before, style.opacity, style.pointerEvents];
      }), ['1','auto','0','none'], `fullscreen feedback at ${width}×${height}, attempt ${attempt}`);
    }
    if (inMenu) await page.locator('#menu-close').tap();
  }
  await page.evaluate(() => delete document.fullscreenEnabled);
  const cdp = await mobile.newCDPSession(page);
  await checkVolumeGap(cdp);
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await page.locator('#fullscreen').tap();
    await checkLayout({kind:'landscape',fullscreen:true});
    assert.ok(await page.locator('#empty-state').isVisible());
    assert.ok(await page.locator('#save-state').isDisabled());
    await page.locator('#exit-fullscreen').tap();
    await waitForFullscreenExit();
  }
  await page.setViewportSize({width:375,height:812});
  await load();
  await page.evaluate(() => window.scrollTo(0,0));
  await checkLayout({ kind:'portrait' });
  const controlGeometry = () => Promise.all(['#pause','#reset','#game'].map(selector => page.locator(selector).boundingBox()));
  const playingGeometry = await controlGeometry();
  await checkTouchGaps(cdp);
  await faceButtonChecks(page, cdp, expectInput, inputFrames);
  await screenshot('mobile-playing', false);
  await page.locator('#pause').tap();
  assert.deepEqual(await controlGeometry(), playingGeometry, 'Resume leaves the player and gameplay targets in place');
  await page.locator('#pause').tap();
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    const speed = page.locator('#hold-speed');
    await page.locator('#speed-multiplier').selectOption('3');
    await page.keyboard.down('f');
    assert.equal(await speed.getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name:'Fullscreen', exact:true }).tap();
    await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
    await checkLayout({ kind:'portrait', fullscreen:true });
    assert.equal(await speed.getAttribute('aria-pressed'), 'false');
    await page.keyboard.up('f');
    assert.equal(await page.locator('.right-side #speed-multiplier').inputValue(), '3');
    const session = await mobile.newCDPSession(page);
    const point = async (selector, id) => {
      const box = await page.locator(selector).boundingBox();
      return { x:box.x + box.width / 2, y:box.y + box.height / 2, id };
    };
    const dispatch = (type, touchPoints) => session.send('Input.dispatchTouchEvent', {type, touchPoints});
    const reverse = page.locator('#hold-rewind');
    const reversePoint = await point('#hold-rewind', 1);
    await dispatch('touchStart', [reversePoint]);
    assert.equal(await reverse.getAttribute('aria-pressed'), 'true');
    await dispatch('touchEnd', []);
    assert.equal(await reverse.getAttribute('aria-pressed'), 'false');
    await expectInput();
    const speedPoint = await point('#hold-speed', 1);
    const aPoint = await point('[data-button="4"]', 2);
    const picture = await page.locator('#screen').boundingBox();
    await dispatch('touchStart', [speedPoint]);
    await dispatch('touchStart', [speedPoint, aPoint]);
    assert.equal(await speed.getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await page.locator('#screen').boundingBox(), picture, 'holding speed leaves the picture in place');
    await expectInput(0, 0, 4);
    await dispatch('touchMove', [await point('#hold-rewind', 1), await point('.start', 2)]);
    assert.equal(await speed.getAttribute('aria-pressed'), 'true');
    assert.equal(await reverse.getAttribute('aria-pressed'), 'false');
    assert.ok(await page.evaluate(() => getSelection().isCollapsed));
    await expectInput(); // A released over Start, which remains untouched.
    await dispatch('touchCancel', []);
    assert.equal(await speed.getAttribute('aria-pressed'), 'false');
    await expectInput();
    await dispatch('touchStart', [speedPoint]);
    assert.equal(await speed.getAttribute('aria-pressed'), 'true');
    await dispatch('touchEnd', []);
    assert.equal(await speed.getAttribute('aria-pressed'), 'false');
    await checkLandscapePlay(session,point,dispatch);
    await session.detach();
    await screenshot('mobile-portrait-horizontal-fullscreen', false);
    await checkIconButton('Exit fullscreen');
    await page.getByRole('button', { name:'Exit fullscreen', exact:true }).tap();
    await waitForFullscreenExit();
    assert.equal(await page.locator('.right-side #speed-multiplier').inputValue(), '3');

    for (const [trigger, dialog, close] of [
      ['settings', 'help', 'help-close'],
      ['load-rom', 'cartridge-picker', 'cartridge-close'],
    ]) {
      await page.locator('#game').evaluate((game, trigger) => {
        const request = game.requestFullscreen;
        game.requestFullscreen = function () {
          game.requestFullscreen = request;
          // Open the modal after native entry, before the queued fullscreenchange handler.
          return request.call(this).then(() => document.getElementById(trigger).click());
        };
        window.fullscreenEntry = null;
        document.addEventListener('fullscreenchange', () => {
          window.fullscreenEntry = {
            fullscreen: document.fullscreenElement?.id,
            dialog: document.querySelector('dialog[open]')?.id,
            focus: document.activeElement.id,
          };
        }, { capture: true, once: true });
      }, trigger);
      await page.locator('#fullscreen').tap();
      const entry = await page.waitForFunction(() => window.fullscreenEntry);
      assert.deepEqual(await entry.jsonValue(), { fullscreen:'game', dialog, focus:close });
      assert.equal(await page.locator(`#${dialog}`).evaluate(dialog => dialog.inert), false);
      await page.waitForFunction(() => !document.fullscreenElement && !document.querySelector('#controls').inert);
      assert.equal(await page.evaluate(() => document.activeElement.id), close);
      await page.locator(`#${close}`).tap();
      assert.equal(await page.locator(`#${dialog}`).evaluate(dialog => dialog.open), false);
      await initial();
    }
    console.log('Help and cartridge picker keep focus and remain dismissible when they open during native fullscreen entry');
  }
  const mobileEffect = page.locator('#display-effect');
  for (const effect of ['clean','retro-crt']) {
    await mobileEffect.selectOption(effect);
    await mobileEffect.focus();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#screen:focus-visible').getAttribute('data-effect'), effect);
    const { style, width, color, background } = await page.locator('#display').evaluate(frame => {
      const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(frame);
      return { style:outlineStyle, width:outlineWidth, color:outlineColor,
        background:getComputedStyle(document.documentElement).backgroundColor };
    });
    assert.equal(style, 'solid', `${effect} has a visible keyboard focus ring`);
    assert.ok(parseFloat(width) >= 2, `${effect} has a clear outline`);
    const contrast = [luminance(color), luminance(background)].sort((a,b) => a-b);
    assert.ok((contrast[1]+0.05)/(contrast[0]+0.05) >= 3, `${effect} focus ring contrasts with the page`);
  }
  await mobileEffect.selectOption('clean');
  async function touch(button, type) {
    const box = await page.locator(`[data-button="${button}"]`).boundingBox();
    await cdp.send('Input.dispatchTouchEvent', { type,
      touchPoints:type === 'touchEnd' || type === 'touchCancel' ? [] : [{x:box.x+box.width/2, y:box.y+box.height/2, id:1}] });
  }
  for (const [button,y,x,a] of [
    [16,0,1,0],[32,0,2,0],[64,0,4,0],[128,0,8,0],
    [256,1,0,0],[512,2,0,0],[1024,4,0,0],[2048,8,0,0],
    [4,0,0,4],[8,0,0,8],[2,0,0,2],
  ]) {
    await touch(button,'touchStart');
    await expectInput(y,x,a);
    assert.equal(await page.locator(`[data-button="${button}"]`).evaluate(b => b.classList.contains('is-pressed')),true);
    await touch(button,'touchEnd');
    await expectInput();
    assert.equal(await page.locator('.is-pressed').count(),0);
  }
  await touch(32,'touchStart');
  await expectInput(0,2);
  await page.waitForTimeout(200);
  await expectInput(0,2);
  await touch(32,'touchCancel');
  await expectInput();
  await touch(32,'touchStart');
  await expectInput(0,2);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await touch(32,'touchEnd');
  await expectInput();
  await page.evaluate(() => window.scrollTo(0,0));
  const resetCenter = await page.locator('#reset').evaluate(button => {
    const box = button.getBoundingClientRect();
    return {x:box.x+box.width/2, y:box.y+box.height/2, id:1};
  });
  const beforeGestures = await page.evaluate(() => window.reboots);
  for (const end of ['touchEnd','touchCancel']) {
    await touch(256,'touchStart');
    await expectInput(1);
    const toolbar = await page.locator('#controls').boundingBox();
    await page.locator('#notice').evaluate(notice => { notice.textContent = 'Test save notice'; });
    assert.deepEqual(await page.locator('#controls').boundingBox(), toolbar, 'feedback leaves the toolbar in place');
    await cdp.send('Input.dispatchTouchEvent', {type:'touchMove',touchPoints:[resetCenter]});
    await cdp.send('Input.dispatchTouchEvent', {type:end,touchPoints:[]});
    await expectInput();
  }
  for (let i=0; i<3; i++) {
    await touch(256,'touchStart');
    await touch(256,'touchEnd');
  }
  await expectInput();
  assert.equal(await page.locator('.is-pressed').count(), 0);
  assert.equal(await page.locator('#rom-status').textContent(), 'Running');
  assert.equal(await page.evaluate(() => window.reboots), beforeGestures, 'gameplay gestures never reach Reset');
  await page.locator('#notice').evaluate(notice => { notice.textContent = ''; });
  await page.locator('#settings').tap();
  await page.locator('#debug-toggle').check();
  await screenshot('mobile-settings');
  const closeBox = await page.locator('#help-close').boundingBox();
  assert.ok(closeBox.y >= 0 && closeBox.y + closeBox.height <= 812, 'dialog close stays visible when scrolled');
  await closeHelp(true);
  await page.evaluate(() => window.scrollTo(0, 0));
  await checkLayout({ kind:'portrait' });
  await screenshot('mobile-debug');
  await page.locator('#debug-close').tap();
  assert.equal(await page.locator('#debug-panel').isVisible(), false);
  await page.reload();
  await page.waitForFunction(() => !document.querySelector('#model').disabled);
  assert.equal(await page.locator('#debug-toggle').isChecked(), false);
  assert.equal(await page.locator('#debug-panel').isVisible(), false);
  await load(verticalRom);
  await page.locator('#display-effect').selectOption('retro-crt');
  await page.evaluate(() => window.scrollTo(0,0));
  async function checkVerticalPhone(fullscreen = false) {
    await checkLayout({ orientation:'vertical', kind:'portrait', fullscreen });
    const image = await page.locator('#screen').boundingBox();
    assert.deepEqual([image.width,image.height], [369,574], '375×812 fits the largest vertical picture');
    for (const id of ['sound','volume','more',fullscreen ? 'exit-fullscreen' : 'fullscreen']) {
      assert.ok(await page.locator(`.right-side .side-tools #${id}`).isVisible(), `${id} fits the 375×812 tool row`);
    }
  }
  await checkVerticalPhone();
  await screenshot('mobile-vertical', false);
  // Keep the previous fullscreen fits on short portraits and retain all
  // ten direct tools above the keypads on a tall phone.
  const noInsets = {top:0,right:0,bottom:0,left:0};
  for (const [width,height,minWidth,minHeight,options] of [
    [360,600,225,350,{visible:20}], [375,600,252,392], [480,600,252,392], [580,700,315,490],
    [390,844,387,602,{visible:21}],
    // Larger pictures still take priority over a second row of tools.
    [600,900,441,686], [834,1112,585,910],
    // Each 183px half can fit four compact targets in a single row.
    [390,660,261,406,{insets:{top:24,bottom:24,left:12,right:12},minStartGap:20}],
    [320,568,180,280,{insets:{top:24,bottom:24,left:12,right:12},minStartGap:12}],
    // Just below two 148px columns, at the reported inset and at the
    // limit for two 136px pads. Narrower pads need three full rows.
    [320,568,180,280,{insets:{top:24,bottom:24,left:12,right:13}}],
    [320,568,180,280,{insets:{top:24,bottom:24,left:16,right:16}}],
    [320,568,180,280,{insets:{top:24,bottom:24,left:24,right:24}}],
    [320,568,153,238,{insets:{top:24,bottom:24,left:24,right:25}}],
    [360,640,225,350,{insets:{top:24,bottom:24,left:0,right:0},minStartGap:14}],
  ]) {
    await checkPortraitFit('vertical',width,height,minWidth,minHeight,options);
  }
  async function checkPortraitFit(orientation,width,height,minWidth,minHeight,{visible,insets,minStartGap,saveRows} = {}) {
    await page.setViewportSize({width,height});
    if (insets) await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets});
    for (const fullscreen of [false,true]) {
      if (fullscreen) {
        if (!await page.evaluate(() => document.fullscreenEnabled)) break;
        await page.locator('#fullscreen').tap();
        await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
      }
      await checkLayout({orientation,kind:'portrait',fullscreen,insets,minStartGap});
      const image = await page.locator('#screen').boundingBox();
      const left = insets?.left ?? 0;
      const safeWidth = width - left - (insets?.right ?? 0);
      assert.ok(image.width >= minWidth && image.height >= minHeight,
        `${orientation} picture ${image.width}×${image.height} at ${width}×${height}, safe width=${safeWidth}, fullscreen=${fullscreen}`);
      const toggle = await page.locator(fullscreen ? '#exit-fullscreen' : '#fullscreen').boundingBox();
      assert.ok(toggle && toggle.x >= left + safeWidth / 2, `fullscreen stays on the right at safe width ${safeWidth}`);
      if (visible) assert.equal(await page.locator('.fullscreen-layout :is(button,select,input):visible').count(), visible);
      if (saveRows !== undefined) await checkHorizontalTools(saveRows);
      if (fullscreen) {
        await page.locator('#exit-fullscreen').tap();
        await waitForFullscreenExit();
      }
    }
    if (insets) await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets:noInsets});
  }
  await page.setViewportSize({ width:375,height:736 });
  await page.evaluate(() => window.scrollTo(0,0));
  await checkLayout({ orientation:'vertical', kind:'portrait' });
  await checkInViewport('#screen');
  for (const button of await page.locator('#touch-controls [data-button]').all()) {
    await checkInViewport(`[data-button="${await button.getAttribute('data-button')}"]`);
  }
  await screenshot('mobile-vertical-reduced-height', false);
  await touch(2,'touchStart');
  await expectInput(0,0,2);
  await touch(2,'touchEnd');
  await expectInput();
  await page.setViewportSize({ width:375,height:812 });
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await page.locator('#fullscreen').tap();
    await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
    await checkVerticalPhone(true);
    const image = await page.locator('#screen').boundingBox();
    await page.locator('#notice').evaluate(notice => { notice.textContent = 'Test fullscreen save notice'; });
    assert.equal(await page.locator('#notice').evaluate(notice => Boolean(notice.closest('[inert]'))), true);
    assert.deepEqual(await page.locator('#screen').boundingBox(), image, 'feedback preserves portrait fullscreen picture geometry');
    await screenshot('mobile-vertical-fullscreen', false);
    await page.locator('#exit-fullscreen').tap();
    await waitForFullscreenExit();
    await page.getByRole('status').filter({hasText:'Test fullscreen save notice'}).scrollIntoViewIfNeeded();
    await checkInViewport('#notice');
    await page.locator('#notice').evaluate(notice => { notice.textContent = ''; });
  }
  await page.setViewportSize({ width:680,height:340 });
  async function checkGameplayInViewport(insets) {
    assert.equal(await page.evaluate(() => document.activeElement.id), 'screen');
    assert.equal(await page.evaluate(() => {
      const container = document.fullscreenElement ?? document.documentElement;
      return container.scrollWidth > container.clientWidth;
    }), false, 'no horizontal overflow during gameplay');
    const picture = await checkInViewport('#screen', insets);
    const buttons = await page.locator('#touch-controls [data-button]').all();
    assert.equal(buttons.length, 11);
    for (const button of buttons) {
      const selector = `[data-button="${await button.getAttribute('data-button')}"]`;
      const box = await checkInViewport(selector, insets);
      assert.ok(box.width >= 44 && box.height >= 44, `${selector} has a practical touch target`);
    }
    return picture;
  }
  async function checkCompactLandscape() {
    const screen = page.locator('#display');
    const scrollToCartridge = () => page.evaluate(() => window.scrollTo(0,document.documentElement.scrollHeight));
    await scrollToCartridge();
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#load-rom').tap();
    await page.locator('#open-local-rom').tap();
    assert.ok(await page.evaluate(() => window.scrollY > 0), '680×340 picker opens after scrolling to the cartridge');
    await (await chooser).setFiles(verticalRom);
    await initial();
    await checkGameplayInViewport();

    const model = page.locator('#model');
    await scrollToCartridge();
    await model.scrollIntoViewIfNeeded();
    await checkInViewport('#model');
    await model.selectOption('color');
    await initial();
    await checkGameplayInViewport();

    const screenBox = await screen.boundingBox();
    const toolbar = await page.locator('#controls').boundingBox();
    assert.ok(screenBox && toolbar && toolbar.y >= screenBox.y + screenBox.height,
      '680×340 portrait cartridge leaves the toolbar clear');
    const mute = page.locator('#sound');
    const wasMuted = await mute.getAttribute('aria-pressed');
    // The screen previously covered the top of this button.
    await mute.tap({ position:{x:10,y:3}, timeout:3000 });
    assert.equal(await mute.getAttribute('aria-pressed'), wasMuted === 'true' ? 'false' : 'true');
  }
  await checkCompactLandscape();
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await page.locator('#fullscreen').tap();
    await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
    await checkLayout({ orientation:'vertical', kind:'landscape', fullscreen:true });
    await page.evaluate(() => document.exitFullscreen());
    await waitForFullscreenExit();
  }
  await page.setViewportSize({ width:640,height:360 });
  await load(verticalRom);
  await checkGameplayInViewport();
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await page.locator('#fullscreen').tap();
    await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
    const vertical = await checkGameplayInViewport();
    assert.deepEqual([vertical.width,vertical.height],[225,350]);
    await page.evaluate(() => document.exitFullscreen());
    await waitForFullscreenExit();
  }
  console.log('640×360 portrait cartridge and all 11 touch buttons fit together during landscape play');
  // Audio and speed fit in two compact rows, or four when both groups wrap.
  for (const [width,height,w,h] of [[640,252,162,252],[568,350,225,350]]) {
    await page.setViewportSize({width,height});
    await checkLayout({orientation:'vertical',kind:'landscape'});
    const image = await page.locator('#screen').boundingBox();
    assert.deepEqual([image.width,image.height],[w,h]);
    assert.equal(await page.locator('.fullscreen-layout :is(button,select,input):visible').count(),21);
  }
  await page.setViewportSize({ width:812,height:375 });
  await load(rom, 'tap');
  const landscapeInsets = {top:0,right:24,bottom:21,left:24};
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets:landscapeInsets });
  await load(verticalRom, 'tap');
  await checkGameplayInViewport(landscapeInsets);
  await screenshot('mobile-landscape-vertical-safe-area', false);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets:{top:0,right:0,bottom:0,left:0} });
  console.log('812×375 vertical gameplay clears simulated landscape safe-area insets after selection');
  await page.evaluate(() => window.scrollTo(0,0));
  await checkLayout({ orientation:'vertical', kind:'landscape' });
  await screenshot('mobile-landscape-vertical', false);
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await page.locator('#fullscreen').tap();
    await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
    await checkLayout({ orientation:'vertical', kind:'landscape', fullscreen:true });
    await screenshot('mobile-landscape-vertical-fullscreen', false);
    await page.locator('#exit-fullscreen').tap();
    await waitForFullscreenExit();
  }
  await rejectEmptyRom();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'load-rom');
  await checkInViewport('#error');
  await checkInViewport('#load-rom');
  await page.evaluate(() => window.scrollTo(0,0));
  const points = [];
  for (const [index, button] of [16,512,4].entries()) {
    const box = await page.locator(`[data-button="${button}"]`).boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 375, 'landscape controls fit without scrolling');
    points.push({ id:index+1,x:box.x+box.width/2,y:box.y+box.height/2 });
    await cdp.send('Input.dispatchTouchEvent', { type:'touchStart',touchPoints:points });
  }
  await expectInput(2,1,4);
  assert.equal(await page.locator('.is-pressed').count(),3);
  // In vertical play X2 is above X1 and Y3 is to the right of Y2.
  for (const [index,button] of [32,1024].entries()) {
    const box = await page.locator(`[data-button="${button}"]`).boundingBox();
    points[index] = {id:index+1,x:box.x+box.width/2,y:box.y+box.height/2};
  }
  await cdp.send('Input.dispatchTouchEvent', {type:'touchMove',touchPoints:points});
  await expectInput(4,2,4);
  await cdp.send('Input.dispatchTouchEvent', { type:'touchCancel',touchPoints:[] });
  await expectInput();
  assert.equal(await page.locator('.is-pressed').count(),0);
  await load(rom, 'tap');
  await checkInViewport('#speed-controls');
  await checkGameplayInViewport();
  const windowed = await page.locator('#screen').boundingBox();
  await checkLayout({ kind:'landscape' });
  await checkTouchGaps(cdp);
  // Touch the edges facing START, then combine A+B and release one finger.
  const contact = async (selector, id, edge = false) => {
    const box = await page.locator(selector).boundingBox();
    return {id, x:box.x + box.width / 2, y:box.y + (edge ? box.height - 2 : box.height / 2)};
  };
  const dispatch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', {type,touchPoints});
  const a = await contact('[data-button="4"]',1,true);
  const b = await contact('[data-button="8"]',2,true);
  await dispatch('touchStart',a,b);
  await expectInput(0,0,12);
  await dispatch('touchEnd',a);
  await expectInput(0,0,8);
  await dispatch('touchCancel');
  await expectInput();
  await dispatch('touchStart', {...b,y:b.y+8});
  await inputFrames();
  assert.equal(await page.locator('.is-pressed').count(),0, 'near miss below B leaves all buttons idle');
  await dispatch('touchEnd');
  await expectInput();
  await touch(2,'touchStart');
  await expectInput(0,0,2);
  await touch(2,'touchEnd');
  await expectInput();

  const speed = page.locator('#hold-speed');
  await dispatch('touchStart',await contact('[data-button="64"]',1,true),await contact('#hold-speed',2));
  await expectInput(0,4);
  assert.equal(await speed.getAttribute('aria-pressed'),'true');
  for (const [width,height,w,h,volume,saveRows] of [
    [844,302,462,297,true], [568,240,280,180,false],
    // Share the audio row, compact the speed row, then wrap both groups.
    [732,240,364,234,true,1], [756,270,420,270,true,1],
    [640,300,448,288,true,0], [640,315,448,288,true,1], [640,360,448,288,true,2],
    [360,640,350,225,true], [390,844,378,243,true], [844,390,602,387,true], [812,375,574,369,true],
  ]) {
    await page.setViewportSize({width,height});
    await checkLayout({kind:width > height ? 'landscape' : 'portrait'});
    const image = await page.locator('#screen').boundingBox();
    assert.deepEqual([image.width,image.height],[w,h],`windowed ${width}×${height}`);
    if (saveRows !== undefined) await checkHorizontalTools(saveRows);
    else assert.equal(await page.locator('.right-side #volume').isVisible(),volume);
    assert.equal(await speed.getAttribute('aria-pressed'),'false');
    await expectInput();
  }
  await dispatch('touchCancel');
  await screenshot('mobile-landscape', false);
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await page.locator('#fullscreen').tap();
    await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
    await checkLayout({ kind:'landscape', fullscreen:true });
    assert.deepEqual(await page.locator('#screen').boundingBox(),windowed);
    await screenshot('mobile-landscape-fullscreen', false);
    await touch(2048,'touchStart');
    await expectInput(8);
    await touch(2048,'touchEnd');
    await expectInput();
    await page.locator('#exit-fullscreen').tap();
    await waitForFullscreenExit();
  }
  async function checkVerticalAudio(width) {
    const image = await page.locator('#screen').boundingBox();
    assert.deepEqual([image.width,image.height],[198,308]);
    assert.ok(await page.locator('.right-side #sound').isVisible());
    if (width === 540) {
      for (const id of ['volume','speed-multiplier']) {
        assert.ok(await page.locator(`.right-side #${id}`).isVisible(), id);
      }
    }
  }
  for (const width of [480, 540]) {
    await page.setViewportSize({ width,height:320 });
    for (const [orientation, file] of [['horizontal', rom], ['vertical', verticalRom]]) {
      await load(file, 'tap');
      await checkGameplayInViewport();
      await screenshot(`mobile-${width}x320-${orientation}`, false);
    }
    await checkLayout({orientation:'vertical',kind:'landscape'});
    await checkVerticalAudio(width);
    if (width === 480) {
      // The vertical cartridge stays loaded as browser chrome disappears.
      await page.setViewportSize({width,height:280});
      await checkLayout({orientation:'vertical',kind:'landscape',minStartGap:12});
      const short = await page.locator('#screen').boundingBox();
      assert.deepEqual([short.width,short.height],[180,280]);
      if (await page.evaluate(() => document.fullscreenEnabled)) {
        await page.locator('#fullscreen').tap();
        await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
        // Check each picture-width step as the side gutters narrow.
        for (const [width,height,minStartGap] of [
          [540,320,20], [480,294,12], [480,308,18], [480,320,20],
          [480,322,20], [480,336,20], [480,350,18], [480,360,20],
        ]) {
          await cdp.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:true,deviceScaleFactor:1});
          await checkLayout({orientation:'vertical',kind:'landscape',fullscreen:true,minStartGap});
          if (height === 320) await checkVerticalAudio(width);
        }
        const full = await page.locator('#screen').boundingBox();
        assert.deepEqual([full.width,full.height],[225,350]);
        await page.locator('#exit-fullscreen').tap();
        await waitForFullscreenExit();
      }
    }
  }
  console.log('480×320 and 540×320 windowed gameplay fit the picture and all eleven touch controls in both orientations after selection');

  const compactInsets = {top:0,right:44,bottom:21,left:44};
  async function checkCompactPicture(orientation, insets, minSize = 140) {
    const {width, height} = await checkGameplayInViewport(insets);
    const longEdge = orientation === 'horizontal' ? width : height;
    assert.ok(longEdge >= minSize,
      `${orientation} picture is ${width}×${height}, expected at least ${minSize}px along its long edge`);
    return longEdge;
  }
  await page.setViewportSize({width:400,height:300});
  await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets:compactInsets});
  await load(verticalRom, 'tap');
  await checkLayout({orientation:'vertical',kind:'landscape',insets:compactInsets});
  await checkCompactPicture('vertical', compactInsets);
  await screenshot('mobile-400x300-vertical-safe-area', false);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets:noInsets});

  if (await page.evaluate(() => document.fullscreenEnabled)) {
    for (const [width, height, insets] of [
      [812, 375, landscapeInsets],
      [400, 250, compactInsets],
      [390, 225, {...compactInsets,top:8}],
    ]) {
      await page.setViewportSize({ width, height });
      await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets});
      for (const [orientation, file] of [['horizontal', rom], ['vertical', verticalRom]]) {
        await load(file);
        if (!await page.locator('#fullscreen').isVisible()) await page.locator('#more').tap();
        await page.locator('#fullscreen').tap();
        await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
        await checkLayout({ orientation, kind:'landscape', fullscreen:true, insets });
        if (!await page.locator('#exit-fullscreen').isVisible()) await page.locator('#more').tap();
        await page.locator('#exit-fullscreen').tap();
        await waitForFullscreenExit();
      }
    }
    console.log('Touch fullscreen keeps management and gameplay reachable inside simulated safe areas, without scrolling');
  }
  await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets:noInsets});
  await load();
  await page.setViewportSize({ width:844,height:520 });
  await page.evaluate(() => window.scrollTo(0,0));
  await page.locator('#screen').focus();
  await checkGameplayInViewport();
  await checkLayout({ kind:'landscape' });

  await page.setViewportSize({ width:1024,height:768 });
  for (const [file, orientation, minWidth, minHeight] of [
    [verticalRom, 'vertical', 288, 448],
    [rom, 'horizontal', 672, 432],
  ]) {
    async function checkTabletPicture(mode) {
      await checkLayout({ orientation, kind:'landscape', fullscreen:mode === 'fullscreen' });
      const {width, height} = await checkInViewport('#screen');
      assert.ok(width >= minWidth && height >= minHeight,
        `1024×768 ${mode} ${orientation} picture is ${width}×${height}, expected at least ${minWidth}×${minHeight}`);
    }
    await load(file);
    await page.evaluate(() => window.scrollTo(0,0));
    await checkTabletPicture('windowed');
    if (await page.evaluate(() => document.fullscreenEnabled)) {
      await page.locator('#fullscreen').tap();
      await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
      await checkTabletPicture('fullscreen');
      await page.locator('#exit-fullscreen').tap();
      await waitForFullscreenExit();
    }
  }
  console.log('1024×768 landscape touch picture size and controller layout passed in both orientations');

  // Compact the pads and gaps before moving save controls into More.
  for (const [height,saveRows] of [[560,1],[580,1],[600,2]]) {
    await checkPortraitFit('horizontal',390,height,378,243,{
      insets:{top:47,bottom:34,left:0,right:0}, minStartGap:20, saveRows,
    });
  }
  await page.setViewportSize({ width:320,height:568 });
  const windowedInsets = {top:8,right:48,bottom:21,left:48};
  await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets:windowedInsets});
  await load(rom, 'tap');
  await checkLayout({ kind:'portrait', insets:windowedInsets });
  await checkGameplayInViewport(windowedInsets);
  await screenshot('mobile-320x568-horizontal-48px-safe-area', false);
  for (const side of [47,46,47,48,49,50,51,50,49,48]) {
    const insets = {...windowedInsets, right:side, left:side};
    await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets});
    await page.evaluate(() => window.scrollTo(0,0));
    await checkLayout({ kind:'portrait', insets });
  }
  console.log('320×568 windowed horizontal gameplay respects adjacent safe widths after cartridge selection and resize');

  async function checkSafeArea(orientation, inset) {
    const insets = {top:24,bottom:24,left:inset,right:inset};
    await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets});
    await page.evaluate(() => window.scrollTo(0,0));
    await checkLayout({ orientation, kind:'portrait', insets });
    assert.deepEqual(await page.locator('#game').evaluate(main => {
      const style = getComputedStyle(main);
      return [style.paddingTop,style.paddingRight,style.paddingBottom,style.paddingLeft];
    }), ['24px',`${inset}px`,'24px',`${inset}px`]);
    await screenshot(`mobile-constrained-${orientation}`, false);
    for (const target of await page.locator('#touch-controls [data-button]').all()) {
      await target.scrollIntoViewIfNeeded();
      await checkInViewport(`[data-button="${await target.getAttribute('data-button')}"]`);
    }
    if (await page.evaluate(() => document.fullscreenEnabled)) {
      await page.evaluate(() => window.scrollTo(0,20));
      const windowedScroll = await page.evaluate(() => window.scrollY);
      assert.ok(windowedScroll > 0, 'constrained content can scroll in windowed play');
      await page.locator('#fullscreen').tap();
      await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
      await checkLayout({ orientation, kind:'portrait', fullscreen:true });
      await checkGameplayInViewport(insets);
      for (const selector of ['#exit-fullscreen','.x-pad','.y-pad']) {
        await checkInViewport(selector, insets);
      }
      await screenshot(`mobile-constrained-${orientation}-fullscreen`, false);
      await page.locator('#exit-fullscreen').tap();
      await waitForFullscreenExit();
      assert.equal(await page.evaluate(() => window.scrollY), windowedScroll);
    }
  }
  await checkSafeArea('horizontal',45);
  await load(verticalRom);
  await checkSafeArea('vertical',30);
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    for (const withHelp of [false, true]) {
      await page.evaluate(() => window.scrollTo(0,20));
      assert.equal(await page.evaluate(() => window.scrollY), 20);
      await page.locator('#fullscreen').tap();
      await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
      await page.locator('#exit-fullscreen').focus();
      await visibility(true);
      if (withHelp) await pageTransition('pagehide');
      await page.evaluate(() => document.exitFullscreen());
      await page.waitForFunction(() => !document.fullscreenElement && !document.querySelector('#controls').inert);
      await expectNoFrames();
      if (withHelp) {
        await page.locator('#settings').evaluate(button => button.click());
        assert.equal(await page.evaluate(() => document.activeElement.id), 'help-close');
      }
      const beforeShow = await frames();
      await visibility(false);
      if (withHelp) await pageTransition('pageshow');
      assert.equal(await page.evaluate(() => window.scrollY), 20, 'visible page restores pre-fullscreen scroll');
      if (withHelp) {
        assert.equal(await page.evaluate(() => document.activeElement.id), 'help-close');
        await expectNoFrames();
        await page.locator('#help-close').tap();
      } else {
        await waitForFullscreenExit();
      }
      await expectNewFrames(beforeShow);
    }
    console.log('Native fullscreen exit during simulated visibility and page transitions restores scroll and focus and preserves Help focus');
  }
  await page.locator('#load-rom').scrollIntoViewIfNeeded();
  await checkInViewport('#load-rom');
  assert.deepEqual(errors, []);
  console.log('375×812 and 320×568 portrait (including safe-area insets), 812×375 and 844×520 landscape, both cartridge orientations, fullscreen, touch inputs and mobile Help/Debug passed');
  // Start with a fresh DevTools session so the fullscreen metrics overrides
  // from the layout sweep cannot reappear on a navigation.
  await page.close();
  page = await mobile.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await load(rom);
  await joystickChecks(page, await mobile.newCDPSession(page), expectInput, visibility);
  assert.deepEqual(errors, []);
  await mobile.close();
  await wakeLockChecks(browser, base, rom, observeFrameProgress);
  await romLibraryChecks(browser,base,errors);
  await saveStateChecks(browser,base,errors);
  page = await browser.newPage({ viewport:{ width:1280, height:800 }, serviceWorkers:'block' });
  page.on('pageerror', error => errors.push(error.message));
  await speedKeyboardChecks();
  assert.deepEqual(errors, []);

} finally {
  await browser.close();
}
