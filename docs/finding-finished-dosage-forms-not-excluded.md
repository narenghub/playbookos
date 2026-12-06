# Finding: finished dosage forms are not excluded, and one is misclassified as in-scope

**Found:** 2026-12-06, while verifying directive item 2 rather than by a failure
**Severity:** latent today, live the moment a capability is registered
**Not fixed.** Deliberately — see "why not today".

## What the directive asked

> "Prioritize research chemicals, reagents, building blocks, pharmaceutical intermediates, APIs,
> stable isotope-labelled compounds, custom synthesis and analytical services within ABIOZEN's
> verified capabilities. **Exclude unrelated equipment, clinical diagnostics, finished
> pharmaceuticals** and restricted products outside our capabilities."

Three of those four exclusions are implemented and barred. The fourth is not.

## Measured, through the real classifier

`FF.assessFeasibility()` on five records:

| record | verdict | product_class |
|---|---|---|
| Hematology Reagent/Analyzer (clinical diagnostic) | **NOT_FEASIBLE** | clinical_diagnostic_consumable |
| ICP-OES Spectrometer (unrelated equipment) | **NOT_FEASIBLE** | instrument_hardware |
| Ibuprofen API reference standard | UNPROVEN | reference_standard ✅ |
| Roflumilast Tablets, PSC 6505 | UNPROVEN | **unknown** |
| Albuterol Oral Inhaler, PSC 6505 | UNPROVEN | **unknown** |
| **Morphine Sulfate Solution, PSC 6505** | UNPROVEN | **research_chemical** |

The last row is the one that matters. A Schedule II controlled substance in finished dosage form
classifies into an **in-scope** class. ABIOZEN holds no DEA registration.

`UNPROVEN` means "needs capability evidence", which is a different statement from "out of scope".
`NOT_FEASIBLE` is the bar; finished pharmaceuticals never reach it.

## Why the risk is latent rather than live

ABIOZEN holds **zero verified capabilities**, and `opportunity_assessments` has
`opportunity_assessments_qualified_needs_evidence` — a QUALIFIED verdict requires at least one
capability id. So nothing reaches a bid board today whatever its class. The chain run confirms it:
`0 verified capabilities, so NOTHING can be QUALIFIED`.

The gap becomes live the moment the first capability is registered.

## Why not today

The discriminator is not obvious and getting it wrong bars ABIOZEN's actual business.

- **Sodium bicarbonate is both** an API ABIOZEN could supply and a finished drug the VA buys. The
  same molecule name appears on both sides.
- PSC 6505 and NAICS 325412 alone are not sufficient: an API buy can carry them.
- The real signal is **dosage form** — tablets, capsules, oral inhaler, injection USP,
  suppository, transdermal patch, syrup, oral solution — plus a separate **controlled-substance**
  bar, which is a different exclusion with a different reason (no DEA registration) and should not
  be folded into the first.

Bolting a keyword list on while a release gate is running is how `"sap"` got into the life-science
dictionary and how the acronym TIP came to read as a pipette tip. Both are in this repo's history,
and both were caught by tests written afterwards.

## Recommended shape

1. A `finished_dosage_form` product class with a dosage-form vocabulary, barred like
   `clinical_diagnostic_consumable` is.
2. A separate `controlled_substance` bar keyed on DEA schedules, with its own reason: ABIOZEN holds
   no DEA registration, which is recorded as *not on record* and updateable by evidence.
3. A negative-control test asserting that an **API or reference standard of the same molecule
   stays in scope** — the test that stops the fix from destroying the business line.
4. The molecule names used in the tests taken from real notices, not invented.

Estimated: 1.5–2 hours, mostly on the negative controls.
