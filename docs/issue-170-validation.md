# Touch landscape fullscreen validation for #170

## Measured game picture

I compared production previews of `c04131a` and the Issue #170 changes using
the same Wasm build, SwanCrystal, Clean and the repository’s CC0
`keypad-horizontal.ws` and `keypad-vertical.ws` cartridges. Each run started
upright in a fresh Chromium touch context. After measuring normal play, I
entered native fullscreen and changed the emulated viewport, orientation and
safe-area insets through DevTools. The measurements are the rendered bounds of
`#screen` in CSS pixels, with area in square CSS pixels in parentheses.
The upright measurements were identical in both builds.

| Landscape viewport | Cartridge | Normal portrait | Previous fullscreen | New fullscreen |
| --- | --- | ---: | ---: | ---: |
| 932×430 | Horizontal | 406×261 (105,966) | 448×288 (129,024) | 658×423 (278,334) |
| 932×430 | Vertical | 252×392 (98,784) | 216×336 (72,576) | 270×420 (113,400) |
| 844×390 | Horizontal | 364×234 (85,176) | 448×288 (129,024) | 602×387 (232,974) |
| 844×390 | Vertical | 225×350 (78,750) | 189×294 (55,566) | 243×378 (91,854) |
| 812×375 | Horizontal | 350×225 (78,750) | 448×288 (129,024) | 574×369 (211,806) |
| 812×375 | Vertical | 216×336 (72,576) | 180×280 (50,400) | 234×364 (85,176) |
| 812×375 with notch | Horizontal | 350×225 (78,750) | 420×270 (113,400) | 546×351 (191,646) |
| 812×375 with notch | Vertical | 216×336 (72,576) | 171×266 (45,486) | 225×350 (78,750) |
| 640×360 | Horizontal | 336×216 (72,576) | 364×234 (85,176) | 448×288 (129,024) |
| 640×360 | Vertical | 171×266 (45,486) | 171×266 (45,486) | 225×350 (78,750) |
| 568×280 | Horizontal | 252×162 (40,824) | 294×189 (55,566) | 364×234 (85,176) |
| 568×280 | Vertical | 153×238 (36,414) | 126×196 (24,696) | 180×280 (50,400) |
| 400×250 with insets | Horizontal | 224×144 (32,256) | 154×99 (15,246) | 168×108 (18,144) |
| 400×250 with insets | Vertical | 126×196 (24,696) | 63×98 (6,174) | 117×182 (21,294) |

At 812×375 the notch took 44 pixels on the left or right and the home
indicator took 21 at the bottom. Both rotations gave the same dimensions.
The new horizontal picture started at (155, 1) and (111, 1) respectively.
At 640×360 the two 96-pixel gutters limit the horizontal image to 448 pixels.
Whole edges and exact proportions require steps of 14×9 or 9×14 pixels.

The 400×250 stress case has just 312×229 usable pixels after two 44-pixel
side insets and 21 at the bottom. The horizontal pads need 140 pixels on
the left, so the right controls fit below the image. The vertical title
needs both side pads, leaving 120 pixels for the image. Neither cartridge
can match upright play there with the same touch targets. Below 288×190
usable pixels the controller retains its minimum size and may scroll.

## Rendered evidence

At 844×390 the upper row previously limited the picture to 448×288.

![Previous fullscreen at 844×390](images/issue-170-before.png)

The same game now fills 602×387 with both holds next to the right thumb.

![New fullscreen at 844×390](images/issue-170-landscape.png)

Additional captures show the [wide layout with volume](images/issue-170-wide.png),
[vertical cartridge with a left notch](images/issue-170-vertical.png) and
[compact layout](images/issue-170-compact.png).

## Local checks

Playwright 1.64.1 ran headless Chromium 156.0.8078.4 on macOS arm64.
The Wasm and frontend builds passed, as did the production-preview browser,
compatibility and PWA suites. The browser checks include the following.

- Measured bounds, center hits, at least 44×44 targets, no overlap or
  gameplay scrolling, empty and loaded states, pause, focus and rotation.
- Two simulated touches, both release orders, CPU keypad tiles, 3× and
  restored Web Audio rates, cancellation, blur and rewind release.
- Direct and menu controls, selection, failed save and retry, native
  storage, automatic resume, offline reload and service worker updates.
- Composited corner markers and orientation overrides. A separate paused
  844×390 check measured the same bounds for Clean, LCD Light, LCD Authentic
  and Retro CRT in each cartridge orientation. The effect canvas matched the
  game canvas wherever active.

Phone sizes, safe areas and touch contacts were emulated. Physical devices,
Safari and Firefox were not tested. After merge, verify the published Pages
revision and the updated installed PWA online and offline, including rotation,
touch holds and save access. Local checks cannot establish deployment.
