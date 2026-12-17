'use strict';
// Jurisdiction readiness registry seed (Founder Directive 006 §11). Desk research as of 7 Dec 2026, not
// legal advice: every statute named here is a lead for counsel to confirm, not a conclusion. Every row
// is seeded at status 'research'. The database refuses 'active' without a legal approval reference.
const AT = '2026-12-07';
const COMMON_PARTNERS = 'None identified. Needed before any activity: a local real estate attorney, a title company, an inspector, a licensed general contractor, a broker for resale opinions.';
const COMMON_COSTS = 'Unknown until quotes: title and closing, attorney review per file, inspection, recording fees, county data subscriptions, travel and supervision for out-of-state work.';

module.exports = [
  { state: 'IN', name: 'Indiana', researched_at: AT,
    foreclosure_process: 'Judicial foreclosure; sale by the county sheriff. Confirm the pre-sale and post-judgment timelines, notice rules and redemption with Indiana counsel before relying on any date.',
    data_sources: 'Candidate: county recorders and auditors, county GIS parcel services, sheriff sale lists (Lake County IN is adjacent to the Illinois base). Terms of use per county not yet reviewed.',
    transaction_rules: 'Wholesaling is reported to be governed by a 2024 disclosure statute (reported as IC 32-21-16.5, HEA 1068) — enactment, effective date and required disclosures to be confirmed. Residential seller disclosure: IC 32-21-5.',
    licensing: 'Indiana Real Estate Commission, IC 25-34.1. Whether repeated assignments require a licence: counsel to confirm.',
    acquisition_partners: COMMON_PARTNERS, operating_costs: COMMON_COSTS,
    open_questions: 'Confirm the wholesaling disclosure law; mortgage-rescue and equity-stripping rules; sheriff sale deposit and confirmation; property tax sale versus tax deed timing.' },
  { state: 'WI', name: 'Wisconsin', researched_at: AT,
    foreclosure_process: 'Judicial foreclosure under Wis. Stat. ch. 846; the sheriff sale follows a statutory redemption period that varies with the property and whether it is abandoned. Counsel to confirm the periods.',
    data_sources: 'Candidate: county registers of deeds, county land information offices and GIS, sheriff sale notices, Milwaukee city and county records. Terms of use not yet reviewed.',
    transaction_rules: 'A wholesaler disclosure statute was proposed in 2023 AB 918 (would create Wis. Stat. 710.13, with rescission rights) — whether and in what form it was enacted is to be confirmed.',
    licensing: 'Wis. Stat. ch. 452 (Real Estate Examining Board). Commentary treats assignment for a fee as possibly brokerage; counsel to confirm.',
    acquisition_partners: COMMON_PARTNERS, operating_costs: COMMON_COSTS,
    open_questions: 'Confirm the AB 918 outcome; the "pattern of sales" licensing presumption; foreclosure redemption periods; Milwaukee-specific registration and inspection rules.' },
  { state: 'MI', name: 'Michigan', researched_at: AT,
    foreclosure_process: 'Mostly non-judicial foreclosure by advertisement (MCL 600.3201 et seq.) with a sheriff sale and a statutory redemption period after the sale; tax foreclosure by county treasurers under the General Property Tax Act. Counsel to confirm periods and the post-2020 surplus-proceeds rules.',
    data_sources: 'Candidate: county registers of deeds, county treasurer tax-foreclosure auctions, Wayne County and Detroit land bank inventories, sheriff sale lists. Terms of use not yet reviewed.',
    transaction_rules: 'No wholesaling-specific statute identified; 2025 HB 5366 proposes licensing and disclosures for wholesaling — status to be monitored.',
    licensing: 'Occupational Code art. 25 (MCL 339.2501 et seq.); MCL 339.2502b requires a broker licence for an owner whose principal vocation is selling real estate. Counsel to confirm application to assignments.',
    acquisition_partners: COMMON_PARTNERS, operating_costs: COMMON_COSTS,
    open_questions: 'Redemption-period occupancy rules; HB 5366 status; Detroit rental registration and certificate of compliance; land bank purchaser requirements.' },
  { state: 'OH', name: 'Ohio', researched_at: AT,
    foreclosure_process: 'Judicial foreclosure; sheriff sale (many counties online), then court confirmation; the equity of redemption generally runs until confirmation. Counsel to confirm.',
    data_sources: 'Candidate: county auditor and recorder sites, county GIS, sheriff sale listings (Cuyahoga, Franklin and others), county land banks. Terms of use not yet reviewed.',
    transaction_rules: 'Ohio enacted wholesaler legislation (SB 155, 136th General Assembly, enacting R.C. 5301.95 and amending 4735.18 and 4735.24) after the earlier SB 192 and HB 287 proposals; it requires a bold-type disclosure to the record owner before contracting. Effective date and exact obligations to be confirmed.',
    licensing: 'R.C. ch. 4735 (Division of Real Estate). Marketing a property to the public without a licence is reported as prohibited; counsel to confirm the boundary for marketing a contract.',
    acquisition_partners: COMMON_PARTNERS, operating_costs: COMMON_COSTS,
    open_questions: 'Confirm R.C. 5301.95 text and effective date; Consumer Sales Practices Act exposure; sheriff sale deposit and confirmation timing; point-of-sale inspection ordinances in Cleveland-area suburbs.' },
];
