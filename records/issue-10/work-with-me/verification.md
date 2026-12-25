# Work With Me CTA: preliminary verification (25 December 2026)

Headless Chromium against the working tree served locally. `check.js` reproduces it; `results.json` holds the output. Plan criteria are Issue #10, "Work With Me commercial CTA".

| Criterion | Result |
|---|---|
| 1. First screen | CTA and the exercise title are both fully visible at 320x568 (title ends at 482px), 390x844 (477px) and 1280x800 (394px). The CTA is 90px high at 320 and 390px and 84px at 1280px; the exercise panel is 129px, 102px and 102px. |
| 2. Address | `href` equals the founder-supplied Services page address. Click at either end and Enter all go to it (external page stubbed). |
| 3. Signed out | Not rechecked here. An automated fetch on 25 December got LinkedIn's login page. What a person sees in a private window is for the founder. |
| 4. Keyboard | First tab stop, followed by the exercise title. 3px focus outline, inset, visible on all sides in `focus-1280.png`. Accessible name begins "Work With Me". |
| 5. Layout and access | No horizontal overflow and nothing outside the CTA at 320, 390, 768 and 1280px with 16 and 32px text. Forced-colors screenshots keep a visible edge. axe-core: no violations at 320 and 1280px. |
| 6. Existing paths | All four disclosures open, the video button is present, the footer profile link is unchanged, both privacy pages load. No third-party request on page load. |
| 7. Review and live check | Owed: independent review at the final head, then a check of the live page. |

Founder correction at Checkpoint 2, same day: a briefcase icon (`assets/art/briefcase-mark.svg`) in the same art column as the rows below. Two later corrections the same day: the full cyan frame moved to Work With Me and the side bar to the exercise (superseding the plan's hierarchy, which had the exercise most prominent), and Work With Me took the chain link mark in place of its arrow. The figures above are from the rerun with all of these.

Contrast was not measured separately; axe-core's contrast rule raised no violation.

Not verified: screen readers, Windows High Contrast, Firefox, Safari, physical devices, browser zoom. Disclosure, video and footer behaviour were not changed and the earlier full regression suite was not rerun.
