import assert from 'node:assert/strict';

// Horizontal keypad probe. Read the actual CPU bit tiles after each change.
export async function faceButtonChecks(page, cdp, expectInput, inputFrames) {
  const find = selector => page.locator(selector);
  const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints});
  const point = async (selector, id = 1) => {
    const box = await find(selector).boundingBox();
    return {id, x:box.x + box.width/2, y:box.y + box.height/2};
  };
  const a = await point('[data-button="4"]');
  const b = await point('[data-button="8"]');
  const pair = await point('#face-pair');
  const neutral = {id:1,x:b.x-17,y:a.y-17};
  const expectFace = async mask => {
    await inputFrames();
    const pressed = await find('[data-button].is-pressed').evaluateAll(buttons =>
      buttons.reduce((bits, button) => bits | Number(button.dataset.button), 0));
    assert.equal(pressed, mask);
    await expectInput(0,0,mask);
  };
  const move = async (to, mask) => {
    await touch('touchMove', to);
    await expectFace(mask);
  };
  const release = async () => {
    await touch('touchEnd');
    await expectFace(0);
  };
  const reboots = await page.evaluate(() => window.reboots);
  const setModes = async (slide, adjacent) => {
    await find('#more').tap();
    await find('#play-menu #slide-input').setChecked(slide);
    await find('#play-menu #adjacent-buttons').setChecked(adjacent);
    await find('#menu-close').tap();
    assert.equal(await find('#face-pair').isVisible(), adjacent);
    assert.equal(await page.evaluate(() => window.reboots), reboots);
  };

  await touch('touchStart', neutral);
  await expectFace(0);
  await move(a,4);
  await inputFrames();
  await expectFace(4); // stationary hold
  // Straddle the outer edge by two pixels, without a debounce interval.
  for (let i=0; i<3; i++) {
    await move({...a,x:a.x+24},0);
    await move({...a,x:a.x+20},4);
  }
  await move(pair,12);
  await move(b,8);
  await move(pair,12);
  await move(neutral,0);
  await release();

  // Drag over unrelated controls and back, ending outside the group.
  const volume = await find('#volume').inputValue();
  await page.evaluate(() => {
    window.faceClicks = [];
    window.recordClick = event => window.faceClicks.push(event.target.id);
    document.addEventListener('click', window.recordClick, true);
  });
  await touch('touchStart', a);
  for (const selector of ['.start','#hold-speed','#hold-rewind','#more','#volume','#save-state','#load-state','.x-pad']) {
    await move(await point(selector),0);
    assert.equal(await find('#speed-controls [aria-pressed="true"]').count(), 0);
  }
  await move(b,8);
  await move(await point('#more'),0);
  await release();
  assert.deepEqual(await page.evaluate(() => {
    document.removeEventListener('click', window.recordClick, true);
    return window.faceClicks;
  }), []);
  assert.equal(await find('#volume').inputValue(), volume);
  await touch('touchStart', await point('.start'));
  await move(pair,2);
  await release();

  // Losing one captured contact must leave the other finger's B held.
  const group = find('.action-buttons');
  await group.evaluate(el => el.addEventListener('pointerdown', e => el.owner = e.pointerId, {once:true}));
  const second = {...b,id:2};
  await touch('touchStart', pair, second);
  await expectFace(12);
  await touch('touchMove', a, second);
  await group.evaluate(el => {
    if (!el.hasPointerCapture(el.owner)) throw Error('Face group did not capture the contact');
    el.releasePointerCapture(el.owner);
  });
  await touch('touchMove', pair, second);
  await expectFace(8);
  await touch('touchCancel');
  await expectFace(0);

  await setModes(false,true);
  for (const [start,mask] of [[a,4],[pair,12],[neutral,0]]) {
    await touch('touchStart', start);
    await expectFace(mask);
    await move(b,mask);
    await move(await point('.start'),mask);
    await release();
  }
  for (const slide of [false,true]) {
    await setModes(slide,false);
    await touch('touchStart', pair);
    await expectFace(0);
    await move(a,slide ? 4 : 0);
    await release();
    await touch('touchStart', b);
    await move(pair,slide ? 0 : 8);
    await release();
  }
  await setModes(true,true);
  console.log('Face slides, frame-visible re-entry, combination masks, capture, ownership and all four settings passed');
}
