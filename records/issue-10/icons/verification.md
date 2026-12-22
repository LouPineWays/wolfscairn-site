# Issue #10: navigation icons and row alignment (plan `a89bb4137afc`)

Served locally, headless Chromium with Playwright and axe-core 4. Scripts reused from `../accordion/`: `check.js OUTPUT_DIR` and `sweep.js`, site on port 8765. Raw output: `results.json`. The founder's mobile screenshot was not available to the session; "before" is `main` rendered at 390px.

## Observed
| Check | Result |
|---|---|
| Title left edge, all four rows | identical: 101.6px at 320, 121.2 at 390, 140 at 768, 300 at 1280; art column and arrow edge identical too |
| 24px text at 390px, 32px at 320 and 390px | all four rows stack art above title together; titles share one left edge |
| Accordion | collapsed by default; pointer, Enter and Space open and close each row; title links navigate separately |
| axe (WCAG 2.x A/AA and best practice) | no violations; colour contrast undetermined by axe (layered backgrounds), text colours unchanged |
| Sweep 280-1400px at 16, 24, 32px text, closed and open | no horizontal overflow; arrow never overlaps art or title |
| WCAG 1.4.12 text spacing, 280-1280px | no overflow, clipping or arrow overlap; some mid-word breaks, below |
| Forced colors, reduced motion, no script, network, video button | behave as before; same-site requests only |

## Limits
- With text-spacing overrides, "WordBurner" breaks mid-word at 320 and 390px with 32px text; at 280px a few other words do too.
- The Build It How You Want It icon is the compass (`compass-mark.svg`), which replaced an earlier path mark on this PR; all checks above were rerun after the change.
- The Wolfscairn Media row shows `sentinel-mark.svg`; the detailed `sentinel.svg` is unchanged and kept. Recognisability was judged by the session from `actual-desktop.png` (1280px, 100%) and `actual-mobile.png` (390px, scale 1); the founder has not judged it.
- Not verified: real screen readers, Windows High Contrast, Firefox, Safari, physical devices, browser zoom, the deployed site.
