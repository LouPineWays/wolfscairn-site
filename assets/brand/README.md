# Public brand parts

Excluded from the deployed site (`_config.yml`). These are the public, flattened web versions; no master artwork belongs here.

## Parts
| Part | Where | Change it without touching |
|---|---|---|
| Emblem | `emblem.svg`: `#silhouette`, and a removable `#facets` group | everything else |
| Wordmark | `wordmark.svg` | everything else |
| Lockup placement | `../site.css`, "Logo lockup" | the two SVG files |
| Masthead frame and panels | `../site.css`, "Panel" and "Masthead frame" | logo, blink |
| Aperture and blink | `../site.css`, "Aperture" and "Blink"; frames `../ophelia-*.png` | logo, frame |
| Navigation icons | `../art/compass-mark.svg`, `loop-mark.svg`, `reader-mark.svg`, `sentinel-mark.svg`: one `<g id>` per part; size in `../site.css`, "Offerings" | each other, and the logo |
| Link mark | `link.svg` (`#upper`, `#lower`), used as a mask so it takes the link colour; `../site.css`, "Link mark" | everything else |
| Divider ornament | `divider.svg` | everything else |
| Favicon | `../../favicon.svg`: `emblem.svg`'s two groups unchanged, moved by `translate(77 30)` onto a 512 square of background colour; `favicon.ico` (16, 32, 48) and `apple-touch-icon.png` (180) are Chromium screenshots of it at those sizes, the ICO holding the PNGs | redo all three after an emblem change |

## Changing the stylesheet
Every page links `assets/site.css?v=N`. Raise `N` on all of them in the same change as any edit to `site.css`; otherwise a browser can show new page markup with its saved copy of the old styles.

## Colours
Background `#090b0d`, panel `#15191e`, edge `#303d46`, cyan `#00d9e8`, text `#e7edf2`, muted `#9caab5`.
SVG files carry their own fills, so recolouring them means editing the file.

## Geometry rules
- Emblem and wordmark share one coordinate system, 1680 x 452 units, matching the source lockup. Emblem starts at x 0; wordmark at x 393, y 116.
- Emblem edges are straight segments. Wordmark keeps its curves.
- Panels cut the top-left and bottom-right corners. The edge colour is under 2:1 on the background, so controls use cyan edges.
- In forced colors, panels take real borders and the lockup and illustrations sit on a dark plate (`../site.css`, last block).
- Cyan marks only what can be used.

## Navigation icons
The homepage rows use `compass-mark.svg` (`#frame`, `#marks`, `#needle`), `loop-mark.svg` (`#loop`, `#direction`, `#module`), `reader-mark.svg` (`#phone`, `#pivot`, `#word`) and `sentinel-mark.svg` (`#hood`, `#head`, `#visor`). The Work With Me link uses `briefcase-mark.svg` (`#handle`, `#case`, `#seam`, `#latch`). Same 320 x 200 frame, mostly gray and silver, heavy strokes so they hold at about 60px tall; cyan only as an accent.

## Illustrations
The detailed `paths.svg`, `loop.svg`, `reader.svg` and `sentinel.svg` are not shown on the site; keep them for videos and product pages.

- Shared 320 x 200 frame, transparent background, the colours above. Cyan marks the chosen path or live part; inside an illustration it does not mean clickable.
- `paths.svg`: `#alternatives`, `#chosen` (with `#backward` chevrons), `#choices`, `#start`, `#outcome`.
- `loop.svg`: `#rail`, `#loop` (`#iterate`, `#automate`, `#return`), `#direction`, `#module`, `#verify`, `#links`.
- `sentinel.svg` (Wolfscairn Media): a hooded wolf guardian: `#shield`, `#mantle`, `#hood`, `#ears`, `#head`, `#visor` (the eyes), `#muzzle`, `#core` (the kept knowledge), `#archive`. A still figure; recolour or animate by group.
- `reader.svg`: `#stream`, `#phone`, `#pivot`, `#word`, `#progress`, `#transport`. The layout follows WordBurner's reading screen: the pivot letter stays at x 160. The word is outlined from Liberation Serif Regular (SIL OFL), so no font is loaded.

## Provenance and recovery
The mark was traced from the designer-supplied horizontal lockups without tagline (v5, white and dark), which the founder holds privately. Facets come from the two flat tones of the dark version.
To rebuild: upscale the source four times; simplify emblem contours to polygons with about 1 unit tolerance; trace the wordmark with a Bezier tracer (potrace); compare by overlaying the result on the white lockup.
The Ophelia frames are the founder-cleared flat rasters, unchanged.
