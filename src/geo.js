// Kerala local self-government bodies — districts → corporations / municipalities /
// grama panchayats → wards (used as the "Locality" list).
//
// Source: State Election Commission Kerala — the LSGI list and ward delimitation used in
// the December 2025 local body elections. 941 grama panchayats, 87 municipalities and
// 6 corporations across all 14 districts. Mattannur municipality (Kannur) votes on its
// own cycle, so its wards are not in that dataset; it is listed with an empty ward list
// (partners there pick "Other" and type their locality).
// IDs are the SEC codes (G = grama panchayat, M = municipality, C = corporation);
// Mattannur uses the local placeholder id "M13-MATTANNUR".
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RAW = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'kerala-lsg.json'), 'utf8'));

export const KERALA_DISTRICTS = Object.keys(RAW.districts);
export const LSG_SOURCE = RAW.source;
const BY_ID = new Map();
for (const [district, bodies] of Object.entries(RAW.districts))
  for (const b of bodies) BY_ID.set(b.id, { ...b, district });

/** Local bodies of one district, without wards (small payload for the drop-down). */
export function localBodies(district) {
  return (RAW.districts[district] || []).map(({ id, name, type, wards }) => ({ id, name, type, wards: wards.length }));
}
export function localBody(id) { return BY_ID.get(String(id || '')) || null; }
export function wardsOf(id) { const b = localBody(id); return b ? b.wards : []; }
export function lsgCounts() {
  const c = { Corporation: 0, Municipality: 0, Panchayat: 0 };
  for (const b of BY_ID.values()) c[b.type]++;
  return c;
}
/** Best-effort match of a free-text place name (e.g. from reverse geocoding) to a local body. */
export function matchLocalBody(district, ...names) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
  const list = RAW.districts[district] || [];
  for (const n of names.map(norm).filter((x) => x.length > 3))
    for (const b of list) { const bn = norm(b.name); if (bn === n || (bn.length > 4 && (n.startsWith(bn) || bn.startsWith(n)))) return b.id; }
  return null;
}
