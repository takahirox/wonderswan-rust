import assert from 'node:assert/strict';

async function checkRegions(page, expectedPicture) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const boxes = await page.evaluate(() => {
    const {paddingTop, paddingRight, paddingBottom, paddingLeft} = getComputedStyle(document.querySelector('#game'));
    return [...document.querySelectorAll('.fullscreen-layout :is(.joystick, button, select, input, #screen)')]
      .filter(el => el.checkVisibility({visibilityProperty:true}))
      .map(el => {
        const r = el.getBoundingClientRect();
        return {...r.toJSON(), id:el.id || el.dataset.label || el.dataset.button,
          safe:r.left >= parseFloat(paddingLeft) && r.right <= innerWidth - parseFloat(paddingRight)
            && r.top >= parseFloat(paddingTop) && r.bottom <= innerHeight - parseFloat(paddingBottom),
          hit:el.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2))};
      });
  });
  const screen = boxes.find(b => b.id === 'screen');
  if (expectedPicture) assert.deepEqual([screen.width,screen.height],expectedPicture);
  for (const key of ['X','Y']) {
    const pad = boxes.find(b => b.id === key);
    assert.ok(pad.safe && pad.hit && pad.width >= 44 && pad.height >= 44);
    for (const other of boxes.filter(b => b !== pad)) {
      const gap = Math.max(other.left-pad.right, pad.left-other.right, other.top-pad.bottom, pad.top-other.bottom);
      assert.ok(gap >= (other.id === '2' ? 12 : 0), `${key} to ${other.id} gap ${gap}px`);
    }
  }
}

// Uses the horizontal keypad probe and the same CPU bit-tile assertions as the D-pad.
export async function joystickChecks(page, cdp, expectInput, visibility) {
  const find = selector => page.locator(selector);
  const tap = selector => find(selector).tap();
  const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const point = async (selector, id, dx = 0, dy = 0) => {
    const box = await find(selector).boundingBox();
    return { id, x:box.x + box.width / 2 + dx, y:box.y + box.height / 2 + dy };
  };
  const x = '.x-pad .joystick', y = '.y-pad .joystick';
  const speed = () => find('#hold-speed').getAttribute('aria-pressed');
  const choices = () => find('#directional-input select').evaluateAll(items => items.map(item => item.value));
  const idle = async () => {
    assert.equal(await find('.joystick.is-held, .is-pressed').count(), 0);
    assert.equal(await speed(), 'false');
  };
  assert.deepEqual(await choices(), ['dpad','dpad']);
  await tap('#settings');
  await page.getByRole('combobox',{name:'X Keypad'}).selectOption('fixed');
  await tap('#help-close');
  await page.evaluate(() => window.scrollTo(0,0));
  const box = await find(x).boundingBox();
  const beside = await point(x, 1, box.width/2+14);
  const right = await point(x, 1, 24);
  await touch('touchStart', beside);
  await touch('touchMove', {...beside,y:beside.y-25});
  await idle(); // No fixed direction until the finger actually enters.
  await touch('touchMove', right);
  await expectInput(0,2);
  await touch('touchMove', await point('.y-pad',1));
  await expectInput(0,1); // Still steering X beyond the artwork.
  await touch('touchMove', await point(x,1));
  await expectInput();
  await touch('touchEnd');
  await idle();

  const up = await point('[data-button="256"]', 2);
  await touch('touchStart', right, up);
  await expectInput(1,2);
  await touch('touchEnd', up);
  await expectInput(0,2);
  await touch('touchMove', await point(x, 1));
  await expectInput();
  await touch('touchMove', await point(x, 1, -25, -25));
  await expectInput(0,9);
  await touch('touchEnd');
  await expectInput();

  await tap('#more');
  assert.deepEqual(await choices(), ['fixed','dpad']);
  await find('#play-menu #x-input').selectOption('floating');
  await find('#play-menu #y-input').selectOption('floating');
  await tap('#menu-close');
  await checkRegions(page);
  await touch('touchStart', beside);
  assert.ok(await find(x + '.is-held').isVisible());
  assert.ok(await find(x).evaluate(el => {
    const ring = getComputedStyle(el,'::before');
    const radius = parseFloat(ring.width)/2;
    const cx = parseFloat(ring.left), cy = parseFloat(ring.top);
    return cx >= radius && cy >= radius && cx + radius <= el.clientWidth && cy + radius <= el.clientHeight;
  }), 'floating indicator stays inside the pad');
  const intruder = await point(x,2);
  await touch('touchStart', beside, intruder);
  await touch('touchMove', beside, {...intruder,y:intruder.y-30});
  assert.equal(await find('.is-pressed').count(),0);
  await touch('touchEnd', intruder);
  for (const [dx,dy,bits] of [[0,-1,1],[1,-1,3],[1,0,2],[1,1,6],[0,1,4],[-1,1,12],[-1,0,8],[-1,-1,9],[0,0,0]]) {
    await touch('touchMove', {...beside,x:beside.x+dx*20,y:beside.y+dy*20});
    await expectInput(0,bits);
  }
  await touch('touchEnd');
  await idle();
  const first = await point(x, 1, -35, 28);
  const second = await point(y, 2, 35, -28);
  const a = await point('[data-button="4"]', 3);
  const pair = await point('#face-pair', 3);
  const fast = await point('#hold-speed', 4);
  await touch('touchStart', first, second, a, fast);
  await expectInput(0,0,4); // Off-center touches establish two local origins.
  const movedX = {...first,x:first.x+28,y:first.y-28};
  const movedY = {...second,x:second.x-28,y:second.y+28};
  await touch('touchMove', movedX, movedY, a, fast);
  await expectInput(12,3,4);
  await touch('touchMove', movedX, movedY, pair, fast);
  await expectInput(12,3,12);
  assert.equal(await speed(),'true');
  // Cross the stacked regions and release X without dropping Y, A or speed.
  await touch('touchMove', {...first,y:second.y}, {...second,y:first.y}, a, fast);
  await expectInput(4,1,4);
  await touch('touchEnd', first);
  await expectInput(4,0,4);
  assert.equal(await speed(),'true');
  await touch('touchMove', await point('.start', 2), a, fast);
  await expectInput(6,0,4);
  await touch('touchCancel');
  await expectInput();
  await idle();

  // Chromium cancels a whole touch sequence. Exercise one-contact cancellation
  // separately, and force actual capture loss while the finger is still down.
  for (const cancel of [true,false]) {
    await find(x).evaluate(el => el.addEventListener('pointerdown', e => el.owner = e.pointerId, {once:true}));
    await touch('touchStart', first, second);
    await touch('touchMove', movedX, movedY);
    await expectInput(12,3);
    await find(x).evaluate((el, cancel) => {
      if (!el.hasPointerCapture(el.owner)) throw Error('X did not capture the contact');
      if (cancel) el.dispatchEvent(new PointerEvent('pointercancel',{pointerId:el.owner}));
      else el.releasePointerCapture(el.owner);
    }, cancel);
    await touch('touchMove', {...movedX,x:movedX.x+1}, movedY);
    await expectInput(12);
    await touch('touchEnd');
    await expectInput();
  }

  const drag = async () => {
    await touch('touchStart', first, pair);
    await touch('touchMove', movedX, pair);
    await expectInput(0,3,12);
  };
  const click = selector => find(selector).evaluate(el => el.click());
  for (const interrupt of [
    () => page.evaluate(() => window.dispatchEvent(new Event('blur'))),
    async () => { await visibility(true); await visibility(false); },
    async () => {
      await click('#pause');
      assert.equal(await find(x).getAttribute('aria-disabled'), 'true');
      await checkRegions(page);
      await click('#pause');
    },
    async () => { await page.keyboard.down('r'); await page.keyboard.up('r'); },
    async () => { await click('#more'); await click('#menu-close'); },
    () => click('#slide-input'),
  ]) {
    await drag();
    await interrupt();
    await idle();
    await touch('touchEnd');
    await expectInput();
  }
  await drag();
  await find('#y-input').evaluate(el => { el.value = 'fixed'; el.dispatchEvent(new Event('change')); });
  await idle();
  await touch('touchEnd');
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#rom-status').textContent === 'Running');
  assert.deepEqual(await choices(), ['floating','fixed']);
  assert.equal(await find('#slide-input').isChecked(), false);
  assert.equal(await find('#adjacent-buttons').isChecked(), true);
  await page.evaluate(() => window.scrollTo(0,0));
  await checkRegions(page);
  await touch('touchStart', await point(x,1), await point('#face-pair',2));
  await touch('touchMove', await point(x,1,30), await point('.start',2));
  await expectInput(0,2,12);
  await page.setViewportSize({width:844,height:390});
  await find('.fullscreen-layout:not(.portrait)').waitFor();
  await idle();
  await touch('touchEnd');
  for (const [width,height,w,h] of [[360,640,350,225],[568,240,280,180],[640,360,448,288]]) {
    await page.setViewportSize({width,height});
    await checkRegions(page,[w,h]);
  }

  // Chromium can adjust touch targets before pointer capture, even when
  // elementFromPoint hits the joystick. Keep both neighboring actions enabled.
  await page.setViewportSize({width:812,height:375});
  await tap('#save-state');
  await page.waitForFunction(() => !document.querySelector('#load-state').disabled);
  await page.evaluate(() => {
    window.neighborClicks = [];
    document.addEventListener('click', event => {
      const target = event.target.closest('#save-state, #load-state, #screen');
      if (target) window.neighborClicks.push(target.id);
    }, true);
  });
  for (const [xMode,yMode] of [['fixed','floating'],['floating','fixed']]) {
    await tap('#more');
    await find('#x-input').selectOption(xMode);
    await find('#y-input').selectOption(yMode);
    await tap('#menu-close');
    await page.setViewportSize({width:812,height:375});
    await checkRegions(page,[574,369]);
    // A wide contact on the screen immediately beside Y must stay outside.
    const screen = await find('#screen').boundingBox();
    const top = await find(y).boundingBox();
    await touch('touchStart', {id:1,x:screen.x+2,y:top.y+40,radiusX:28,radiusY:28});
    await touch('touchMove', await point(y,1));
    await idle();
    await touch('touchCancel');
    for (const offset of [22,90]) {
      const start = {id:1,x:top.x+offset,y:top.y+4};
      await touch('touchStart', start);
      const held = await find(y + '.is-held').isVisible();
      await touch('touchEnd');
      assert.deepEqual(await page.evaluate(() => window.neighborClicks), []);
      assert.ok(held, `${yMode} Y must own the tap at (${offset}, 4)`);
      await idle();

      await touch('touchStart', start);
      await touch('touchMove', await point(y,1,0,50));
      await expectInput(4);
      await touch('touchEnd');
      await expectInput();
    }

    await page.setViewportSize({width:844,height:390});
    await checkRegions(page,[602,387]);
    const box = await find(x).boundingBox();
    await touch('touchStart', await point(x,1,box.width/2-5));
    assert.ok(await find(x + '.is-held').isVisible(), `${xMode} X must own the right edge`);
    await touch('touchMove', await point(x,1,-30));
    await expectInput(0,8);
    await touch('touchEnd');
    await expectInput();
    assert.deepEqual(await page.evaluate(() => window.neighborClicks), []);
  }
  await tap('#more');
  assert.deepEqual(await choices(), ['floating','fixed']);
  await tap('#menu-close');
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await tap('#fullscreen');
    await page.waitForFunction(() => document.fullscreenElement?.id === 'game');
    await tap('#more');
    await find('#play-menu #y-input').selectOption('floating');
    await find('#play-menu #slide-input').check();
    await find('#play-menu #adjacent-buttons').uncheck();
    await tap('#menu-close');
    assert.ok(await find('#face-pair').isHidden());
    assert.equal(await page.evaluate(() => document.fullscreenElement?.id), 'game');
    await checkRegions(page,[602,387]);
    const face = await find('.action-buttons').boundingBox();
    await touch('touchStart', await point(x,1), await point('.action-buttons',2,-face.width/2-8));
    await touch('touchMove', await point(x,1,30), await point('[data-button="8"]',2));
    await expectInput(0,2,8);
    await page.evaluate(() => document.exitFullscreen());
    await page.waitForFunction(() => !document.querySelector('#controls').inert);
    await idle();
    await touch('touchEnd');
  }
  await tap('#settings');
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    assert.ok(await find('#help #slide-input').isChecked());
    assert.equal(await find('#help #adjacent-buttons').isChecked(), false);
  }
  await find('#slide-input').check();
  await find('#adjacent-buttons').check();
  await find('#orientation').selectOption('vertical');
  await find('#y-input').selectOption('floating');
  await tap('#help-close');
  await page.evaluate(() => window.scrollTo(0,0));
  await touch('touchStart', await point(x,1), await point(y,2));
  await touch('touchMove', await point(x,1,0,-30), await point(y,2,-30,-30));
  await expectInput(3,2); // Top is X2, upper left is Y1 + Y2.
  await touch('touchEnd');
  await expectInput();
  await touch('touchStart', await point('[data-button="4"]',1));
  await expectInput(0,0,4);
  await touch('touchMove', await point('#face-pair',1));
  await expectInput(0,0,12);
  await touch('touchMove', await point('[data-button="8"]',1));
  await expectInput(0,0,8);
  await touch('touchEnd');
  await expectInput();

  await page.setViewportSize({width:390,height:844});
  await checkRegions(page,[387,602]);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets:{left:12,right:12,top:24,bottom:24}});
  await checkRegions(page);
  await page.evaluate(() => {
    localStorage.setItem('wonderswan:x-input:v1','invalid');
    localStorage.setItem('wonderswan:slide-input:v1','invalid');
    localStorage.setItem('wonderswan:adjacent-buttons:v1','false');
  });
  await page.addInitScript(() => {
    for (const method of ['getItem','setItem']) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function(key,...args) {
        if (key === 'wonderswan:y-input:v1' || key === 'wonderswan:adjacent-buttons:v1') {
          throw new DOMException('Denied','SecurityError');
        }
        return original.call(this,key,...args);
      };
    }
  });
  await page.reload();
  await page.waitForFunction(() => !document.querySelector('#model').disabled);
  assert.deepEqual(await choices(), ['fixed','fixed']);
  await tap('#more');
  assert.equal(await find('#play-menu #slide-input:checked, #play-menu #adjacent-buttons:checked').count(), 2);
  await find('#adjacent-buttons').uncheck();
  await find('#y-input').selectOption('floating');
  await tap('#menu-close');
  assert.ok(await find('#face-pair').isHidden());
  assert.ok(await find('.y-pad[data-input="floating"] .joystick').isVisible());
  console.log('Fixed, floating and mixed keypads, crossed drags, cancellation, lifecycle and storage passed');
}
