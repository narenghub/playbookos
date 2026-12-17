// ── ESTATENEX — normalisation of parcel identifiers and addresses ─────────────
//
// Pure functions. Deduplication rests on these, so they are deliberately conservative: they
// standardise spelling (DRIVE → DR, NORTH → N) and never guess. An address that cannot be split
// into street and municipality is returned with municipality null, and matching on it stays
// provisional rather than being forced into a wrong parcel.
'use strict';

const SUFFIX = {
  ALLEY: 'ALY', AVENUE: 'AVE', AV: 'AVE', BOULEVARD: 'BLVD', CIRCLE: 'CIR', COURT: 'CT', COVE: 'CV',
  CROSSING: 'XING', DRIVE: 'DR', EXPRESSWAY: 'EXPY', HIGHWAY: 'HWY', LANE: 'LN', PARKWAY: 'PKWY',
  PLACE: 'PL', PLAZA: 'PLZ', POINT: 'PT', ROAD: 'RD', SQUARE: 'SQ', STREET: 'ST', TERRACE: 'TER',
  TRAIL: 'TRL', WAY: 'WAY', PATH: 'PATH', RUN: 'RUN', RIDGE: 'RDG', COMMONS: 'CMNS',
};
const DIRECTION = { NORTH: 'N', SOUTH: 'S', EAST: 'E', WEST: 'W', NORTHEAST: 'NE', NORTHWEST: 'NW', SOUTHEAST: 'SE', SOUTHWEST: 'SW' };
const UNIT = { APARTMENT: 'UNIT', APT: 'UNIT', UNIT: 'UNIT', SUITE: 'UNIT', STE: 'UNIT', '#': 'UNIT', NO: 'UNIT' };

// Municipalities and unincorporated place names in Lake County, IL, longest first so that
// "ROUND LAKE BEACH" wins over "ROUND LAKE" and "LAKE BLUFF" over a bare "LAKE".
const LAKE_COUNTY_PLACES = [
  'ANTIOCH', 'BANNOCKBURN', 'BARRINGTON', 'BARRINGTON HILLS', 'BEACH PARK', 'BUFFALO GROVE', 'DEER PARK',
  'DEERFIELD', 'FOX LAKE', 'GAGES LAKE', 'GRANDWOOD PARK', 'GRAYSLAKE', 'GREEN OAKS', 'GURNEE',
  'HAINESVILLE', 'HAWTHORN WOODS', 'HIGHLAND PARK', 'HIGHWOOD', 'INDIAN CREEK', 'INGLESIDE', 'ISLAND LAKE',
  'KILDEER', 'LAKE BARRINGTON', 'LAKE BLUFF', 'LAKE FOREST', 'LAKE VILLA', 'LAKE ZURICH', 'LAKEMOOR',
  'LIBERTYVILLE', 'LINCOLNSHIRE', 'LINDENHURST', 'LONG GROVE', 'METTAWA', 'MUNDELEIN', 'NORTH BARRINGTON',
  'NORTH CHICAGO', 'OLD MILL CREEK', 'PARK CITY', 'RIVERWOODS', 'ROUND LAKE', 'ROUND LAKE BEACH',
  'ROUND LAKE HEIGHTS', 'ROUND LAKE PARK', 'RUSSELL', 'SPRING GROVE', 'THIRD LAKE', 'TOWER LAKES',
  'VERNON HILLS', 'VOLO', 'WADSWORTH', 'WAUCONDA', 'WAUKEGAN', 'WILDWOOD', 'WINTHROP HARBOR', 'ZION',
].sort((a, b) => b.length - a.length);

const clean = (s) => String(s == null ? '' : s).toUpperCase().replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim();

// A parcel identifier: digits and capital letters only. Lake County PINs are ten digits, shown
// as XX-XX-XXX-XXX. Anything that does not look like an identifier returns null, never a guess.
function normalizePin(raw) {
  const pin = String(raw == null ? '' : raw).toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (!pin || pin.length < 6 || !/[0-9]/.test(pin)) return null;
  const display = /^[0-9]{10}$/.test(pin)
    ? `${pin.slice(0, 2)}-${pin.slice(2, 4)}-${pin.slice(4, 7)}-${pin.slice(7)}` : pin;
  return { pin, display };
}

// "100 Example Ridge Drive" → "100 EXAMPLE RIDGE DR". Unit designators become "UNIT X".
function normalizeStreet(raw) {
  const words = clean(raw).replace(/#\s*/g, '# ').split(' ').filter(Boolean);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (UNIT[w] && i < words.length - 1) { out.push('UNIT', words[++i]); continue; }
    if (DIRECTION[w] && (i === 1 || i === words.length - 1)) { out.push(DIRECTION[w]); continue; }
    out.push(SUFFIX[w] && i > 1 ? SUFFIX[w] : w);
  }
  return out.join(' ') || null;
}

// Split "100 EXAMPLE RIDGE DRIVE ZION IL 60099" into street / municipality / state / zip, using the
// known place list. Returns municipality null when the place is not recognised.
function splitLakeAddress(raw) {
  const s = clean(raw);
  // ZIP is optional: the source does not always publish one.
  const m = s.match(/^(.*?)\s+([A-Z]{2})(?:\s+([0-9]{5})(?:-[0-9]{4})?)?$/);
  if (!m || !['IL', 'IN', 'WI'].includes(m[2])) return { street: normalizeStreet(s), municipality: null, state: null, zip: null };
  const [, head, state] = m; const zip = m[3] || null;
  for (const place of LAKE_COUNTY_PLACES) {
    if (head === place || head.endsWith(` ${place}`)) {
      return { street: normalizeStreet(head.slice(0, head.length - place.length)), municipality: place, state, zip };
    }
  }
  return { street: normalizeStreet(head), municipality: null, state, zip };
}

// The canonical form stored on estatenex_properties.normalized_address and used for matching.
function canonicalAddress({ street, municipality, state, zip }) {
  if (!street) return null;
  return [street, municipality, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
}

module.exports = { normalizePin, normalizeStreet, splitLakeAddress, canonicalAddress, LAKE_COUNTY_PLACES };
