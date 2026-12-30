// Haalt elke run de laatste metingen bij IJmuiden op en schrijft ze naar data/IJGeul1.json (via GitHub Pages gepubliceerd):
//  - golfhoogte van meetboei IJGeul 1 (Rijkswaterstaat Waterinfo)
//  - wind, windrichting en windstoten op de Zuidpier, waterstand IJmuiden Haven (HMC Infobord IJmuiden)
//  - open/gesloten van de Zuidpier en Noordpier (IJmuider Reddingsbrigade, ijrb.nl)
//  - bewolking, mist en neerslag voor de Zuidpier (MET Norway, CC BY 4.0) en temperatuur (KNMI-station Wijk aan Zee)
// Lukt een bron niet, dan blijven die velden leeg; alleen als er helemaal niets binnenkomt, faalt de run.
// Draait in GitHub Actions met Node 20 of nieuwer; geen extra pakketten nodig.
import { mkdir, writeFile } from 'node:fs/promises';

const UA = { 'User-Agent': 'zuidpier-golfpier (GitHub Actions)', Accept: 'application/json' };

// ---------- Waterinfo: golfhoogte IJGeul 1 ----------
async function waterinfo(parameterId) {
  const res = await fetch('https://waterinfo.rws.nl/api/point/latestmeasurement?parameterId=' + encodeURIComponent(parameterId), { headers: UA });
  if (!res.ok) throw new Error(`Waterinfo ${parameterId}: HTTP ${res.status}`);
  const text = await res.text();
  // 'ijgeul.1' is de code die Rijkswaterstaat zelf gebruikt (kleine letters)
  const m = text.match(/"locationCode"\s*:\s*"ijgeul\.1"\s*,\s*"latestValue"\s*:\s*(-?[\d.]+)\s*,\s*"dateTime"\s*:\s*"([^"]+)"/i);
  if (!m) throw new Error(`Waterinfo ${parameterId}: geen meting van IJGeul 1 gevonden`);
  return { value: Number(m[1]), dateTime: m[2] };
}

// ---------- HMC Infobord IJmuiden ----------
const INFOBORD = 'https://waterberichtgeving.rws.nl/dynamisch/infobord/ijmuiden/_tabel_uitgebreid.json';

// windstreek (West, Westnoordwest, NW, ZZW, ...) -> graden waar de wind vandaan komt
const PTS = ['N', 'NNO', 'NO', 'ONO', 'O', 'OZO', 'ZO', 'ZZO', 'Z', 'ZZW', 'ZW', 'WZW', 'W', 'WNW', 'NW', 'NNW'];
function compassDeg(txt) {
  if (!txt) return null;
  let s = txt.trim().toLowerCase();
  s = s.replace(/noord/g, 'N').replace(/oost/g, 'O').replace(/zuid/g, 'Z').replace(/west/g, 'W').replace(/[^NOZWnozwe]/g, '').toUpperCase().replace(/E/g, 'O');
  const i = PTS.indexOf(s);
  return i < 0 ? null : i * 22.5;
}

// "(12:50 LT)" uit de tooltip -> ISO-tijd, met de datum en tijdzone van het bestand
function measuredAt(html, generatedIso) {
  const m = (html || '').match(/\((\d{1,2}):(\d{2}) LT\)/);
  if (!m || !generatedIso) return null;
  const g = new Date(generatedIso), off = generatedIso.slice(19) || 'Z';
  let t = new Date(`${generatedIso.slice(0, 10)}T${m[1].padStart(2, '0')}:${m[2]}:00${off}`);
  if (t - g > 30 * 60 * 1000) t = new Date(t - 24 * 3600 * 1000);   // meting van gisteren (rond middernacht)
  return t.toISOString();
}

async function infobord() {
  const res = await fetch(INFOBORD, { headers: UA });
  if (!res.ok) throw new Error(`Infobord: HTTP ${res.status}`);
  const j = await res.json();
  const gen = j.generatedAt && j.generatedAt.iso8601;
  const rows = j.tables.flatMap(t => t.rows || []);
  const cell = (label, unit, loc) => {
    const r = rows.find(r => !r.merge && (r.labelText || '').trim().startsWith(label) && (unit == null || r.unit === unit));
    const c = r && (r.cells || []).find(c => c.location === loc);
    return c && c.text ? c : null;
  };
  const out = {};
  const w = cell('Windsnelheid', 'ms', 'IJZ1');          // "West 8 bft / 17.6 m/s"
  if (w) {
    const m = w.text.match(/^(.*?)\s*(\d+)\s*bft\s*\/\s*([\d.]+)\s*m\/s/i);
    if (m) {
      out.windrichting = m[1].trim() || null;
      out.wind_van_graden = compassDeg(m[1]);
      out.wind_bft = Number(m[2]);
      out.wind_ms = Number(m[3]);
      out.wind_gemeten = measuredAt(w.html, gen);
    }
  }
  const s = cell('Windstoot', 'ms', 'IJZ1');             // "23.2 m/s"
  if (s) { const m = s.text.match(/([\d.]+)\s*m\/s/); if (m) out.windstoot_ms = Number(m[1]); }
  const h = cell('Waterstand NAP', 'nap', 'IJMH');       // "71 cm"
  if (h) {
    const m = h.text.match(/(-?\d+)\s*cm/);
    if (m) { out.waterstand_nap_m = Number(m[1]) / 100; out.waterstand_gemeten = measuredAt(h.html, gen); }
  }
  const g = cell('Golfhoogte Significant', null, 'SPY1'); // reserve voor de golfhoogte: "482 cm - ..."
  if (g) { const m = g.text.match(/(\d+)\s*cm/); if (m) { out._hs_cm = Number(m[1]); out._hs_gemeten = measuredAt(g.html, gen); } }
  return out;
}

// ---------- status van de pieren: IJmuider Reddingsbrigade ----------
const PIEREN = 'https://www.ijrb.nl/strand-ijmuiden/zuid-en-noordpier/';
export function pierStatus(html, naam) {   // <strong>Zuidpier</strong><br>is gesloten
  const m = html.match(new RegExp('<strong>\\s*' + naam + '\\s*</strong>(?:\\s|<[^>]*>)*is\\s+(?:nu\\s+)?([a-z]+)', 'i'));
  if (!m) return null;
  if (/^(gesloten|dicht)/i.test(m[1])) return 'gesloten';
  if (/^(open|geopend|toegankelijk)/i.test(m[1])) return 'open';
  return null;                             // onbekende tekst: liever geen status dan een verkeerde
}
async function pieren() {
  const res = await fetch(PIEREN, { headers: { ...UA, Accept: 'text/html' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Pierstatus: HTTP ${res.status}`);
  const html = await res.text();
  const z = pierStatus(html, 'Zuidpier'), n = pierStatus(html, 'Noordpier');
  if (!z && !n) throw new Error('Pierstatus: niet gevonden op de pagina');
  return { zuidpier: z, noordpier: n, pier_opgehaald: new Date().toISOString() };
}

// ---------- weer: MET Norway (model, voor het punt van de Zuidpier) ----------
const MET = 'https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=52.463&lon=4.535&altitude=0';
const MET_UA = { 'User-Agent': 'IJmuiden-Pier-Onshore/1.0 https://dutchwavepower.com', Accept: 'application/json' };   // MET Norway vraagt om herkenbare afzender
export function weerTekst(code, bewolking, mist) {
  const c = (code || '').replace(/_.*$/, '');
  if (c === 'fog' || mist >= 60) return 'mist';
  const buien = c.includes('showers'), mate = c.startsWith('light') ? 'lichte ' : c.startsWith('heavy') ? 'zware ' : '';
  const soort = c.includes('sleet') ? 'natte sneeuw' : c.includes('snow') ? 'sneeuw' : c.includes('rain') ? 'regen' : null;
  let t = soort ? (buien ? mate + soort + 'buien' : mate + soort) : bewolking < 15 ? 'helder' : bewolking < 40 ? 'licht bewolkt' : bewolking < 75 ? 'half bewolkt' : 'bewolkt';
  if (c.includes('thunder')) t += ' en onweer';
  return t;
}
export function weerUit(j, nu) {
  const rij = j.properties.timeseries.filter(r => r.data.next_1_hours).sort((a, b) => Math.abs(new Date(a.time) - nu) - Math.abs(new Date(b.time) - nu))[0];
  if (!rij || Math.abs(new Date(rij.time) - nu) > 2 * 3600e3) throw new Error('Weer: geen uur dichtbij genoeg');
  const d = rij.data.instant.details, h = rij.data.next_1_hours, code = h.summary.symbol_code || '';
  const mm = h.details && h.details.precipitation_amount != null ? h.details.precipitation_amount : null;
  const neerslag = code.includes('sleet') ? 'natte sneeuw' : code.includes('snow') ? 'sneeuw' : code.includes('rain') ? 'regen' : null;
  return { weer_uur: rij.time, weer_code: code, weer_tekst: weerTekst(code, d.cloud_area_fraction, d.fog_area_fraction || 0),
    bewolking_pct: d.cloud_area_fraction, mist_pct: d.fog_area_fraction != null ? d.fog_area_fraction : null,
    neerslag, neerslag_mm_u: mm, temp_c: d.air_temperature, temp_bron: 'MET Norway' };
}
async function weer() {
  const res = await fetch(MET, { headers: MET_UA, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`MET Norway: HTTP ${res.status}`);
  return weerUit(await res.json(), Date.now());
}

// ---------- gemeten temperatuur: KNMI, station Wijk aan Zee ----------
const KNMI = 'https://www.knmi.nl/nederland-nu/weer/waarnemingen';
export function knmiTemp(html) {
  const kaal = x => x.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [, tabel] of html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)) {
    const rijen = [...tabel.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(r => [...r[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(c => kaal(c[1])));
    const kop = rijen.find(r => r.some(c => /^Temp/i.test(c))), rij = rijen.find(r => /^Wijk aan Zee/i.test(r[0] || ''));
    if (!kop || !rij) continue;
    const t = rij[kop.findIndex(c => /^Temp/i.test(c))];
    if (/^-?\d+([.,]\d+)?$/.test(t || '')) { const v = Number(t.replace(',', '.')); if (v > -30 && v < 45) return v; }
  }
  return null;
}
async function wijkAanZee() {
  const res = await fetch(KNMI, { headers: { ...UA, Accept: 'text/html' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`KNMI: HTTP ${res.status}`);
  const t = knmiTemp(await res.text());
  if (t == null) throw new Error('KNMI: temperatuur Wijk aan Zee niet gevonden');
  return { temp_c: t, temp_bron: 'KNMI Wijk aan Zee' };
}

// ---------- samenvoegen ----------
const out = { station: 'IJGeul 1', bron: 'Rijkswaterstaat (Waterinfo en HMC Infobord IJmuiden)' };
let ok = false;

try {
  const hs = await waterinfo('golfhoogte');
  out.hs_m = Math.round(hs.value) / 100; out.hs_cm = hs.value; out.gemeten = hs.dateTime; ok = true;
} catch (e) { console.warn(e.message); }

try {
  const ib = await infobord();
  if (out.hs_m == null && ib._hs_cm) { out.hs_m = ib._hs_cm / 100; out.hs_cm = ib._hs_cm; out.gemeten = ib._hs_gemeten; }
  delete ib._hs_cm; delete ib._hs_gemeten;
  Object.assign(out, { windrichting: null, wind_van_graden: null, wind_bft: null, wind_ms: null, windstoot_ms: null, wind_gemeten: null, waterstand_nap_m: null, waterstand_gemeten: null }, ib);
  if (ib.wind_ms != null || ib.waterstand_nap_m != null) ok = true;
} catch (e) { console.warn(e.message); }

Object.assign(out, { zuidpier: null, noordpier: null, pier_opgehaald: null });
try { Object.assign(out, await pieren()); } catch (e) { console.warn(e.message); }

for (const bron of [weer, wijkAanZee]) { try { Object.assign(out, await bron()); } catch (e) { console.warn(e.message); } }

if (out.hs_m != null && !(out.hs_m > 0 && out.hs_m < 20)) { console.warn('Onwaarschijnlijke golfhoogte, weggelaten:', out.hs_cm); out.hs_m = null; }
if (out.wind_ms != null && !(out.wind_ms >= 0 && out.wind_ms < 70)) { out.wind_ms = null; }
if (out.waterstand_nap_m != null && !(Math.abs(out.waterstand_nap_m) < 6)) { out.waterstand_nap_m = null; }
out.opgehaald = new Date().toISOString();

if (!ok) throw new Error('Geen enkele bron gaf bruikbare data');
await mkdir('data', { recursive: true });
await writeFile('data/IJGeul1.json', JSON.stringify(out, null, 2) + '\n');
console.log('Geschreven:', out);
