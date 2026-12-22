# Issue #10: consolidation, accessibility and media identity

Served locally, headless Chromium with Playwright and axe-core 4. Script: `check.js` (needs `axe-core` beside it, the site on port 8765 and an output folder argument). Raw output: `results.json`.

## Observed
| Check | Result |
|---|---|
| axe (WCAG 2.x A/AA and best practice): home collapsed and expanded at 1280px, expanded at 320px, both privacy pages | No violations. axe left colour contrast undetermined (layered panel backgrounds), so it is computed below |
| Contrast on the panel colour | text 15.0:1, muted 7.4:1, cyan links, control edges and focus 10.2:1. The decorative panel edge is 1.8:1 and marks no control |
| Tab order | follows reading order; 18 stops collapsed, each with a 3px solid outline |
| Disclosures | open and close with Enter and Space; the address does not change; exposed to the accessibility tree as disclosure controls with `expanded` true or false |
| Title links | each of the four opens its destination without opening the disclosure first (external hosts stubbed) |
| No script | disclosures still open; only the optional video button is absent |
| Video button | focus moves to the video frame (YouTube stubbed) |
| Reduced motion | 0 animations; 2 (the blink) otherwise |
| Widths 320, 390, 768, 1280px; root text 16 and 32px; with and without WCAG 1.4.12 text spacing | no horizontal overflow, nothing outside its panel. One mid-word break: "WordBurner" at 320px with both 32px text and added spacing |
| First title link in the first screen | yes at 16px text (320x568 and 1280x800). With 32px text at 320x568 it is below the first screen, under the enlarged masthead |
| Forced colors (emulated, light and dark) | logo and art keep a dark plate, panels and controls have visible borders, text and links use system colours |
| Page load | 12 requests, all to this site; none failed |

## Correction after independent review
The review of head `00f21e1` found that the link mark's padding was not counted at line breaks, so the page scrolled sideways between the four tested widths (393-394px at 16px text, wider bands at 24 and 32px). Fixed with a word joiner in the mark's generated content, hidden from the accessibility tree where `content` alternative text is supported. The same change restores the privacy pages' `h3` and footer spacing, which the branch had altered.

After the fix: every width from 280 to 1400px at 16, 24 and 32px root text, disclosures open, on the homepage and both privacy pages, has no horizontal overflow; both privacy pages are the same height as on `main` at 1280px. `check.js` was rerun and `results.json` replaced; with 32px text the first title now ends lower at 320x568 (885px, was 812px; already below the first screen). The screenshots predate this correction.

## Not verified
A real screen reader (NVDA, VoiceOver, TalkBack), Windows High Contrast on real hardware, Firefox, Safari, physical devices, browser zoom, the deployed site, external destinations when signed out.
