# Directional touch controls for #174

The player uses the shared mobile layout from [#173](https://github.com/takahirox/wonderswan-rust/pull/173)
at `fcdc15e`. Its web changes and tests are isolated in the prerequisite
commit. The directional controls use the existing X and Y grids, so choosing
a style leaves the space allocated to the picture and other controls intact.

[Two active sticks in a horizontal game](images/issue-174-active.png) ·
[Idle sticks in a vertical game](images/issue-174-vertical.png)

## Input rules

A fixed stick measures displacement from the region center. A floating
stick measures from the contact's initial position, even near an edge.
The knob travels at most a quarter of the region's shorter side. The
region clips the base and keeps the knob inside its bounds. Captured
movement continues outside the region until release or cancellation.

A stick engages at **12 CSS pixels** and returns to neutral below **8 CSS
pixels**. This allows a small resting movement without repeated presses.
Eight equal sectors split the circle into 45° increments. A held direction
stays active up to 27.5° from its center, giving 5° of tolerance past each
boundary. A fast reversal can switch directly to the opposite direction.
Each sector sets one bit or two adjacent bits. The cartridge orientation
determines which physical button is at the top. Movement distance never
changes the emulation speed.

## Local measurements

Playwright drove headless Chromium 156.0.8078.4 on macOS arm64 with
simulated touch, viewport sizes and safe insets. The production preview
used the repository's CC0 keypad cartridges. An additional layout sweep
switched through all nine X/Y combinations in both cartridge orientations
and both windowed and native fullscreen play. The rendered picture bounds
in CSS pixels stayed constant across choices. Windowed and fullscreen sizes
matched at the same usable viewport.

| Viewport | Horizontal game | Vertical game |
| --- | ---: | ---: |
| 390×844 | 378×243 | 387×602 |
| 375×812 | 364×234 | 369×574 |
| 360×640 | 350×225 | 252×392 |
| 844×390 | 602×387 | 243×378 |
| 812×375 | 574×369 | 234×364 |
| 640×360 | 448×288 | 225×350 |
| 568×240 | 280×180 | 153×238 |
| 812×375, left 44 and bottom 21 | 546×351 | 225×350 |
| 400×250, sides 44 and bottom 21 | 168×108 | 117×182 |
| 320×568, sides 30 and top/bottom 24 | 252×162 | 153×238 |

The shortest joystick edge measured 80 px. No joystick intersected another
target or the picture. START clearance from the nearest joystick was at
least 20 px in the listed sizes except the inset 320×568 vertical game,
where it was 12 px. In tight vertical layouts the top edge of X is inset
to keep the rectangular touch region clear of START.

## Checks

- `npm run build:wasm` and `npm run build` passed, including TypeScript.
- `node --experimental-strip-types --test scripts/joystick.test.mjs`
  passed all three tests for the eight directions, radial and angular
  boundaries, wraparound, reversals, neutral and opposite-bit exclusion.
- `npm run test:browser` passed. CPU-rendered keypad tiles verified
  mixed D-pad and joystick input, two crossed floating drags with A and
  speed held, independent release, cancellation and lost capture, vertical
  mapping, and clearing on blur, visibility, pause, rewind, menu, style,
  viewport and fullscreen changes. The suite also covered disabled controls,
  invalid settings, denied reads and writes, and restored preferences.
- `npm run test:compat` passed, including audio, timing, storage, RTC,
  EEPROM, and all eleven hardware buttons on the three console models.
  The keypad suite also passed after sharing pointer capture setup.
- `npm run test:pwa` passed with real service workers, including an
  offline reopen of the updated shell with fixed X and floating Y,
  followed by phone rotation.

During development, the reload and rotation checks failed after an earlier
viewport override. They now start in a fresh page and measure the controls
again after navigation. A save-state frame comparison also failed once.
The isolated save-state suite and the subsequent full browser run both
passed without changes to the save-state assertions.

Touch input was simulated. Physical touchscreen feel and an OS-installed
standalone launch were not tested. Published Pages and offline update
verification remain pending until the merge-triggered deployment.
