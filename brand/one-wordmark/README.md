# PLAYNEXA One wordmark (for approval)

The customer-facing name is **PLAYNEXA One**. The repository stays `playbookos`.

The mark is typographic only, with no symbol of its own, so One reads as a PLAYNEXA product and not as a separate brand.

- **PLAYNEXA** matches the flagship wordmark: Inter SemiBold, uppercase, letter-spacing 0.34em.
- **ONE** uses the same face and tracking, set in Regular at reduced emphasis.
- Every glyph is outlined to a path. The SVGs depend on no font, and nothing has to be installed to render them.
- Inter is licensed under the SIL Open Font Licence 1.1.

| File | Use |
|---|---|
| `playnexa-one-horizontal-dark.svg/.png` | Navigation and headers on dark backgrounds |
| `playnexa-one-horizontal-light.svg/.png` | Light backgrounds, documents, email |
| `playnexa-one-stacked-dark.svg/.png` | Square spaces: sign-in card, splash screen |
| `playnexa-one-stacked-light.svg/.png` | Same, on light backgrounds |

The PNGs are rendered at 2× with a transparent background. To regenerate everything, run `python3 -I generate.py .`. The PNGs are rendered from the SVGs.

**Not yet wired into the app.** Once approved, the SVG replaces the text wordmark behind `BRAND=one` (`src/lib/brand.js`). That happens in this same branch, and nothing changes for the live `app.playnexa.ai` until the owner merges it.
