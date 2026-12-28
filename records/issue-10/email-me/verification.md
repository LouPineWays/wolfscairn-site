# Email Me and Wolfscairn addresses: preliminary verification (28 December 2026)

Tested revision: `2d6e6d2bac21cc7c4858a7145dda2a57f67ab2b2`. Headless Chromium against that tree served locally. `check.js` reproduces it; `results.json` holds the output. Plan criteria are Issue #10, "Email Me and Wolfscairn contact addresses".

| Criterion | Result |
|---|---|
| 1. First screen | Work With Me, Email Me and the exercise title are fully visible at 320x568 (title ends at 538px), 390x844 (533px) and 1280x800 (394px). |
| 2. Addresses | Email Me is `mailto:lou@wolfscairn.com`; the Work With Me address is unchanged. |
| 3. Two links | Separate tab stops in order; click and Enter reach each link's own address (LinkedIn stubbed, mail handler not launched). Focus outlines visible in `focus-*.png`. Email Me is 56px high at 320 and 390px, 84px at 1280px. axe-core raised no contrast violation. |
| 4. Layout and access | No horizontal overflow and nothing outside the frame at 320, 390, 768 and 1280px with 16 and 32px text. Forced-colors screenshots keep both links and the frame. No word in the panel breaks across lines at 320, 390, 640, 700, 768, 800, 1024 and 1280px with 16 and 32px text. axe-core: no violations on the homepage (320 and 1280px) or either policy (390px). |
| 5. Contact addresses | Footer and both `privacy.html` places are `contact@`; `wordburner-privacy.html` is `support@`; the old address is in none of the three pages. Policy text changes are the address only. |
| 6. Existing paths | All four disclosures open, the video button is present, footer links other than the address are unchanged, no third-party request on page load. |
| 7. Review and live check | Owed: independent review at the final head, then a check of the live pages. |

Email Me sits beside Work With Me where the content column is at least 38rem wide, and under it otherwise, so larger root text stacks them. The stylesheet address is now `?v=3`.

Not verified: that a real mail application opens (founder, on a real device), mail delivery (founder's test), screen readers, Windows High Contrast, Firefox, Safari, physical devices, browser zoom, the signed-out LinkedIn page.

Correction: independent review of `cb93c6a` found words splitting at 640 to 800px with 32px root text, where the two links stayed side by side. The overflow check did not catch it. `check.js` now also checks for split words.
