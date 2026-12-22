# Issue #10: compact illustrated accordion (plan `b65ce6780cd5`)

Served locally, headless Chromium with Playwright and axe-core 4. Scripts: `check.js OUTPUT_DIR` (run from a folder where `axe-core` resolves) and `sweep.js`, both with the site on port 8765. Raw output: `results.json`.

## Observed
| Check | Result |
|---|---|
| Collapsed page height, previous live page to this one | 1280px: 1402 to 848; 390px: 2492 to 993; 320px: 2614 to 991 |
| Default state | four rows closed: illustration, title link, arrow; "Experimental" on Loop-Dee-Loup |
| Title link | text and chain mark (pointer) and Enter navigate from the collapsed state for all four, at 1280 and 320px (external hosts stubbed) |
| Arrow | pointer opens only its own row and closes it; Enter and Space too; address unchanged |
| Assistive technology (Chromium tree) | four disclosure controls, "About <offering>", `expanded` false, then true after use |
| Tab order | title, arrow, title, arrow ..., footer; every stop has a 3px solid outline |
| Arrow size | at least 44px in both directions |
| axe (WCAG 2.x A/AA and best practice) | no violations: home collapsed and expanded, both privacy pages. Colour contrast left undetermined by axe (layered backgrounds); colours are unchanged from the earlier computed values |
| Sweep 280-1400px at 16, 24, 32px text, closed and open | no horizontal overflow; arrow never overlaps art or title |
| WCAG 1.4.12 text spacing | no horizontal overflow or clipping at 280, 320, 390, 768, 1280px; some mid-word breaks, below |
| Forced colors (emulated, light and dark) | art keeps its dark plate; rows and arrows have system-colour edges |
| Reduced motion, no script, network | 0 animations; disclosures open without script; same-site requests only, none failed |
| Video button | no YouTube request before the button; focus moves to the player; closing the row removes the player and restores the button |

## Limits
- With 32px text **and** text-spacing overrides, "WordBurner" breaks mid-word at 390px and below; at 280px a few other long words do too.
- With 32px text at 320x568 the first title is below the first screen, under the enlarged masthead (also true before this change).
- "FREE" and the duration are now visible only after opening the first row.
- Not verified: real screen readers, real Windows High Contrast, Firefox, Safari, physical devices, browser zoom, the deployed site, external destinations when signed out. The arrow is placed with CSS over a native `summary`; only Chromium has rendered it.
