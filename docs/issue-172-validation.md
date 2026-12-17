# Touch controls and picture bounds for #172

## Measurements

I compared the production player at `2cc3d39` with the changes for #172
using the same Wasm build, SwanCrystal, Clean and the repository's CC0
`keypad-horizontal.ws` and `keypad-vertical.ws` fixtures. I measured the
rendered `#screen` rectangle in CSS pixels after loading each cartridge and
after entering native fullscreen. The two new modes gave the same dimensions
at each fixed viewport. The last column gives the shortest distance from
the START hit rectangle to any of the other ten button rectangles, in both
new modes.

| Viewport | Cartridge | Previous page | Previous fullscreen | New page and fullscreen | START gap |
| --- | --- | ---: | ---: | ---: | ---: |
| 390×844 | Horizontal | 364×234 | 364×234 | 378×243 | 20 |
| 390×844 | Vertical | 225×350 | 270×420 | 387×602 | 20 |
| 375×812 | Horizontal | 350×225 | 350×225 | 364×234 | 20 |
| 375×812 | Vertical | 216×336 | 252×392 | 369×574 | 20 |
| 360×640 | Horizontal | 336×216 | 336×216 | 350×225 | 20 |
| 360×640 | Vertical | 171×266 | 243×378 | 252×392 | 20 |
| 844×390 | Horizontal | 364×234 | 602×387 | 602×387 | 20 |
| 844×390 | Vertical | 153×238 | 243×378 | 243×378 | 20 |
| 812×375 | Horizontal | 350×225 | 574×369 | 574×369 | 20 |
| 812×375 | Vertical | 144×224 | 234×364 | 234×364 | 20 |
| 640×360 | Horizontal | 336×216 | 448×288 | 448×288 | 20 |
| 640×360 | Vertical | 144×224 | 225×350 | 225×350 | 20 |
| 844×302 | Horizontal | 336×216 | 462×297 | 462×297 | 20 |
| 844×302 | Vertical | 144×224 | 189×294 | 189×294 | 20 |
| 812×375 with insets | Horizontal | 350×225 | 546×351 | 546×351 | 20 |
| 812×375 with insets | Vertical | 144×224 | 225×350 | 225×350 | 20 |
| 568×240 | Horizontal | 280×180 | 280×180 | 280×180 | 20 |
| 568×240 | Vertical | 144×224 | 153×238 | 153×238 | 20 |
| 480×267 | Horizontal | 196×126 | 252×162 | 252×162 | 20 |
| 480×267 | Vertical | 144×224 | 171×266 | 171×266 | 14 |
| 400×250 with insets | Horizontal | 168×108 | 168×108 | 168×108 | 20 |
| 400×250 with insets | Vertical | 90×140 | 117×182 | 117×182 | 53 |

At 844×390, the horizontal picture moved from (262, 127) to (121, 1)
in the browser. Fullscreen kept its original bounds and gained 16px of
START clearance. Reducing the height by 88px to simulate browser chrome
moved the picture to (191, 2). The 812×375 case used a 44px left inset
and 21px bottom inset. The horizontal picture starts at (155, 1), or
(111, 1) when the notch moves to the right.

### Vertical cartridge in portrait

I rechecked the reviewed layout and the revised controller height in
emulated Chromium. Page and fullscreen measurements matched in each case.
The revised layout kept 20px of START clearance and every visible target
measured at least 44×44 CSS pixels.

| Viewport | Reviewed picture | Revised picture | Revised controller height | Visible controls |
| --- | ---: | ---: | ---: | ---: |
| 360×600 | 216×336 | 225×350 | 250 | 20 |
| 480×600 | 216×336 | 252×392 | 208 | 18 |
| 580×700 | 243×378 | 315×490 | 210 | 18 |
| 390×844 | 315×490 | 387×602 | 242 | 21 |
| 375×812 | 288×448 | 369×574 | 238 | 21 |
| 600×900 | 414×644 | 441×686 | 214 | 18 |
| 834×1112 | 549×854 | 585×910 | 202 | 18 |

At 360×600, 2px gaps below the two tool rows preserve the previous
fullscreen picture size. At 480×600, 580×700, 600×900 and 834×1112 the
holds share a row with More and fullscreen. Audio and the speed multiplier
move into More. At 375×812 and 390×844, shifting START horizontally away
from the top X button leaves room for a second row and all tools stay visible.
At 375×812, 2px horizontal gaps fit mute,
a 45×44 volume slider, More and fullscreen in the 183px right column.

An earlier sweep of 319 portrait sizes found no clipping or overlap,
with at least 12px of START clearance throughout. With the revised gaps,
220 windowed layouts near the spacing thresholds (320–390px wide and
598–812px tall) kept at least 20px of clearance, with no clipped or
overlapping controls.

## Screenshots

| Mode | Before | After |
| --- | --- | --- |
| 390×844 page | [Portrait](images/issue-172-before-390-h-normal.png) | [Portrait](images/issue-172-after-390-h-normal.png) |
| 390×844 fullscreen | [Portrait](images/issue-172-before-390-h-full.png) | [Portrait](images/issue-172-after-390-h-full.png) |
| 844×390 page | [Landscape](images/issue-172-before-844-h-normal.png) | [Landscape](images/issue-172-after-844-h-normal.png) |
| 844×390 fullscreen | [Landscape](images/issue-172-before-844-h-full.png) | [Landscape](images/issue-172-after-844-h-full.png) |

![Landscape page with the state target on the left and audio, holds and START on the right](images/issue-172-after-844-h-normal.png)

Vertical cartridges keep Y on the left and X on the right in
[portrait](images/issue-172-after-360-v-normal.png) and
[landscape with a notch](images/issue-172-after-812-v-normal.png).

## Compact layouts

- With a vertical game at 480×320, the 198×308 picture grew to 225×350
  on entering fullscreen at 480×360. More and fullscreen stayed on the
  right at every integer height in a separate windowed sweep. START
  clearance was 20px at both endpoints and dipped to 18px at 350px high
  when the narrower gutters required three full pad rows.
- At 640×360 with a horizontal game, two 133px pads and 2px gaps leave
  room for Save, Load and the state picker on the left. At 640×315, Save
  and Load remain visible. Save shows the destination code and More opens
  the picker. At 640×300, all three move to More. Mute and volume stay on
  the right at all three heights, using 2px row gaps at 300px. The picture
  stays at 448×288 in the browser and fullscreen.
- At 732×240, a horizontal game keeps its 364×234 picture. The 184px
  gutter fits mute, volume, More and fullscreen in one 182px row. At
  756×270, the 168px gutter fits the multiplier beside both speed buttons,
  leaving a separate row for audio. Both layouts keep Save and Load on
  the left. These and the three 640px layouts kept at least 44×44 targets
  and 20px of START clearance in both modes in emulated Chromium.
- At 568×240, [horizontal games](images/issue-172-after-568-h-normal.png)
  keep Save and Load above the pads and mute beside More and fullscreen.
  [Vertical games](images/issue-172-after-568-v-normal.png)
  put both holds beside More and fullscreen. The slider and multiplier
  move to More. Neither case requires scrolling during play.
- At 400×250 with two 44px side insets and 21px at the bottom, only
  312×229 remains. A horizontal game puts the right controls under the
  picture with fullscreen in More. In a vertical game, the two narrow
  pads need three 44px rows each. START sits above the left pad, separated
  by the More and fullscreen row. The right thumb can still use A/B and
  both holds. In other short vertical layouts the More and fullscreen
  row can also move left when only the holds fit above the right controls.
- A separate sweep of 826 viewport and cartridge combinations found no
  overlapping or clipped targets. Only the 190px and 196px heights in
  that sweep had gaps under 12px. The extreme fallback keeps 44×44
  targets and can leave as little as 5px beside START. Below 288×190
  usable pixels in landscape or 192×400 in portrait, the controller can
  scroll to preserve target sizes.

## Verification

Playwright 1.64.1 ran headless Chromium 156.0.8078.4 on macOS arm64.
Phone sizes, reduced browser height, safe areas and touch contacts were
emulated. The Wasm build, frontend build and production-preview browser,
compatibility and PWA suites passed. The browser checks cover center hits,
clearance, simultaneous A+B and direction plus speed, independent release,
cancellation, a near miss below B, deliberate START, rotation, modal focus,
state notifications and recovery from a failed save. The keypad fixture
reports hardware inputs through CPU-rendered tiles.

A separate paused 844×390 check found identical picture bounds for Clean,
LCD Light, LCD Authentic and Retro CRT in both modes and orientations.
Active effect canvases matched the game canvas. The PWA test used a real
service worker and reopened the updated shell offline at standalone phone
dimensions before rotating. It also checked Chromium installability, native
saves and manual state loading.

Physical phones, an OS-installed copy, Safari and Firefox were not tested.
After merge, check the deployed Pages revision and an updated installed PWA
online and offline. Confirm rotation, safe areas, direction plus speed,
START clearance and access to saved states on the published build.
