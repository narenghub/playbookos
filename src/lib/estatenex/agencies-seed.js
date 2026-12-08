'use strict';
// County relationship registry seed (Founder Directive 007 §3). Public agency contact details as
// published on official county sites (7 Dec 2026), or marked 'directory_to_confirm'. What each agency
// offers is as published; permitted business use is what we are asking each agency to confirm.
module.exports = [
  { key: 'il_lake_gis', state: 'IL', county: 'Lake', department: 'GIS Division', official_contact: 'gis@lakecountyil.gov · 847-377-2388', contact_basis: 'official_site',
    data_available: 'Parcel polygons; Tax Parcel Information (characteristics, assessments, last two recorded transfers)', permitted_usage: 'Lake County Data Terms of Use: personal or business use, free; not a basis for financial decisions. Coverage of the map service to confirm.',
    subscription_options: 'Free', api_bulk: 'ArcGIS REST services (documented); open-data downloads', freshness: 'To confirm', source_keys: ['il_lake_parcels', 'il_lake_tax_parcel_info'] },
  { key: 'il_lake_clerk_recording', state: 'IL', county: 'Lake', department: 'County Clerk, Recording Division', official_contact: 'recorder@lakecountyil.gov · 847-377-2575 · 18 N County St, 6th floor, Waukegan', contact_basis: 'official_site',
    data_available: 'Recorded deeds, mortgages, releases, lis pendens (index and images)', permitted_usage: 'eSearch terms: prepaid subscription; no automated collection; display to one person at a time. Business due diligence to confirm.',
    subscription_options: 'eSearch prepaid subscription (prices not published); copies $1/page', api_bulk: 'None published; bulk index to ask', freshness: 'To confirm', source_keys: [] },
  { key: 'il_lake_sheriff_judicial_sales', state: 'IL', county: 'Lake', department: 'Sheriff, Judicial Sales Division', official_contact: '847-377-4401', contact_basis: 'official_site',
    data_available: 'Scheduled judicial sales, postponements, results', permitted_usage: 'Public list; automated reading not permitted without written permission (no published terms)',
    subscription_options: 'Free', api_bulk: 'None published', freshness: 'Updated by the Sheriff; cadence to confirm', source_keys: ['il_lake_sheriff_sales'] },
  { key: 'il_cook_assessor_data', state: 'IL', county: 'Cook', department: "Assessor's Office, Data Department", official_contact: 'Contact link on datacatalog.cookcountyil.gov dataset pages', contact_basis: 'official_site',
    data_available: 'Parcel Universe, Parcel Sales (1999–), Residential Characteristics, Assessed Values', permitted_usage: 'No licence stated on the datasets; business use to confirm',
    subscription_options: 'Free', api_bulk: 'Socrata API and CSV export (documented)', freshness: 'Parcel Sales last modified 1 Apr 2026 per data.gov metadata; cadence to confirm', source_keys: [] },
  { key: 'il_cook_clerk_recordings', state: 'IL', county: 'Cook', department: 'County Clerk, Recordings Division', official_contact: 'clerk.recordings@cookcountyil.gov · 118 N Clark St, Room 120, Chicago', contact_basis: 'official_site',
    data_available: 'Recorded documents; Transfer Data Subscription Program (transfer data, not images)', permitted_usage: 'Limited licence agreement; investor use to confirm',
    subscription_options: 'Transfer Data Subscription $400/year (agreement rev. 22 Nov 2022)', api_bulk: 'Monthly data file', freshness: 'Prior month, posted monthly', source_keys: [] },
  { key: 'il_dupage_recorder', state: 'IL', county: 'DuPage', department: 'Recorder of Deeds', official_contact: '630-407-5400 · online documents at recorder.dupageco.org', contact_basis: 'official_site',
    data_available: 'Indexed documents and images from 16 Mar 1961', permitted_usage: 'To confirm',
    subscription_options: 'To confirm', api_bulk: 'To confirm', freshness: 'Documents searchable within 24 hours of recording (per the Recorder)', source_keys: [] },
  { key: 'il_will_recorder', state: 'IL', county: 'Will', department: 'Recorder of Deeds', official_contact: '58 E Clinton St, Joliet · 815-740-4637', contact_basis: 'directory_to_confirm',
    data_available: 'Recorded land records', permitted_usage: 'To confirm', subscription_options: 'To confirm', api_bulk: 'To confirm', freshness: 'To confirm', source_keys: [] },
];
