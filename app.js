'use strict';
/* Kaddify (formerly Maungakiekie Caddie). Static PWA, zero build, no backend required.
   Map data © OpenStreetMap contributors, ODbL. Aerial imagery + elevation: LINZ CC BY 4.0 (NZ), USGS NAIP + 3DEP public domain (US). Wind: Open-Meteo. */

/* ============================== CONFIG ==============================
   App code (this file, index.html, auth.js, style.css, sw.js) is deployed separately from the Course Map Packs
   (courses.json + <course-id>/course.json + dem.bin).  Point MAPS_BASE_URL at wherever the packs live:
     'data'                        -> packs served next to the app (GitHub Pages / local dev / Capacitor bundle)
     'https://maps.kaddify.app'    -> Cloudflare R2 bucket; packs are read from <base>/nz/courses.json and <base>/nz/<course-id>/...
   That one-line change needs no rebuild and no re-upload of the maps when the app is updated. R2 must send CORS headers (see COMMERCIAL-ROADMAP.md). */
const MAPS_BASE_URL = window.KADDIFY_MAPS_URL || 'data';

/* LINZ Basemaps NZ Aerial Imagery (CC BY 4.0).  This is an anonymous "c01..." key of the kind the public LINZ Basemaps
   web app mints in every browser: fine for development / private testing, but it is shared-quota and not tied to us.
   BEFORE A PUBLIC LAUNCH: register a free LINZ Developer API key at https://basemaps.linz.govt.nz/ (see COMMERCIAL-ROADMAP.md §2),
   lock it to the production domain (kaddify.app) and paste it here, or set window.KADDIFY_LINZ_KEY before this script loads. */
const LINZ_API_KEY = window.KADDIFY_LINZ_KEY || 'c01ma5kht65ynbp4v1tnjzwrx6s';
const LINZ_TILE_URL = 'https://basemaps.linz.govt.nz/v1/tiles/aerial/WebMercatorQuad/{z}/{x}/{y}.webp?api=' + LINZ_API_KEY;
/* US courses: USGS NAIP aerial imagery (public domain), rendered per web-mercator tile by the USGS ImageServer (no key). NZ courses keep LINZ. */
const USGS_NAIP_URL = 'https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage?bboxSR=3857&imageSR=3857&size=256,256&format=jpg&f=image&bbox=';
const MERC_R = 20037508.342789244;
const ctryOf = c => (c && c.country) || 'New Zealand';
let TILE_US = false;   // set per course in loadCourse
const YD = 1.09361, MPH = 2.23694;
let LAT0 = -36.92294, LON0 = 174.72663; // per-course origin (set from course.json meta.origin in loadCourse)
const $ = id => document.getElementById(id);
const LS = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
             set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} } };

/* ---------- defaults / settings ---------- */
// Roland's bag (roland-bag.json): [name, typical, min, max] in metres; stored internally in yards.
const DEFAULT_BAG = [
  ['Driver', 235, 160, 270],
  ['5 Wood', 210, 180, 230],
  ['4 Iron', 195, 160, 210],
  ['5 Iron', 185, 180, 190],
  ['6 Iron', 170, 140, 180],
  ['7 Iron', 155, 150, 160],
  ['8 Iron', 145, 140, 150],
  ['9 Iron', 130, 120, 140],
  ['PW', 118, 110, 125],
  ['52°', 102, 95, 110],
  ['LW', 65, 40, 80]
].map(([n, t, mn, mx]) => ({ n, c: t * 1.09361, mn: mn * 1.09361, mx: mx * 1.09361, on: true }));
const HAD_SETTINGS = (() => { try { return localStorage.getItem('settings2') != null; } catch (e) { return false; } })();   // v14b: a returning user is never shown the first-run tour
const S = Object.assign({ units: 'm', shape: 'fade', windMode: 'auto', manual: { ms: 3, dir: 225 }, hourIdx: null, autoHole: true, gpsOn: true, hole: 1, holeBy: {}, learn: false, cond: 'auto', tempMode: 'auto', manualT: 18, lidarBunkers: true },
  LS.get('settings2', {}));
if (!S.shapeV) { S.shapeV = 2; if (S.shape === 'fade') S.shape = 'slight'; if (S.aimBias == null) S.aimBias = true; } // v9: 'slight' (Slight fade) is the default shape
if (!['draw', 'straight', 'slight', 'fade'].includes(S.shape)) S.shape = 'slight'; if (S.aimBias == null) S.aimBias = true; if (!S.lrReset) S.lrReset = {}; if (!S.teeBy) S.teeBy = {}; if (S.trees == null) S.trees = true;
/* v14b declutter: tree canopy + bunker depth ALWAYS feed the caddie math; only their map drawing is opt-in (⋯ menu, remembered, default off).
   Weather / wind / temperature / turf firmness are automatic: any old manual override (the map's old turf pill used to set one) is reset once. */
S.treeVis = true; S.bunkerVis = true; S.arcVis = true; S.lidarBunkers = true; if (S.hand !== 'L') S.hand = 'R';
if (!S.v14b) { S.v14b = 1; S.trees = true; S.cond = 'auto'; S.windMode = 'auto'; S.tempMode = 'auto'; S.hourIdx = null; }
const HS = () => S.hand === 'L' ? -1 : 1;   // handedness: a left-hander's fade / draw curves the other way
let bag = LS.get('bag2', null); if (!Array.isArray(bag) || !bag.length) bag = JSON.parse(JSON.stringify(DEFAULT_BAG));
const saveS = () => LS.set('settings2', S), saveBag = () => LS.set('bag2', bag);

const st = { ball: null, cur: null, club: null, target: null, test: false, place: 'ball', zoom: 'hole', gps: null, gpsValid: false, wx: null, wxStatus: '', calc: null, bgKey: '', lie: 'fairway', arrows: 0, greenView: false };
S.gpsOn = true;
let C = null, DEM = null, HOLES = [], cv, ctx, W = 0, H = 0, DPR = 1, MAP_DPR = 1, bg = null, shade = null, view = null;
try { if (window.navigator.standalone === true) document.documentElement.classList.add('sa'); } catch (e) {}   // iOS Home Screen app: CSS uses 100vh here (see style.css)
let ov = null, octx = null, baseCtx = null;   // v16: crisp Retina overlay canvas (#ovl) that carries every vector / label and is never CSS-scaled
window.__caddie = { get coHits() { return CO.hits; }, learned,  S, st, get round() { return R; }, get calc() { return st.calc; }, get bag() { return bag; } };

/* ---------- round / scorecard ---------- */
const newRound = () => ({ id: Date.now(), start: new Date().toISOString(), holes: {} });
/* Courses: round state, scores and shot logs are stored per course id. Maungakiekie keeps the legacy keys
   ('round2', 'rounds2', 'wx') so existing data is untouched; other courses use '<key>:<id>'. Bag + learned averages stay global. */
let COURSES = [], CID = LS.get('course', 'maungakiekie'), OTHER = [], userSwitched = false; const KEEP = {};
const ckey = (b, id = CID) => id === 'maungakiekie' ? b : b + ':' + id;
const loadRound = id => { const r = LS.get(ckey('round2', id), null); return r && r.holes ? r : newRound(); };
const loadPast = id => { const p = LS.get(ckey('rounds2', id), []); return Array.isArray(p) ? p : []; };
let R = newRound(), PAST = [];
const saveR = () => { LS.set(ckey('round2'), R); LS.set(ckey('rounds2'), PAST); };
const EMPTY = { shots: [], pen: 0, act: [], putts: null, strokes: null, done: false };
const hdOf = n => R.holes[n] || EMPTY;
function hdW(n = S.hole) { return R.holes[n] || (R.holes[n] = { shots: [], pen: 0, act: [], putts: null, strokes: null, done: false }); }
const strokesNow = n => { const o = hdOf(n); return o.done ? o.strokes : o.shots.length + o.pen; };
function summ(from = 1, to = 99) { let sc = 0, par = 0, putts = 0, thru = 0, ptot = 0;
  for (const h of HOLES) { if (h.ref < from || h.ref > to) continue; ptot += h.par; const o = R.holes[h.ref]; if (o && o.done) { sc += o.strokes; par += h.par; putts += o.putts || 0; thru++; } }
  return { sc, par, putts, thru, d: sc - par, ptot }; }
const relStr = d => d === 0 ? 'E' : (d > 0 ? '+' : '−') + Math.abs(d);
function lieOf(n) { const o = hdOf(n), h = HOLES[n - 1]; if (o.shots.length) { const l = o.shots[o.shots.length - 1]; return { x: l.tx, y: l.ty, src: 'mark' }; } return { x: h.tee[0], y: h.tee[1], src: 'tee' }; }
let toastT = null;
function toast(t, ms = 2200) { const e = $('toast'); e.textContent = t; e.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { e.hidden = true; }, ms); }

/* ---------- units ---------- */
const isYd = () => S.units === 'yd';
const dU = m => isYd() ? m * YD : m;            // metres -> display distance
const dUnit = () => isYd() ? 'yd' : 'm';
const wU = ms => isYd() ? ms * MPH : ms * 3.6;  // m/s -> display wind
const wUnit = () => isYd() ? 'mph' : 'km/h';
const cU = yd => isYd() ? yd : yd / YD;         // bag carry (stored yd)
const fmt = (v, d = 0) => v.toFixed(d).replace(/^-0$/, '0');
const sg = (v, d = 0) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(d);

/* ---------- geometry ---------- */
const ll2xy = (lat, lon) => [(lon - LON0) * 111320 * Math.cos(LAT0 * Math.PI / 180), (lat - LAT0) * 110574];
const hyp = Math.hypot;
function inRing(x, y, r) { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const a = r[i], b = r[j];
  if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; }
const inPoly = (x, y, p) => { let c = false; for (const r of p) if (inRing(x, y, r)) c = !c; return c; };
function segDist(px, py, a, b) { const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy; let t = l2 ? ((px - a[0]) * dx + (py - a[1]) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t)); return [hyp(px - a[0] - t * dx, py - a[1] - t * dy), t]; }
function project(line, cum, x, y, sMin = -1, sMax = 1e9) { let best = [1e9, 0, 0]; for (let i = 0; i < line.length - 1; i++) { if (cum[i + 1] < sMin || cum[i] > sMax) continue; const [d, t] = segDist(x, y, line[i], line[i + 1]);
  if (d < best[0]) best = [d, Math.max(sMin, Math.min(sMax, cum[i] + t * (cum[i + 1] - cum[i]))), i]; } if (best[0] > 1e8) return { d: 1e3, s: Math.max(0, sMin) }; return { d: best[0], s: best[1] }; }
function atS(line, cum, s) { s = Math.max(0, Math.min(cum[cum.length - 1], s)); let i = 0; while (i < cum.length - 2 && cum[i + 1] < s) i++;
  const t = (s - cum[i]) / ((cum[i + 1] - cum[i]) || 1); return [line[i][0] + t * (line[i + 1][0] - line[i][0]), line[i][1] + t * (line[i + 1][1] - line[i][1])]; }
function centroid(r) { let a = 0, cx = 0, cy = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const f = r[j][0] * r[i][1] - r[i][0] * r[j][1]; a += f; cx += (r[j][0] + r[i][0]) * f; cy += (r[j][1] + r[i][1]) * f; }
  return [cx / (3 * a), cy / (3 * a)]; }
function densify(r, step = 3) { const o = []; for (let i = 0; i < r.length - 1; i++) { const a = r[i], b = r[i + 1], n = Math.max(1, Math.ceil(hyp(b[0] - a[0], b[1] - a[1]) / step));
  for (let k = 0; k < n; k++) o.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]); } return o; }
function segInter(p, d, a, b) { // ray p + t d with segment a-b; returns t or null
  const ex = b[0] - a[0], ey = b[1] - a[1], den = d[0] * ey - d[1] * ex; if (Math.abs(den) < 1e-9) return null;
  const t = ((a[0] - p[0]) * ey - (a[1] - p[1]) * ex) / den, u = ((a[0] - p[0]) * d[1] - (a[1] - p[1]) * d[0]) / den; return u >= 0 && u <= 1 ? t : null; }
const bearing = (a, b) => (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180 / Math.PI + 360) % 360;

/* ---------- elevation ---------- */
function getZ(x, y) { const D = DEM, fx = (x - D.x0) / D.cs, fy = (y - D.y0) / D.cs;
  const i = Math.max(0, Math.min(D.nx - 1.001, fx)), j = Math.max(0, Math.min(D.ny - 1.001, fy)), i0 = i | 0, j0 = j | 0, a = i - i0, b = j - j0, n = D.nx, z = D.z;
  return (z[j0 * n + i0] * (1 - a) + z[j0 * n + i0 + 1] * a) * (1 - b) + (z[(j0 + 1) * n + i0] * (1 - a) + z[(j0 + 1) * n + i0 + 1] * a) * b; }
function sampleG(g, x, y) { const D = DEM, fx = (x - D.x0) / D.cs, fy = (y - D.y0) / D.cs;
  if (fx < 0 || fy < 0 || fx > D.nx - 1.001 || fy > D.ny - 1.001) return 0; const i0 = fx | 0, j0 = fy | 0, a = fx - i0, b = fy - j0, n = D.nx;
  return (g[j0 * n + i0] * (1 - a) + g[j0 * n + i0 + 1] * a) * (1 - b) + (g[(j0 + 1) * n + i0] * (1 - a) + g[(j0 + 1) * n + i0 + 1] * a) * b; }
function prepDEM(m, buf) { const q = new Int16Array(buf), n = m.nx * m.ny, z = new Float32Array(n); for (let i = 0; i < n; i++) z[i] = q[i] * m.scale;
  // light 3x3 Gaussian smoothing ([1 2 1]x[1 2 1]/16, edge-renormalised) then central differences: used by hillshade AND green slope/break arrows
  const sm = new Float32Array(n), gx = new Float32Array(n), gy = new Float32Array(n), K = [1, 2, 1];
  for (let j = 0; j < m.ny; j++) for (let i = 0; i < m.nx; i++) { let s = 0, c = 0; for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) { const ii = i + di, jj = j + dj;
    if (ii >= 0 && jj >= 0 && ii < m.nx && jj < m.ny) { const w = K[di + 1] * K[dj + 1]; s += w * z[jj * m.nx + ii]; c += w; } } sm[j * m.nx + i] = s / c; }
  for (let j = 1; j < m.ny - 1; j++) for (let i = 1; i < m.nx - 1; i++) { const k = j * m.nx + i; gx[k] = (sm[k + 1] - sm[k - 1]) / (2 * m.cs); gy[k] = (sm[k + m.nx] - sm[k - m.nx]) / (2 * m.cs); }
  return Object.assign({}, m, { z, gx, gy }); }

/* ---------- course ---------- */
function prepCourse(c) {
  const F = c.features; for (const k in F) F[k] = F[k].map(p => ({ rings: p, dens: densify(p[0], 3) }));
  HOLES = c.holes.map(h => { const line = h.line, cum = [0]; for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + hyp(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
    const gr = F.green[h.green].rings, gc = centroid(gr[0]), tee = line[0], ang = Math.atan2(gc[0] - tee[0], gc[1] - tee[1]);
    const o = Object.assign({}, h, { line, cum, len: cum[cum.length - 1], gr, gc, tee, ang, ca: Math.cos(ang), sa: Math.sin(ang), tee0: tee.slice(), len0: cum[cum.length - 1], teeSrc: 'map' });
    o.haz = [];
    for (const k of ['bunker', 'water']) for (const i of (h['haz_' + k] || [])) o.haz.push({ kind: k, f: F[k][i] });
    // anything bunker/water near line also counts for aiming/carry (not only assigned)
    for (const k of ['bunker', 'water']) for (const i of h['n_' + k]) if (!o.haz.some(z => z.f === F[k][i])) o.haz.push({ kind: k, f: F[k][i], weak: true });
    return o; });
  HOLES.forEach(h => { h.slope = greenSlope(h); });
}
const frame = h => ({ toUV: (x, y) => { const dx = x - h.tee[0], dy = y - h.tee[1]; return [dx * h.ca - dy * h.sa, dx * h.sa + dy * h.ca]; },
                      toXY: (u, v) => [h.tee[0] + u * h.ca + v * h.sa, h.tee[1] - u * h.sa + v * h.ca] });
const curHole = () => HOLES[S.hole - 1];

/* ---------- wind ---------- */
const wxUrl = () => 'https://api.open-meteo.com/v1/forecast?latitude=' + LAT0 + '&longitude=' + LON0 +
  '&current=wind_speed_10m,wind_direction_10m,wind_gusts_10m,temperature_2m,relative_humidity_2m,surface_pressure,precipitation' +
  '&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m,temperature_2m,relative_humidity_2m,surface_pressure,precipitation&wind_speed_unit=ms&past_days=2&forecast_days=2&timezone=Pacific%2FAuckland';
const WX_TTL = 15 * 60 * 1000;   // live wind is cached per course for 15 minutes (memory + localStorage)
let wxBusy = null;   // v14: boot + course load both ask for weather; only ONE Open-Meteo request is ever in flight per course
async function fetchWind(force) { if (wxBusy === CID) return; wxBusy = CID; try { await fetchWind0(force); } finally { wxBusy = null; } }
async function fetchWind0(force) { const id = CID;
  if (!force && st.wx && Date.now() - st.wx.t < WX_TTL) { st.wxStatus = 'live'; renderWind(); renderCond(); renderWxSum(); update(); return; }
  try { st.wxStatus = 'Updating…'; const r = await fetch(wxUrl(), { cache: 'no-store' }); if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json(); if (!j.current || !j.hourly || !j.hourly.precipitation) throw new Error('bad payload');
    if (id !== CID) return; // course switched while waiting
    st.wx = { t: Date.now(), current: j.current, hourly: j.hourly }; LS.set(ckey('wx', id), st.wx); st.wxStatus = 'live'; }
  catch (e) { if (id !== CID) return; st.wxStatus = st.wx ? 'offline (cached)' : 'offline (no data)'; }
  renderWind(); renderCond(); renderWxSum(); update(); if (sh && sh.t === 'wind') openWind(); }
/* ---------- temperature / air density / course conditions ---------- */
const nowHourStr = () => new Date().toLocaleString('sv-SE', { timeZone: 'Pacific/Auckland' }).replace(' ', 'T').slice(0, 13);
function wxK() { const w = st.wx; if (!w || !w.hourly) return -1; if (S.hourIdx != null && w.hourly.time[S.hourIdx] != null) return S.hourIdx;
  const ns = nowHourStr(); let k = -1; w.hourly.time.forEach((t, i) => { if (t.slice(0, 13) <= ns) k = i; }); return k; }
function airNow() { // -> {c, rh, p, src}
  const w = st.wx, k = wxK(), live = w && w.current, hr = w && w.hourly && S.hourIdx != null && k >= 0;
  const pick = (cur, arr) => hr ? arr[k] : live ? cur : null;
  let c = w && w.current ? pick(w.current.temperature_2m, w.hourly.temperature_2m) : null, src = c == null ? 'none' : hr ? 'hour' : 'live';
  const rh = w && w.current ? pick(w.current.relative_humidity_2m, w.hourly.relative_humidity_2m) : null, p = w && w.current ? pick(w.current.surface_pressure, w.hourly.surface_pressure) : null;
  if (S.tempMode === 'manual') { c = S.manualT; src = 'manual'; }
  return { c: c == null ? 20 : c, rh, p, src, known: c != null }; }
function rain48() { const w = st.wx; if (!w || !w.hourly || !w.hourly.precipitation) return { mm: null, now: 0 };
  const ns = nowHourStr(), H_ = w.hourly; let last = -1, mm = 0; H_.time.forEach((t, i) => { if (t.slice(0, 13) <= ns) last = i; });
  for (let i = Math.max(0, last - 47); i <= last; i++) mm += H_.precipitation[i] || 0;
  return { mm, now: w.current.precipitation || 0 }; }
function autoCond() { const r = rain48(); if (r.mm == null) return 'normal'; return r.mm > 10 || r.now >= 0.2 ? 'wet' : r.mm >= 2 ? 'normal' : 'firm'; }
const condNow = () => S.cond === 'auto' || !S.cond ? autoCond() : S.cond;
/* v56: green pace inferred silently from the last 24-48 h of rain, humidity and wind (no toggle). A manual Wet / Firm course setting wins. */
function greenPace() { const w = st.wx, M = { k: 'medium', label: 'Medium', mult: 1, stimp: 10, note: '' };
  if (S.cond && S.cond !== 'auto') return S.cond === 'wet' ? { k: 'slow', label: 'Slow & soft', mult: 0.88, stimp: 8.8, note: 'Greens soft after rain' } : S.cond === 'firm' ? { k: 'quick', label: 'Quick & firm', mult: 1.1, stimp: 11, note: 'Greens running quick' } : M;
  if (!w || !w.hourly || !w.hourly.precipitation) return M;
  const H_ = w.hourly, ns = nowHourStr(); let last = -1; H_.time.forEach((t, i) => { if (t.slice(0, 13) <= ns) last = i; }); if (last < 0) return M;
  const sum = (a, n) => { let t = 0; for (let i = Math.max(0, last - n + 1); i <= last; i++) t += a[i] || 0; return t; }, avg = (a, n) => { let t = 0, c = 0; for (let i = Math.max(0, last - n + 1); i <= last; i++) if (a[i] != null) { t += a[i]; c++; } return c ? t / c : null; };
  const r24 = sum(H_.precipitation, 24), r48 = sum(H_.precipitation, 48), rh = avg(H_.relative_humidity_2m || [], 12), wd = avg(H_.wind_speed_10m || [], 6);
  const soft = r24 * 0.3 + (r48 - r24) * 0.12 + (rh != null ? Math.max(0, rh - 75) * 0.03 : 0) - (wd != null ? Math.max(0, wd - 4) * 0.15 : 0);
  if (soft >= 1.5 || (w.current && w.current.precipitation >= 0.5)) return { k: 'slow', label: 'Slow & soft', mult: 0.88, stimp: 8.8, note: 'Greens soft after rain' };
  if (r48 < 1 && ((rh != null && rh < 72) || (wd != null && wd >= 5))) return { k: 'quick', label: 'Quick & firm', mult: 1.1, stimp: 11, note: 'Greens running quick' };
  return M; }
const CONDS = ['wet', 'normal', 'firm'], cap = w => w[0].toUpperCase() + w.slice(1);
// distance fraction: warmer/thinner air = ball flies further (plays shorter). ~0.18 %/°C vs 20 °C; ~0.05 %/hPa vs 1013 hPa
function airFrac(a) { return -0.0018 * (a.c - 20) + (a.p ? 0.00053 * (a.p - 1013.25) : 0); }
const rollFor = (carryM, cond) => cond === 'firm' ? (carryM >= 190 ? 15 : carryM >= 140 ? 8 : 3) : cond === 'wet' ? (carryM >= 190 ? -6 : carryM >= 140 ? -3 : -1) : 0;
function windNow() { // -> {ms, from, src, gust}
  if (S.windMode === 'manual') return { ms: S.manual.ms, from: S.manual.dir, src: 'manual' };
  const w = st.wx; if (!w) return st.wxStatus === 'offline (no data)' ? { ms: S.manual.ms, from: S.manual.dir, src: 'manual (offline)' } : { ms: 0, from: 0, src: 'none' };   // live fetch failed and nothing cached: fall back to the manual wind
  if (S.hourIdx != null && w.hourly && w.hourly.time[S.hourIdx] != null) { const k = S.hourIdx; return { ms: w.hourly.wind_speed_10m[k], from: w.hourly.wind_direction_10m[k], gust: w.hourly.wind_gusts_10m[k], src: 'hour ' + w.hourly.time[k].slice(11, 16) }; }
  return { ms: w.current.wind_speed_10m, from: w.current.wind_direction_10m, gust: w.current.wind_gusts_10m, src: st.wxStatus === 'live' ? 'live' : 'cached ' + Math.round((Date.now() - w.t) / 60000) + ' min old', t: w.t };
}

/* ---------- physics ---------- */
/* learned club distances: average measured distance of GOOD shots only (bad/mishit and rough/bunker recovery shots excluded); needs >= 3 good shots */
const MIN_LEARN = 3;
function learned() { const A = {}, rs = S.lrReset || {}, mean = v => v.reduce((x, y) => x + y, 0) / v.length, sd = (v, m) => v.length > 1 ? Math.sqrt(v.reduce((x, y) => x + (y - m) * (y - m), 0) / (v.length - 1)) : null;
  allShots([R].concat(PAST, OTHER)).forEach(s => { if (!s.club || s.club === '?' || /putt/i.test(s.club)) return; if ((s.t || 0) <= Math.max(rs['*'] || 0, rs[s.club] || 0)) return; // one-tap reset hides older shots (scores untouched)
    const a = A[s.club] || (A[s.club] = { all: [], bad: 0, rec: 0 }); a.all.push(s); if (s.bad) a.bad++; else if (s.lie === 'rough' || s.lie === 'bunker') a.rec++; });
  /* v56 dual stats. CLEAN = typical swing: no flagged misses, no recovery shots from rough / bunker, and automatic outlier filter (< 60 % or > 135 % of the typical carry = duffs, thins, punch-outs).
     TOTAL = every shot of that club, misses included, with the full left / right spread. */
  for (const k in A) { const a = A[k], cand = a.all.filter(s => !s.bad && s.lie !== 'rough' && s.lie !== 'bunker'), srt = (cand.length ? cand : a.all).map(s => s.m).sort((x, y) => x - y), typ = srt.length ? srt[Math.floor((srt.length - 1) / 2)] : 0;
    const clean = cand.filter(s => s.m >= 0.6 * typ && s.m <= 1.35 * typ); a.out = cand.length - clean.length;
    a.good = clean.map(s => s.m); a.lat = clean.filter(s => typeof s.lat === 'number').map(s => s.lat);
    a.avg = a.good.length ? mean(a.good) : null; a.latAvg = a.lat.length ? mean(a.lat) : null; a.latSd = sd(a.lat, a.latAvg);
    a.tm = a.all.map(s => s.m); a.tlat = a.all.filter(s => typeof s.lat === 'number').map(s => s.lat); a.tAvg = a.tm.length ? mean(a.tm) : null;
    a.tLatAvg = a.tlat.length ? mean(a.tlat) : null; a.tLatSd = sd(a.tlat, a.tLatAvg); delete a.all; } return A; }
/* shot dispersion: default shape (slight fade = +8 m driver -> +2 m wedges, linear in carry) + realistic 1-sigma widths; blended with learned lateral bias/spread once >= 3 clean shots */
const SHAPE_K = { draw: -1, straight: 0, slight: 1, fade: 1.9 };
function dispersion(club, carryM, L) { const f = Math.max(0, Math.min(1, (carryM - 70) / 165)), k = (SHAPE_K[S.shape] || 0) * HS(), defBias = k * (2 + 6 * f), t = Math.max(0, Math.min(1, (carryM - 150) / 60)), defSd = (0.035 + 0.025 * t) * carryM + 1, depSd = (0.060 - 0.022 * t) * carryM + 1;   // v13c: wedges/irons are longer than wide (carry spread > lateral), driver/woods wider than long
  const l = L && L[club], n = l ? l.tlat.length : 0; if (n < MIN_LEARN) return { bias: defBias, sd: defSd, depSd, n, learned: false };   // v56: the TRUE (total) left / right spread drives risk, never the flattering clean set
  const w = n / (n + 4), sdL = Math.max(l.tLatSd || 0, defSd * 0.5);
  return { bias: w * l.tLatAvg + (1 - w) * defBias, sd: Math.sqrt(w * sdL * sdL + (1 - w) * defSd * defSd), depSd, n, learned: true, w }; }
function bagClubs() { const L = S.learn ? learned() : {};
  return bag.filter(c => c.on && c.c > 0).map(c => { const l = L[c.n]; return l && l.good.length >= MIN_LEARN ? Object.assign({}, c, { c: l.avg * YD, learned: true }) : c; }).sort((a, b) => a.c - b.c); }
function pinPoints(h, B) { // front / mid / back (edges) along ball -> green centre line
  const gc = h.gc, dx = gc[0] - B[0], dy = gc[1] - B[1], L = hyp(dx, dy) || 1, d = [dx / L, dy / L], ring = h.gr[0], ts = [];
  for (let i = 0; i < ring.length - 1; i++) { const t = segInter(B, d, ring[i], ring[i + 1]); if (t != null) ts.push(t); }
  ts.sort((a, b) => a - b); let tf = L - 12, tb = L + 12; if (ts.length >= 2) { tf = ts[0]; tb = ts[ts.length - 1]; }
  const P = t => [B[0] + d[0] * t, B[1] + d[1] * t], depth = tb - tf, ins = depth > 14 ? 3 : depth * .2;
  return { front: P(tf), mid: gc, back: P(tb), frontPin: P(tf + ins), backPin: P(tb - ins), depth };
}
function hazPenalty(h, x, y, r) { // dispersion circle penalty at landing point
  let p = 0; const probes = [[0, 0]]; for (let k = 0; k < 8; k++) probes.push([Math.cos(k * Math.PI / 4) * r, Math.sin(k * Math.PI / 4) * r]);
  for (const z of hazAll(h)) { if (z.lidar && !z.nearGreen) continue; const base = z.kind === 'water' ? 50 : 7 * (z.w || 1); // v11: bunker penalty scales with LiDAR depth / steep green-facing lip
    for (const [a, b] of probes) if (inPoly(x + a, y + b, z.f.rings)) p += (a === 0 && b === 0 ? 4 : 1) * base; }
  return p; }
/* lie at a point from course polygons: bunker > green > fairway > rough */
function detectLand(x, y) { const h = curHole(), bk = new Set(h.n_bunker); h.haz.forEach(z => { if (z.kind === 'bunker') bk.add(C.features.bunker.indexOf(z.f)); });
  for (const i of bk) if (i >= 0 && inPoly(x, y, C.features.bunker[i].rings)) return 'bunker';
  if (inPoly(x, y, h.gr)) return 'green';
  for (const i of h.n_fairway) if (inPoly(x, y, C.features.fairway[i].rings)) return 'fairway';
  return 'rough'; }
function autoLie() { const p = st.cur; if (!p || !st.ball || st.ball.src === 'tee') return;
  if (st.lieMan && hyp(p.x - st.lieMan.x, p.y - st.lieMan.y) < 8) return; st.lieMan = null;
  const l = detectLand(p.x, p.y); st.lie = l === 'green' ? 'fairway' : l; }
function onFairway(h, x, y) { for (const i of h.n_fairway) if (inPoly(x, y, C.features.fairway[i].rings)) return true; return inPoly(x, y, h.gr); }

/* ---------- v13c: this hole's own corridor + steep-terrain awareness (Best Landing Zone) ---------- */
function ownership(h) { if (h._own) return h._own; const F = C.features, ownF = new Set(), samp = [];
  for (let s = 0; s <= h.len; s += 5) samp.push(atS(h.line, h.cum, s)); samp.push(h.line[h.line.length - 1]);
  F.fairway.forEach((f, i) => { if (samp.some(p => inPoly(p[0], p[1], f.rings)) || f.dens.some(p => project(h.line, h.cum, p[0], p[1]).d < 12)) ownF.add(i); });
  const gr = [], te = [], fa = [];
  F.green.forEach((f, i) => { if (i !== h.green) gr.push(f.rings); });
  F.tee.forEach(f => { if (!f.dens.some(p => hyp(p[0] - h.tee0[0], p[1] - h.tee0[1]) < 40 || hyp(p[0] - h.line[0][0], p[1] - h.line[0][1]) < 40)) te.push(f.rings); });
  F.fairway.forEach((f, i) => { if (!ownF.has(i)) fa.push(f.rings); });
  return h._own = { fair: [...ownF].map(i => F.fairway[i].rings), gr, te, fa }; }
const onOwnFairway = (h, x, y) => ownership(h).fair.some(r => inPoly(x, y, r)) || inPoly(x, y, h.gr);
/* heavy penalty (water/OB class) for landing on another hole's green / tee box / fairway */
function otherHolePen(h, x, y, r) { const o = ownership(h); let p = 0; const probes = [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]];
  for (const [a, b] of probes) { const w = a === 0 && b === 0 ? 1 : 0.5;
    if (o.gr.some(g => inPoly(x + a, y + b, g))) p += 80 * w; else if (o.te.some(g => inPoly(x + a, y + b, g))) p += 60 * w; else if (o.fa.some(g => inPoly(x + a, y + b, g))) p += 60 * w; }
  return p; }
/* corridor: off-corridor targets and shots flying over tall tree lines that belong to a neighbouring hole */
function neighbours(h) { return h._nb || (h._nb = HOLES.filter(o => o !== h && o.line.some(p => project(h.line, h.cum, p[0], p[1]).d < 80)));
}
function corridorPen(h, B, x, y, qd) { let p = qd > 18 ? (qd - 18) * 2.5 : 0;
  for (const o of neighbours(h)) { const dn = project(o.line, o.cum, x, y).d; if (dn < 30 && dn < qd + 8) p += 3 * (qd + 8 - dn); }   // closer to (or as close to) a neighbouring hole's line than to this hole's own line
  const T = treesFor(h), L = hyp(x - B[0], y - B[1]);
  if (T.length && L > 30) for (let s = 15; s < L - 10; s += 10) { const px = B[0] + (x - B[0]) * s / L, py = B[1] + (y - B[1]) * s / L; if (project(h.line, h.cum, px, py).d <= 35) continue;
    for (const z of T) if (z.h >= 10 && inZone(z, px, py)) { p += 4; break; } }
  return p; }
/* LiDAR side-slope / bank: for each side of the landing zone, the largest 15 m drop (down-bank) or rise within 25 m, plus the local slope. Degrades to 0 when there is no DEM. */
let STEEP = true;   // v13c: set false (via __caddie.setSteep) only by tests to compare against the no-bank scorer
function steepInfo(x, y, dr) { if (typeof DEM === 'undefined' || !DEM || !DEM.z) return { pen: 0, L: 0, R: 0, riseL: 0, riseR: 0, slope: 0 }; const rr = [dr[1], -dr[0]], o = {};
  for (const [k, s] of [['L', -1], ['R', 1]]) { const zz = [0, 5, 10, 15, 20, 25].map(d => getZ(x + s * rr[0] * d, y + s * rr[1] * d)); let dn = 0, up = 0;
    for (let a = 0; a <= 2; a++) { const d = zz[a] - zz[a + 3]; if (d > dn) dn = d; if (-d > up) up = -d; } o[k] = dn; o['rise' + k] = up; }
  const slope = hyp(sampleG(DEM.gx, x, y), sampleG(DEM.gy, x, y)) * 100, TH = 2.0;
  o.pen = 10 * (Math.max(0, o.L - TH) + Math.max(0, o.R - TH)) + 3 * (Math.max(0, o.riseL - TH) + Math.max(0, o.riseR - TH)) + 0.4 * Math.max(0, slope - 20); o.slope = slope; return o; }

function pr0(h, B) { let m = 1e9; for (const p of h.gr[0]) m = Math.min(m, hyp(p[0] - B[0], p[1] - B[1])); return inPoly(B[0], B[1], h.gr) ? 0 : m; }
/* ---------- green slope from lidar ---------- */
function bboxOf(ring) { let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; for (const p of ring) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); } return [x0, x1, y0, y1]; }
/* overall green tilt = mean of the Gaussian-smoothed, central-difference DEM gradient (dz/dx, dz/dy) over 1 m sample points inside the green polygon */
function greenSlope(h) { const [x0, x1, y0, y1] = bboxOf(h.gr[0]); let n = 0, gx = 0, gy = 0, mx = 0, my = 0;
  for (let x = x0; x <= x1; x += 1) for (let y = y0; y <= y1; y += 1) if (inPoly(x, y, h.gr)) { gx += sampleG(DEM.gx, x, y); gy += sampleG(DEM.gy, x, y); mx += x; my += y; n++; }
  if (n < 6) return null; gx /= n; gy /= n; mx /= n; my /= n; const g = hyp(gx, gy);
  return { gx, gy, pct: g * 100, fall: g > 1e-6 ? [-gx / g, -gy / g] : [0, 1], c: [mx, my], n }; }
/* local break vector at (x,y): gradient averaged over a 3x3 patch spaced 1 m (extra damping of 2 m LiDAR noise); fall = downhill unit vector */
function localFall(x, y) { let gx = 0, gy = 0; for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) { gx += sampleG(DEM.gx, x + a, y + b); gy += sampleG(DEM.gy, x + a, y + b); } gx /= 9; gy /= 9; const g = hyp(gx, gy);
  return { pct: g * 100, fall: g > 1e-7 ? [-gx / g, -gy / g] : [0, 1] }; }
/* ---------- v47: 0.5 m green micro-DEM (greens_hd.bin) ----------
   gzip stream -> "KGHD" u16 ver, u16 n, u32 json_len, JSON header, Int16 data (optionally 2-D delta coded). Loaded in the background per course; any failure
   leaves GHD null and every green keeps using dem.bin. Only Green View (tint, contours, chevrons, its break text) reads it; the caddie maths stay on dem.bin. */
let GHD = null;
const ghdUrl = cd => packUrl(cd, 'dem').replace(/dem\.bin(?=\?|$)/, 'greens_hd.bin');
const isKGHD = u8 => u8.length > 12 && u8[0] === 75 && u8[1] === 71 && u8[2] === 72 && u8[3] === 68;
function gridGrad(G) { const { nx, ny, z, cs } = G, gx = new Float32Array(nx * ny), gy = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const k = j * nx + i, il = i ? k - 1 : k, ir = i < nx - 1 ? k + 1 : k, jd = j ? k - nx : k, ju = j < ny - 1 ? k + nx : k;
    gx[k] = (z[ir] - z[il]) / (((ir - il) || 1) * cs); gy[k] = (z[ju] - z[jd]) / ((((ju - jd) / nx) || 1) * cs); }
  G.gx = gx; G.gy = gy; const blur = a => { const o = new Float32Array(a), t = new Float32Array(a.length), R = 2;   // 2 x 5-cell box passes (sigma ~1 m) for the tint and chevrons
    for (let p = 0; p < 2; p++) { for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { let s = 0, c = 0; for (let d = -R; d <= R; d++) { const ii = i + d; if (ii >= 0 && ii < nx) { s += o[j * nx + ii]; c++; } } t[j * nx + i] = s / c; }
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { let s = 0, c = 0; for (let d = -R; d <= R; d++) { const jj = j + d; if (jj >= 0 && jj < ny) { s += t[jj * nx + i]; c++; } } o[j * nx + i] = s / c; } } return o; };
  G.sx = blur(gx); G.sy = blur(gy); return G; }
function parseGHD(buf) { const u8 = new Uint8Array(buf); if (!isKGHD(u8)) throw new Error('bad magic'); const dv = new DataView(buf), jl = dv.getUint32(8, true), d0 = 12 + jl;
  const hd = JSON.parse(new TextDecoder().decode(u8.subarray(12, d0))), cs = +hd.cs || 0.5, sc = +hd.scale || 0.01, nd = (buf.byteLength - d0) >> 1, by = new Map(), delta = hd.encoding === 'delta2d';
  for (const g of hd.greens || []) { const nx = g.nx | 0, ny = g.ny | 0, N = nx * ny; if (!(nx > 2 && ny > 2) || g.off < 0 || g.off + N > nd) continue;
    const q = new Int32Array(N); for (let k = 0; k < N; k++) q[k] = dv.getInt16(d0 + 2 * (g.off + k), true);
    if (delta && g.enc !== 'raw') { for (let j = 0; j < ny; j++) for (let i = 1; i < nx; i++) q[j * nx + i] += q[j * nx + i - 1];      // prefix sum along each row, then down the columns
      for (let j = 1; j < ny; j++) for (let i = 0; i < nx; i++) q[j * nx + i] += q[(j - 1) * nx + i]; }
    const z = new Float32Array(N); for (let k = 0; k < N; k++) z[k] = g.base_m + q[k] * sc;
    by.set(g.i, gridGrad({ x0: g.x0, y0: g.y0, nx, ny, cs, z, hd: true })); }
  return { by, n: by.size, slug: hd.slug || '' }; }
async function loadGreensHD(cd, k) { let res = null;
  try { const r = await fetch(ghdUrl(cd)); if (!r.ok) throw new Error('HTTP ' + r.status); let buf = await r.arrayBuffer();
    if (!isKGHD(new Uint8Array(buf, 0, Math.min(16, buf.byteLength)))) { if (typeof DecompressionStream === 'undefined') throw new Error('no DecompressionStream');   // already inflated by Content-Encoding? use as is
      buf = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer(); }
    res = parseGHD(buf); if (!res.n) res = null; } catch (e) { res = null; }
  k.ghd = res; if (cd.id === CID) { GHD = res; if (res && st.greenView && !st.gx && !st.anim) update(); } }
/* Green View height grid: the HD grid for this green, else dem.bin resampled to 0.5 m and smoothed (3 x 5-cell box passes, sigma ~1.2 m like the HD build) */
function demGrid(h) { const [a0, a1, b0, b1] = bboxOf(h.gr[0]), cs = 0.5, x0 = Math.floor(a0) - 4, y0 = Math.floor(b0) - 4, nx = Math.ceil((a1 + 4 - x0) / cs) + 1, ny = Math.ceil((b1 + 4 - y0) / cs) + 1;
  let z = new Float32Array(nx * ny); for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) z[j * nx + i] = getZ(x0 + i * cs, y0 + j * cs);
  const t = new Float32Array(nx * ny), R = 2;
  for (let p = 0; p < 3; p++) { for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { let s = 0, c = 0; for (let d = -R; d <= R; d++) { const ii = i + d; if (ii >= 0 && ii < nx) { s += z[j * nx + ii]; c++; } } t[j * nx + i] = s / c; }
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { let s = 0, c = 0; for (let d = -R; d <= R; d++) { const jj = j + d; if (jj >= 0 && jj < ny) { s += t[jj * nx + i]; c++; } } z[j * nx + i] = s / c; } }
  return gridGrad({ x0, y0, nx, ny, cs, z, hd: false }); }
const gvGrid = h => (GHD && GHD.by.get(h.green)) || h._dg || (h._dg = demGrid(h));
function gridAt(G, a, x, y) { const fx = (x - G.x0) / G.cs, fy = (y - G.y0) / G.cs; if (fx < 0 || fy < 0 || fx > G.nx - 1 || fy > G.ny - 1) return NaN;
  const i0 = Math.min(G.nx - 2, fx | 0), j0 = Math.min(G.ny - 2, fy | 0), u = fx - i0, v = fy - j0, n = G.nx, k = j0 * n + i0;
  return (a[k] * (1 - u) + a[k + 1] * u) * (1 - v) + (a[k + n] * (1 - u) + a[k + n + 1] * u) * v; }
/* green tilt from the Green View grid: mean gradient over every grid sample inside the green (same shape as greenSlope) */
function gvSlope(h) { const G = gvGrid(h); if (h._gvs && h._gvs.G === G) return h._gvs.v; let n = 0, gx = 0, gy = 0, mx = 0, my = 0;
  for (let j = 0; j < G.ny; j++) for (let i = 0; i < G.nx; i++) { const x = G.x0 + i * G.cs, y = G.y0 + j * G.cs; if (!inPoly(x, y, h.gr)) continue; const k = j * G.nx + i; gx += G.gx[k]; gy += G.gy[k]; mx += x; my += y; n++; }
  let v = null; if (n >= 24) { gx /= n; gy /= n; const g = hyp(gx, gy); v = { gx, gy, pct: g * 100, fall: g > 1e-6 ? [-gx / g, -gy / g] : [0, 1], c: [mx / n, my / n], n, hd: G.hd }; }
  h._gvs = { G, v }; return v; }
const GREEN_T = 1.2; // % grade at which the caddie changes its landing advice
/* effective distance to the nearest hazard: real distance / avoidance weight, so a deep or steep-lipped greenside bunker "feels" closer than a shallow trap */
const distToHaz = (h, x, y) => { let m = 1e9; for (const z of hazAll(h)) { const w = z.kind === 'water' ? 1 : (z.w || 1); for (const p of z.f.dens) m = Math.min(m, hyp(p[0] - x, p[1] - y) / w); } return m; };

/* ---------- LiDAR bunker intelligence (v11): depth / lip of mapped bunkers + unmapped depression detection, all from the shipped dem.bin ---------- */
const pctl = (a, q) => { if (!a.length) return NaN; const v = a.slice().sort((x, y) => x - y), k = (v.length - 1) * q, i = Math.floor(k); return v[i] + (v[Math.min(v.length - 1, i + 1)] - v[i]) * (k - i); };
const inDEM = (x, y) => x >= DEM.x0 + DEM.cs && y >= DEM.y0 + DEM.cs && x <= DEM.x0 + (DEM.nx - 2) * DEM.cs && y <= DEM.y0 + (DEM.ny - 2) * DEM.cs;
const ringDist = (x, y, r) => { let m = 1e9; for (let i = 0; i < r.length - 1; i++) m = Math.min(m, segDist(x, y, r[i], r[i + 1])[0]); return m; };
const BUNKER_CLS = d => d < 0.6 ? 'Shallow' : d <= 1.2 ? 'Medium' : 'Deep';
const STEEP_LIP = 0.9; // m of rise across the green-facing face
/* floor = P10 of DEM inside the polygon, rim = P75 of DEM in a 2-4 m ring outside it. depth = max(0, rim - floor).
   Both are measured after removing the local planar trend fitted to the ring (otherwise a bunker on a hillside "looks deep" just because its uphill rim is higher).
   greenLipM = rise from just inside the green-facing edge to the top of the face (max over the next 3 m), median over a 5 m wide strip, also detrended. */
function fitPlane(P) { const n = P.length; let sx = 0, sy = 0, sz = 0; for (const p of P) { sx += p[0]; sy += p[1]; sz += p[2]; } const mx = sx / n, my = sy / n, mz = sz / n; let a = 0, b = 0, c = 0, d = 0, e = 0;
  for (const p of P) { const x = p[0] - mx, y = p[1] - my, z = p[2] - mz; a += x * x; b += x * y; c += y * y; d += x * z; e += y * z; } const det = a * c - b * b;
  const gx = Math.abs(det) > 1e-6 ? (d * c - b * e) / det : 0, gy = Math.abs(det) > 1e-6 ? (a * e - b * d) / det : 0, cl = v => Math.max(-0.35, Math.min(0.35, v)); // cap at ~19 degrees: lidar-noise guard
  return (x, y) => mz + cl(gx) * (x - mx) + cl(gy) * (y - my); }
function bunkerCore(f) { if (f._core) return f._core; const r = f.rings[0], [x0, x1, y0, y1] = bboxOf(r), ins = [], rim = [];
  for (let x = x0 - 4; x <= x1 + 4; x += 1) for (let y = y0 - 4; y <= y1 + 4; y += 1) { if (!inDEM(x, y)) continue;
    if (inPoly(x, y, f.rings)) ins.push([x, y, getZ(x, y)]); else { const d = ringDist(x, y, r); if (d >= 2 && d <= 4) rim.push([x, y, getZ(x, y)]); } }
  if (ins.length < 2) { const c = centroid(r); if (inDEM(c[0], c[1])) ins.push([c[0], c[1], getZ(c[0], c[1])]); }
  if (!ins.length || rim.length < 6) return f._core = { ok: false, depth: 0, cls: '', floor: NaN, rim: NaN };
  const pl = fitPlane(rim), floor = pctl(ins.map(q => q[2] - pl(q[0], q[1])), 0.10), top = pctl(rim.map(q => q[2] - pl(q[0], q[1])), 0.75), depth = Math.max(0, top - floor);
  return f._core = { ok: true, depth, cls: BUNKER_CLS(depth), floor, rim: top, pl }; }
function bunkerLip(f, gc, pl) { const r = f.rings[0], c = centroid(r), dx = gc[0] - c[0], dy = gc[1] - c[1], L = hyp(dx, dy); if (L < 3) return 0;
  const d = [dx / L, dy / L], pp = [d[1], -d[0]], [x0, x1, y0, y1] = bboxOf(r), R = hyp(x1 - x0, y1 - y0) + 2, rises = [], zr = (x, y) => getZ(x, y) - pl(x, y);
  for (let o = -2; o <= 2; o++) { const b = [c[0] + pp[0] * o, c[1] + pp[1] * o]; let te = -1; for (let t = 0; t <= R; t += 0.5) if (inPoly(b[0] + d[0] * t, b[1] + d[1] * t, f.rings)) te = t; if (te < 0) continue;
    const at = k => [b[0] + d[0] * (te + k), b[1] + d[1] * (te + k)], i0 = at(-1.5); if (!inDEM(i0[0], i0[1])) continue; let top = -1e9; for (const k of [1, 2, 3]) { const q = at(k); if (inDEM(q[0], q[1])) top = Math.max(top, zr(q[0], q[1])); }
    if (top > -1e8) rises.push(top - zr(i0[0], i0[1])); }
  return rises.length >= 2 ? Math.max(0, pctl(rises, 0.5)) : 0; }
function bunkerProfile(f, h) { const core = bunkerCore(f); if (!core.ok) return core; const m = f._lip || (f._lip = {}); if (m[h.ref] === undefined) m[h.ref] = bunkerLip(f, h.gc, core.pl);
  const lip = m[h.ref]; return { ok: true, depth: core.depth, cls: core.cls, floor: core.floor, rim: core.rim, lip, steep: lip >= STEEP_LIP }; }
function bunkerWeight(bi) { if (!bi || !bi.ok) return 1; let w = 0.6 + 0.9 * bi.depth + (bi.steep ? 0.35 : 0); if (bi.lidar) w *= 0.7; return Math.max(0.7, Math.min(2.4, w)); }
const bunkerTxt = (bi, lead = 'Bunker') => !bi || !bi.ok ? lead : lead + ' · ' + bi.depth.toFixed(1) + 'm deep' + (bi.steep ? ' · steep lip' : '');
const lidarTxt = bi => 'Possible bunker · ~' + bi.depth.toFixed(1) + 'm deep (unmapped)';

/* unmapped bunkers = compact LiDAR depressions: depression = box-mean(~11 m) - DEM, found near the green (<=40 m) and along the tee->green line (<=35 m) */
function ensureII() { if (DEM._ii) return DEM._ii; const nx = DEM.nx, ny = DEM.ny, w = nx + 1, I = new Float64Array(w * (ny + 1)), z = DEM.z;
  for (let j = 0; j < ny; j++) { let row = 0; for (let i = 0; i < nx; i++) { row += z[j * nx + i]; I[(j + 1) * w + i + 1] = I[j * w + i + 1] + row; } } return DEM._ii = I; }
const boxMean = (I, nx, ny, i, j, hw) => { const w = nx + 1, i0 = Math.max(0, i - hw), i1 = Math.min(nx - 1, i + hw), j0 = Math.max(0, j - hw), j1 = Math.min(ny - 1, j + hw);
  return (I[(j1 + 1) * w + i1 + 1] - I[j0 * w + i1 + 1] - I[(j1 + 1) * w + i0] + I[j0 * w + i0]) / ((i1 - i0 + 1) * (j1 - j0 + 1)); };
function hull(pts) { pts = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]); const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]), lo = [], up = [];
  for (const p of pts) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  lo.pop(); up.pop(); const o = lo.concat(up); o.push(o[0]); return o; }
function detectDepressions(h) { const D = DEM, cs = D.cs, nx = D.nx, ny = D.ny, hw = Math.max(2, Math.round(5.5 / cs - 0.5)), I = ensureII(), F = C.features, out = [];
  let [bx0, bx1, by0, by1] = bboxOf(h.line.concat([h.gc])); bx0 -= 40; bx1 += 40; by0 -= 40; by1 += 40;
  const i0 = Math.max(hw, Math.ceil((bx0 - D.x0) / cs)), i1 = Math.min(nx - 1 - hw, Math.floor((bx1 - D.x0) / cs)), j0 = Math.max(hw, Math.ceil((by0 - D.y0) / cs)), j1 = Math.min(ny - 1 - hw, Math.floor((by1 - D.y0) / cs));
  if (i1 <= i0 || j1 <= j0) return out; const gw = i1 - i0 + 1, gh = j1 - j0 + 1, dep = new Float32Array(gw * gh), ok = new Uint8Array(gw * gh);
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const x = D.x0 + i * cs, y = D.y0 + j * cs, k = (j - j0) * gw + (i - i0);
    if (hyp(x - h.tee[0], y - h.tee[1]) > 15 && (hyp(x - h.gc[0], y - h.gc[1]) <= 40 || project(h.line, h.cum, x, y).d <= 35)) { dep[k] = boxMean(I, nx, ny, i, j, hw) - D.z[j * nx + i]; ok[k] = dep[k] >= 0.35 ? 1 : 0; } }
  // knock out cells on / just around mapped greens, tees, water and bunkers (margin: raised platforms and bunker faces mimic dips)
  const kill = (f, margin) => { const bb = f.bb || (f.bb = bboxOf(f.rings[0])); if (bb[1] + margin < D.x0 + i0 * cs || bb[0] - margin > D.x0 + i1 * cs || bb[3] + margin < D.y0 + j0 * cs || bb[2] - margin > D.y0 + j1 * cs) return;
    const a0 = Math.max(i0, Math.floor((bb[0] - margin - D.x0) / cs)), a1 = Math.min(i1, Math.ceil((bb[1] + margin - D.x0) / cs)), b0 = Math.max(j0, Math.floor((bb[2] - margin - D.y0) / cs)), b1 = Math.min(j1, Math.ceil((bb[3] + margin - D.y0) / cs));
    for (let j = b0; j <= b1; j++) for (let i = a0; i <= a1; i++) { const k = (j - j0) * gw + (i - i0); if (!ok[k]) continue; const x = D.x0 + i * cs, y = D.y0 + j * cs; if (inPoly(x, y, f.rings) || ringDist(x, y, f.rings[0]) <= margin) ok[k] = 0; } };
  for (const f of F.green) kill(f, 3); for (const f of F.tee) kill(f, 3); for (const f of F.water) kill(f, 1.5); for (const f of F.bunker) kill(f, 2.5);
  const seen = new Uint8Array(gw * gh);
  for (let s = 0; s < ok.length; s++) { if (!ok[s] || seen[s]) continue; const q = [s], cells = []; seen[s] = 1;
    while (q.length) { const k = q.pop(); cells.push(k); const ci = k % gw, cj = (k - ci) / gw; for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) { const a = ci + di, b = cj + dj; if (a < 0 || b < 0 || a >= gw || b >= gh) continue; const n = b * gw + a; if (ok[n] && !seen[n]) { seen[n] = 1; q.push(n); } } }
    const area = cells.length * cs * cs; if (cells.length < 3 || area < 10 || area > 260) continue;
    let peak = 0, sum = 0, mx = 0, my = 0; for (const k of cells) { peak = Math.max(peak, dep[k]); sum += dep[k]; mx += k % gw; my += (k - k % gw) / gw; } if (peak < 0.45 || peak > 2.8 || sum / cells.length < 0.4) continue; mx /= cells.length; my /= cells.length; // a real bowl, not a one-cell spike
    let sxx = cs * cs / 12, syy = sxx, sxy = 0; for (const k of cells) { const a = ((k % gw) - mx) * cs, b = (((k - k % gw) / gw) - my) * cs; sxx += a * a / cells.length; syy += b * b / cells.length; sxy += a * b / cells.length; }
    const tr = sxx + syy, dt = Math.sqrt(Math.max(0, (sxx - syy) * (sxx - syy) / 4 + sxy * sxy)), l1 = tr / 2 + dt, l2 = Math.max(1e-6, tr / 2 - dt); if (Math.sqrt(l1 / l2) > 3 || 4 * Math.sqrt(l1) > 30) continue; // too long / thin: ditch, creek, swale
    const corners = []; for (const k of cells) { const x = D.x0 + (i0 + k % gw) * cs, y = D.y0 + (j0 + (k - k % gw) / gw) * cs, e = cs / 2; corners.push([x - e, y - e], [x + e, y - e], [x + e, y + e], [x - e, y + e]); }
    const ring = hull(corners), c = [D.x0 + (i0 + mx) * cs, D.y0 + (j0 + my) * cs];
    const nearGreen = hyp(c[0] - h.gc[0], c[1] - h.gc[1]) <= 45; if (!nearGreen && peak < 0.6) continue; // corridor dips need to be clearer (houses, tree-gap artefacts and swales make shallow ones unreliable)
    out.push({ ok: true, lidar: true, depth: peak, area, cls: BUNKER_CLS(peak), c, rings: [ring], dens: densify(ring, 3), nearGreen }); }
  out.sort((a, b) => b.depth * Math.sqrt(b.area) - a.depth * Math.sqrt(a.area)); return out.slice(0, 5); }
/* per-hole intel, computed once on first visit (a few ms) and cached on the hole object */
function intelFor(h) { if (h._intel) return h._intel; const t0 = performance.now(), F = C.features, seen = new Set(), list = [];
  for (const z of h.haz) if (z.kind === 'bunker') { z.bi = bunkerProfile(z.f, h); z.w = bunkerWeight(z.bi); }
  for (const i of h.n_bunker) { const f = F.bunker[i]; if (!seen.has(f)) { seen.add(f); list.push({ f, bi: bunkerProfile(f, h) }); } }
  let lid = []; try { lid = detectDepressions(h); } catch (e) { console.warn('depression scan failed', e); }
  const lz = lid.map(d => ({ kind: 'bunker', lidar: true, nearGreen: d.nearGreen, f: { rings: d.rings, dens: d.dens }, bi: d, w: bunkerWeight(d) }));
  h._hzL = h.haz.concat(lz); return h._intel = { bunkers: list, lid, lz, ms: performance.now() - t0 }; }
const hazAll = h => S.lidarBunkers && h._hzL ? h._hzL : h.haz;
const bunkerAt = (h, x, y) => { const it = intelFor(h); for (const b of it.bunkers) if (inPoly(x, y, b.f.rings)) return b; return null; };
const lidarAt = (h, x, y) => { const it = intelFor(h); for (const d of it.lid) if (inPoly(x, y, d.rings)) return d; return null; };
const edgeDist = (h, x, y) => { const r = h.gr[0]; let m = 1e9; for (let i = 0; i < r.length - 1; i++) m = Math.min(m, segDist(x, y, r[i], r[i + 1])[0]); return m; };
/* Best place to land, relative to the approach vector ball -> green centre.  Cached per hole + approach angle (3 degree buckets). */
function greenAdvice(h, B, gHD) { const g = gHD || h.slope; if (!g) return null; const CK = gHD ? '_advHD' : '_adv';   // v47: Green View passes the 0.5 m HD tilt; the caddie maths keep the dem.bin one
  let dx = h.gc[0] - B[0], dy = h.gc[1] - B[1], L = hyp(dx, dy); if (L < 12) { const p = atS(h.line, h.cum, Math.max(0, h.len - 45)); dx = h.gc[0] - p[0]; dy = h.gc[1] - p[1]; L = hyp(dx, dy) || 1; }
  const d = [dx / L, dy / L], r = [d[1], -d[0]], key = Math.round(Math.atan2(d[0], d[1]) * 60 / Math.PI); const pace = greenPace(); if (h[CK] && h[CK].key === key && h[CK].g === g && h[CK].pk === pace.k) return h[CK].v;
  const a = g.fall[0] * d[0] + g.fall[1] * d[1], l = g.fall[0] * r[0] + g.fall[1] * r[1];   // a>0 falls away from player (front-to-back); l>0 falls to the right
  const along = g.pct * a, lat = g.pct * l, aA = Math.abs(along), aL = Math.abs(lat), steep = g.pct >= GREEN_T;
  const useA = steep && (aA >= GREEN_T || aA >= aL), useL = steep && (aL >= GREEN_T || aL > aA);
  let amin = 1e9, amax = -1e9, lmin = 1e9, lmax = -1e9; for (const p of h.gr[0]) { const u = (p[0] - h.gc[0]) * d[0] + (p[1] - h.gc[1]) * d[1], v = (p[0] - h.gc[0]) * r[0] + (p[1] - h.gc[1]) * r[1]; amin = Math.min(amin, u); amax = Math.max(amax, u); lmin = Math.min(lmin, v); lmax = Math.max(lmax, v); }
  const depth = amax - amin; let at = 0, lt = 0, side = '', hazSide = '';
  if (useA) at = amin + (along > 0 ? 0.2 : 0.35) * depth;               // away: front edge so it releases on; toward: front / short of pin
  if (useL) { lt = (lat > 0 ? lmax : lmin) * 0.3; side = lat > 0 ? 'right' : 'left'; }     // low side (fall line points that way) = uphill putt into the break
  const P = (u, v) => [h.gc[0] + d[0] * u + r[0] * v, h.gc[1] + d[1] * u + r[1] * v];
  if (useL) { const pt = P(at, lt * 1.6), hd = Math.min(distToHaz(h, pt[0], pt[1]), distToHaz(h, P(at, lt)[0], P(at, lt)[1])); if (hd < 6) { lt = 0; hazSide = side; } }   // low-side edge sits next to a bunker/water: stay central
  const t = P(at, lt); let best = null;
  for (let u = amin; u <= amax; u += 1.5) for (let v = lmin; v <= lmax; v += 1.5) { const q = P(u, v); if (!inPoly(q[0], q[1], h.gr)) continue;
    const sc = -hyp(u - at, v - lt) - 3 * Math.max(0, 5 - distToHaz(h, q[0], q[1])) - 2 * Math.max(0, 3 - edgeDist(h, q[0], q[1])); if (!best || sc > best.sc) best = { sc, q }; }
  const pt = best ? best.q : t, away = useA && along > 0, toward = useA && along < 0;
  const pos = (toward ? 'front' : away ? 'front' : '') + (toward || away ? (side ? '-' : '') : '') + side || 'centre';
  const gr1 = v => v.toFixed(1) + '%', latLab = lat > 0 ? 'left to right' : 'right to left', alLab = along > 0 ? 'front to back' : 'back to front';
  let text, hint;
  if (!steep) { text = 'Flat green (' + gr1(g.pct) + ') · land centre'; hint = ''; }
  else if (toward) { text = 'Land ' + pos + ' · uphill putt (' + gr1(aA) + ' back to front' + ')' + (hazSide ? ' · hazard ' + hazSide + ', stay central' : useL ? '' : ' · don\'t go long'); hint = 'Land ' + pos + ' · uphill putt'; }
  else if (away) { const ro = Math.round((1 + aA * 1.5) * pace.mult); text = 'Slopes away (' + gr1(aA) + ') · land ' + pos + (side ? '' : ' edge') + ', will run out ~' + ro + ' m' + (useL ? ' (' + gr1(aL) + ' ' + latLab + ')' : '') + (hazSide ? ' · hazard ' + hazSide : ''); hint = 'Slopes away · land ' + pos; }
  else { text = 'Land ' + side + ' (low side) · uphill putt into the break (' + gr1(aL) + ' ' + latLab + ')' + (hazSide ? ' · hazard ' + hazSide + ', stay central' : ''); hint = 'Land ' + (hazSide ? 'centre' : side) + ' · uphill putt'; }
  if (useL && hazSide && !useA) text = 'Land centre · ' + hazSide + ' side has a hazard (' + gr1(aL) + ' ' + latLab + ')';
  const v = { pct: g.pct, along, lat, steep, text, hint, P: pt, fall: g.fall, away, toward, side, hazSide, r: 3 }; v.pace = pace.note; h[CK] = { key, g, pk: pace.k, v }; return v; }
/* ---------- v13: ball flight (launch / apex / descent by club) ---------- */
/* [name test, launch angle deg, lift coefficient]: a point-mass flight (drag + lift) is solved for the speed that gives the requested carry, so apex and descent come out realistic per club */
const FLIGHT = [[/^driver/i, 12.5, .17], [/wood|^[2-7]w$/i, 14, .21], [/hybrid|rescue/i, 15.5, .23], [/^[2-5] ?(iron|i)$/i, 17.5, .26], [/^[67] ?(iron|i)$/i, 21, .29], [/^[89] ?(iron|i)$/i, 27, .33], [/^(pw|pitch)/i, 31, .34]];
function flightFor(name) { for (const [re, la, cl] of FLIGHT) if (re.test(name)) return { la, cl };
  const m = /(\d{2})/.exec(name), loft = m ? +m[1] : /^lw|lob/i.test(name) ? 60 : /^sw|sand/i.test(name) ? 56 : /^(gw|aw|gap)/i.test(name) ? 52 : 48; return { la: Math.min(38, loft * 0.63), cl: .35 }; }
function simFlight(v, la, cl) { const m = .04593, A = Math.PI * .02135 * .02135, k = .5 * 1.19 * A / m, cd = .235, g = 9.81, th = la * Math.PI / 180, dt = .02;
  let x = 0, y = 0, vx = v * Math.cos(th), vy = v * Math.sin(th), apex = 0; const pts = [[0, 0]];
  for (let i = 0; i < 700; i++) { const sp = hyp(vx, vy), ax = -k * sp * (cd * vx + cl * vy), ay = -g - k * sp * (cd * vy - cl * vx); vx += ax * dt; vy += ay * dt;
    const nx = x + vx * dt, ny = y + vy * dt; if (ny <= 0 && vy < 0) { const t = y / ((y - ny) || 1); x = x + (nx - x) * t; pts.push([x, 0]); break; } x = nx; y = ny; apex = Math.max(apex, y); pts.push([x, y]); }
  return { carry: x, apex, pts, desc: Math.atan2(-vy, vx) * 180 / Math.PI }; }
const FL_CACHE = {};
function trajectory(club, carryM) { const f = flightFor(club || ''), key = club + '|' + Math.round(carryM); if (FL_CACHE[key]) return FL_CACHE[key];
  let lo = 8, hi = 95; for (let i = 0; i < 22; i++) { const mid = (lo + hi) / 2; if (simFlight(mid, f.la, f.cl).carry < carryM) lo = mid; else hi = mid; }
  const r = simFlight((lo + hi) / 2, f.la, f.cl); r.la = f.la; return FL_CACHE[key] = r; }
function ballH(tj, s) { const p = tj.pts; if (s <= 0 || s >= tj.carry) return 0; let i = 1; while (i < p.length - 1 && p[i][0] < s) i++; const a = p[i - 1], b = p[i]; return a[1] + (b[1] - a[1]) * (s - a[0]) / ((b[0] - a[0]) || 1); }

/* ---------- v13: LiDAR tree canopy (trees.json per course; 404 = no tree data = every tree feature is a silent no-op) ---------- */
let TREES = null;   // {zones:[{h, c, a, ring, rings, bb}]} for the current course, or null
function prepTrees(j) { if (!j || !Array.isArray(j.t) || !j.t.length) return null; const zones = [];
  for (const z of j.t) { const f = z[4]; if (!Array.isArray(f) || f.length < 6) continue; const ring = []; for (let i = 0; i + 1 < f.length; i += 2) ring.push([f[i], f[i + 1]]); ring.push(ring[0]);
    zones.push({ h: z[0], c: [z[1], z[2]], a: z[3], ring, rings: [ring], bb: bboxOf(ring) }); }
  return zones.length ? { zones, src: j.src } : null; }
function treeUrl(c) { const u = MAPS_REMOTE ? MAPS_ROOT + '/' + c.id + '/trees.json' : MAPS_ROOT + '/' + String(c.course || (c.id + '/course.json')).replace(/^data\//, '').replace(/course\.json$/, 'trees.json');
  return packRev(c) ? u + '?v=' + encodeURIComponent(packRev(c)) : u; }
async function loadTrees(cd, k) { try { const r = await fetch(treeUrl(cd)); if (!r.ok) throw new Error('HTTP ' + r.status); const j = await r.json(); k.trees = prepTrees(j); } catch (e) { k.trees = null; }
  if (cd.id === CID) { TREES = k.trees; HOLES.forEach(h => { delete h._tz; }); update(); } }
function treesFor(h) { if (!TREES) return []; if (h._tz) return h._tz;
  return h._tz = TREES.zones.filter(z => project(h.line, h.cum, z.c[0], z.c[1]).d < 52 + Math.sqrt(z.a / Math.PI)); }
const inZone = (z, x, y) => x >= z.bb[0] && x <= z.bb[1] && y >= z.bb[2] && y <= z.bb[3] && inRing(x, y, z.ring);
function treePen(h, x, y, r) { if (!TREES || !S.trees) return 0; let p = 0; const probes = [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]];
  for (const z of treesFor(h)) { if (z.h < 6) continue; for (const [a, b] of probes) if (inZone(z, x + a, y + b)) p += (a === 0 && b === 0 ? 6 : 1.5) * Math.min(2, z.h / 12); } return p; }
/* v56: blind-crest line of sight (eye ~1.6 m over the ball, terrain only) + plain-English miss side / bail-out for the landing area */
function missSide(h, P, d, sd) { const r = [d[1], -d[0]], TZ = treesFor(h), cost = (x, y) => { let c = hazPenalty(h, x, y, 0) / 9 + otherHolePen(h, x, y, 0); for (const z of TZ) if (z.h >= 8 && inZone(z, x, y)) { c += 12; break; } return c; };
  let l = 0, rt = 0; for (const m of [1, 1.7, 2.4]) { l += cost(P[0] - r[0] * m * sd, P[1] - r[1] * m * sd); rt += cost(P[0] + r[0] * m * sd, P[1] + r[1] * m * sd); }
  return rt - l >= 4 ? 'left' : l - rt >= 4 ? 'right' : ''; }
function blindCheck(B, L, d, dist, zB) { if (dist < 45) return null; const eye = zB + 1.6, tz = getZ(L[0], L[1]) + 1; let best = null;
  for (let s = 14; s <= dist - 8; s += 4) { const x = B[0] + d[0] * s, y = B[1] + d[1] * s, ex = getZ(x, y) - (eye + (tz - eye) * s / dist); if (ex > 0.5 && (!best || ex > best.ex)) best = { ex, s }; }
  return best ? { s: best.s, text: 'Blind over crest at ' + fmt(dU(best.s)) + ' ' + dUnit() + '.' } : null; }
/* Shot-line clearance: ball height (club trajectory + ball->target elevation trend) vs DSM-derived canopy top along the aim line, ball -> target */
function treeCheck(h, B, d, dist, zB, dz, club) { if (!TREES || !S.trees || dist < 25) return null; const T = treesFor(h); if (!T.length) return null; const tj = trajectory(club, dist);
  const probe = u => { const hits = []; let cur = null;
    for (let s = 8; s <= dist - 4; s += 2) { const x = B[0] + u[0] * s, y = B[1] + u[1] * s; let th = 0; for (const z of T) if (z.h > th && inZone(z, x, y)) th = z.h;
      if (th < 5) continue; const mar = zB + dz * s / dist + ballH(tj, s) - (getZ(x, y) + th);
      if (!cur || s - cur.last > 6) { cur = { s0: s, last: s, h: th, mar, sm: s }; hits.push(cur); } else { cur.last = s; if (th > cur.h) cur.h = th; if (mar < cur.mar) { cur.mar = mar; cur.sm = s; } } }
    return hits; };
  const hits = probe(d).filter(x => x.h >= 6); if (!hits.length) return null; const w = hits.reduce((a, b) => b.mar < a.mar ? b : a), u = dUnit(), at = fmt(dU(w.s0));
  const rot = o => { const a = Math.atan2(o, dist), c = Math.cos(a), sn = Math.sin(a); return [d[0] * c + d[1] * sn, -d[0] * sn + d[1] * c]; };   // o > 0 rotates the line to the right
  if (w.mar >= 0.5) return { kind: w.mar < 3 ? 'tight' : 'clear', h: w.h, s: w.s0, mar: w.mar, text: (w.mar < 3 ? 'Just clears ' : 'Clears ') + w.h + 'm trees at ' + at + u };
  let side = '';
  for (const o of [5, 8, 12, 16, 22, 30]) { const okR = probe(rot(o)).every(x => x.mar >= 1 || x.h < 6), okL = probe(rot(-o)).every(x => x.mar >= 1 || x.h < 6);
    if (okR || okL) { const Lp = o2 => { const v = rot(o2); return [B[0] + v[0] * dist, B[1] + v[1] * dist]; }; side = okR && okL ? (onFairway(h, ...Lp(o)) >= onFairway(h, ...Lp(-o)) ? 'right' : 'left') : okR ? 'right' : 'left'; break; } }
  return { kind: 'tough', h: w.h, s: w.s0, mar: w.mar, side, text: w.h + 'm trees at ' + at + u + '. Tough carry' + (side ? ', play ' + side : ', lay up') }; }

/* ---------- v13: tee accuracy: live-GPS tee snap + admin tee pins (client-side only, never edits course files) ---------- */
const TEE_COLOURS = [['black', 'Black', '#1f2937'], ['blue', 'Blue', '#3b82f6'], ['white', 'White', '#f8fafc'], ['yellow', 'Yellow', '#facc15'], ['red', 'Red', '#ef4444'], ['purple', 'Purple', '#a855f7']];
const STD_TEES = ['blue', 'white', 'yellow', 'red', 'purple'];
const teeCol = id => (TEE_COLOURS.find(t => t[0] === id) || [id, cap(id || 'mapped'), '#eab308']);
let TEEPINS = LS.get('teepins', {}), TEEGPS = LS.get('teegps', {});
const pinsOf = () => TEEPINS[CID] || {};
const TPREF_KEY = 'kaddify_tee_pref_v1';
let tPrefMem;
const teePref = () => { if (tPrefMem !== undefined) return tPrefMem; let v = ''; try { const r = localStorage.getItem(TPREF_KEY); if (r) { try { v = JSON.parse(r); } catch (e) { v = r; } } } catch (e) {}
  return (tPrefMem = typeof v === 'string' && STD_TEES.includes(v.toLowerCase()) ? v.toLowerCase() : ''); };
const setTeePref = c => { tPrefMem = STD_TEES.includes(c) ? c : ''; try { localStorage.setItem(TPREF_KEY, JSON.stringify(tPrefMem)); } catch (e) {} };
const SC = () => (C && C.scorecard) || null;                // v59: scorecard of the loaded course (C is swapped by loadCourse)
const scHole = h => { const sc = SC(); return sc && sc.holes ? sc.holes.find(x => +x.hole === +h.ref) || null : null; };
const padsOf = (h, col) => (h.tee_pads || []).filter(p => p.colour === col && p.c && p.c.length === 2).sort((a, b) => (b.conf || 0) - (a.conf || 0));
function colPin(h, col) { if (!col) return null; const u = (pinsOf()[h.ref] || {})[col]; if (u) return { p: u, src: 'pin' }; const m = (h.tee_pins || {})[col]; if (m) return { p: m, src: 'pin' };
  const pd = padsOf(h, col)[0]; return pd ? { p: pd.c, src: 'pad' } : null; }
let tcaKey = '', tcaVal = [];
function teeColoursAll() { const key = CID + '|' + HOLES.length + '|' + JSON.stringify(pinsOf()); if (key === tcaKey && HOLES === tcaHoles) return tcaVal; tcaKey = key; tcaHoles = HOLES; return (tcaVal = teeColoursCalc()); }
let tcaHoles = null;
function teeColoursCalc() { const set = new Set(), add = k => { k = String(k || '').toLowerCase(); if (k && k !== 'main' && STD_TEES.includes(k)) set.add(k); }, sc = SC();
  if (sc) { (sc.tees || []).forEach(add); (sc.holes || []).forEach(x => Object.keys(x.tees_m || {}).forEach(add)); }
  (HOLES || []).forEach(h => { Object.keys(h.tees_m || {}).forEach(add); Object.keys(h.tee_pins || {}).forEach(add); (h.tee_pads || []).forEach(p => add(p.colour)); });
  Object.keys(pinsOf()).forEach(n => Object.keys(pinsOf()[n]).forEach(add));
  return STD_TEES.filter(k => set.has(k)); }
const colHasPads = col => !!col && (HOLES || []).some(h => !!colPin(h, col));
const teeSel = () => { const b = S.teeBy[CID]; if (b != null && b !== '') return b; if (b === '') return ''; const p = teePref(); return p && teeColoursAll().includes(p) ? p : ''; };   // '' = the mapped tee
function scLen(h, col) { if (!col) return 0; const x = scHole(h), v = (x && x.tees_m && x.tees_m[col]) || (h.tees_m && h.tees_m[col]); return v > 0 ? Math.round(v) : 0; }
function scPar(h, col) { const x = scHole(h); let p = (x && x.par) || h.par; if (x && (col === 'red' || col === 'purple') && x.par_ladies && x.par_ladies !== x.par && Math.abs(x.par_ladies - x.par) <= 1 && x.par_ladies >= 3 && x.par_ladies <= 5) p = x.par_ladies; return p; }
const isAdmin = () => !!(window.KaddifyAuth && window.KaddifyAuth.profile && window.KaddifyAuth.profile.role === 'admin');
const gpsTeeOf = n => { const g = (TEEGPS[CID] || {})[n]; return g && Date.now() - g.t < 8 * 3600e3 ? g : null; };
function teeTarget(h) { const g = gpsTeeOf(h.ref); if (g) return { p: [g.x, g.y], src: 'gps' };
  const pin = colPin(h, teeSel()); return pin ? { p: pin.p, src: pin.src } : { p: h.tee0, src: 'map' }; }
function applyTee(h) { const t = teeTarget(h), q = [+t.p[0].toFixed(1), +t.p[1].toFixed(1)]; h.line[0] = q; h.tee = q; h.teeSrc = t.src;
  h.cum[0] = 0; for (let i = 1; i < h.line.length; i++) h.cum[i] = h.cum[i - 1] + hyp(h.line[i][0] - h.line[i - 1][0], h.line[i][1] - h.line[i - 1][1]); h.len = h.cum[h.cum.length - 1]; delete h._tz; }
function applyAllTees() { HOLES.forEach(applyTee); st.bgKey = ''; st.shadeKey = ''; if (st.ball && st.ball.src === 'tee' && HOLES.length) { const l = lieOf(S.hole); st.ball = l; } }
const dispLen = h => { const sl = scLen(h, teeSel()); if (sl && h.teeSrc !== 'gps') return sl; return h.teeSrc !== 'map' ? Math.round(h.len_m + (h.len - h.len0)) : h.len_m; };
const teesAvail = () => { const have = new Set(Object.keys(pinsOf()).flatMap(n => Object.keys(pinsOf()[n]))); HOLES.forEach(h => { Object.keys(h.tees_m || {}).forEach(k => have.add(k)); Object.keys(h.tee_pins || {}).forEach(k => have.add(k)); });
  teeColoursAll().forEach(k => have.add(k)); return TEE_COLOURS.filter(t => isAdmin() || have.has(t[0])); };
function teeEvent(type, n, col, p) { try { const ll = xy2ll(p[0], p[1]); window.dispatchEvent(new CustomEvent('kaddify:tee-override', { detail: { type, course: CID, hole: n, colour: col, x: p[0], y: p[1], lat: +ll[0].toFixed(7), lon: +ll[1].toFixed(7) } })); } catch (e) {} }
function saveTeePin(n, col, p) { p = [+p[0].toFixed(1), +p[1].toFixed(1)]; const c = TEEPINS[CID] || (TEEPINS[CID] = {}); (c[n] || (c[n] = {}))[col] = p; LS.set('teepins', TEEPINS); S.teeBy[CID] = col; if (STD_TEES.includes(col)) setTeePref(col); delete (TEEGPS[CID] || {})[n]; LS.set('teegps', TEEGPS); saveS(); applyAllTees(); teeEvent('pin', n, col, p); }
function clearTeePin(n, col) { const c = TEEPINS[CID]; if (c && c[n]) { delete c[n][col]; if (!Object.keys(c[n]).length) delete c[n]; LS.set('teepins', TEEPINS); applyAllTees(); } }
function teeExport() { const holes = []; Object.keys(pinsOf()).map(Number).sort((a, b) => a - b).forEach(n => { const pins = pinsOf()[n], ll = {}; Object.keys(pins).forEach(k => { const q = xy2ll(pins[k][0], pins[k][1]); ll[k] = [+q[0].toFixed(7), +q[1].toFixed(7)]; }); holes.push({ ref: +n, tee_pins: pins, tee_pins_ll: ll }); });
  return { schema: 'kaddify-tee-pins/1', course: CID, origin: [LAT0, LON0], note: 'Merge each holes[].tee_pins into the matching holes[] entry of course.json (local metres from meta.origin; colour -> [x, y]).', holes }; }
function teeFromGps() { const h = curHole(); if (hdOf(S.hole).shots.length) return toast('Shots already logged on this hole');
  const g = st.gps; if (!g || !st.gpsValid) return toast('No GPS fix yet – step onto the tee box and try again');
  if (g.acc > 25) return toast('GPS is rough (±' + Math.round(g.acc) + ' m) – wait for a better fix');
  const d = hyp(g.x - h.tee0[0], g.y - h.tee0[1]); if (d > 90) return toast('You are ' + fmt(dU(d)) + ' ' + dUnit() + ' from the mapped tee – walk to the tee box first');
  (TEEGPS[CID] || (TEEGPS[CID] = {}))[h.ref] = { x: +g.x.toFixed(1), y: +g.y.toFixed(1), t: Date.now(), acc: Math.round(g.acc) }; LS.set('teegps', TEEGPS);
  applyAllTees(); st.target = null; st.cur = curFromGps(); update(); toast('Tee set from your GPS · ' + fmt(dU(hyp(h.tee[0] - h.tee0[0], h.tee[1] - h.tee0[1]))) + ' ' + dUnit() + ' from the mapped tee'); }
function resetTee() { const h = curHole(); if (TEEGPS[CID]) delete TEEGPS[CID][h.ref]; LS.set('teegps', TEEGPS); applyAllTees(); st.cur = curFromGps(); update(); toast('Tee reset to the mapped tee'); }

/* ---------- v14: pro-caddie engine — expected-stroke cost of the whole dispersion oval (DECADE / Broadie style) ---------- */
const lerpT = (T, v) => { if (v <= T[0][0]) return T[0][1]; for (let i = 1; i < T.length; i++) if (v <= T[i][0]) { const a = T[i - 1], b = T[i]; return a[1] + (b[1] - a[1]) * (v - a[0]) / (b[0] - a[0]); } const e = T[T.length - 1]; return e[1] + 0.0045 * (v - e[0]); };
/* expected strokes to hole out from the fairway at N yards, and from a green at N metres (amateur-ish; Broadie-shaped). Only DIFFERENCES between candidate spots matter. */
const ES_FW = [[0, 1.6], [10, 2.2], [20, 2.4], [40, 2.6], [60, 2.7], [80, 2.75], [100, 2.8], [120, 2.85], [140, 2.91], [160, 2.98], [180, 3.08], [200, 3.19], [240, 3.45], [280, 3.7], [320, 3.9], [400, 4.2], [500, 4.6]];
const ES_GR = [[0, 1], [1, 1.15], [3, 1.5], [6, 1.8], [10, 1.95], [15, 2.1], [25, 2.3], [40, 2.5]];
const esFair = m => lerpT(ES_FW, m * YD), esGreen = m => lerpT(ES_GR, m);
const bbHit = (rings, x, y) => { const b = rings._bb || (rings._bb = bboxOf(rings[0])); return x >= b[0] && x <= b[1] && y >= b[2] && y <= b[3] && inPoly(x, y, rings); };
const bunkerCostOf = z => Math.max(0.5, Math.min(0.85, 0.3 + 0.25 * (z.w || 1)));   // deep / steep-lipped (LiDAR depth) bunkers cost more
/* stroke cost of finishing at (x,y): expected strokes from there + penalty / trouble. acc (optional) collects the probability-weighted parts. */
function sampleCost(h, x, y, dr, pin, w, acc) {
  const own = ownership(h), inG = bbHit(h.gr, x, y); let wat = 0, bun = 0, tre = 0, oth = 0, ste = 0;
  if (!inG) { for (const z of hazAll(h)) { if (z.lidar && !z.nearGreen) continue; if (!bbHit(z.f.rings, x, y)) continue; if (z.kind === 'water') { wat = 1; break; } bun = Math.max(bun, bunkerCostOf(z)); }
    if (TREES && S.trees) for (const z of treesFor(h)) if (z.h >= 6 && inZone(z, x, y)) tre = Math.max(tre, 0.2 + 0.1 * Math.min(2, z.h / 12));
    for (const g of own.gr) if (bbHit(g, x, y)) { oth = 0.9; break; } if (!oth) for (const g of own.te) if (bbHit(g, x, y)) { oth = 0.9; break; } if (!oth) for (const g of own.fa) if (bbHit(g, x, y)) { oth = 0.9; break; }
    if (STEEP && !wat && hyp(x - pin[0], y - pin[1]) > 45) ste = Math.min(0.35, 0.03 * steepInfo(x, y, dr).pen); }   // banks matter for landing zones, not for the natural slopes around a green
  const dp = hyp(x - pin[0], y - pin[1]); let es;
  if (inG) es = esGreen(dp); else { let rem = dp; if (dp > 40) { const q = project(h.line, h.cum, x, y); rem = Math.max(dp, h.len - q.s + q.d * 0.5); }
    let onF = false; for (const f of own.fair) if (bbHit(f, x, y)) { onF = true; break; } es = esFair(rem) + (wat || bun || onF ? 0 : 0.15); }
  if (acc) { acc.w += w * wat; acc.b += w * bun; acc.t += w * tre; acc.o += w * oth; acc.s += w * ste; }
  return es + wat + bun + tre + oth + ste; }
/* 17-point quadrature of the oval: centre + 8 at ~1 sigma + 8 at ~2.15 sigma (weights .2 / .48 / .32, variance ~0.98) */
const QS = (() => { const q = [[0, 0, 0.2]]; for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4; q.push([Math.cos(a), Math.sin(a), 0.06]); } for (let k = 0; k < 8; k++) { const a = (k + 0.5) * Math.PI / 4; q.push([2.15 * Math.cos(a), 2.15 * Math.sin(a), 0.04]); } return q; })();
function expCost(h, cx, cy, dr, sdL, sdD, roll, pin, acc) { const rr = [dr[1], -dr[0]]; let tot = 0; if (acc) { acc.w = acc.b = acc.t = acc.o = acc.s = 0; }
  for (const [a, b, w] of QS) tot += w * sampleCost(h, cx + dr[0] * (a * sdD + roll) + rr[0] * b * sdL, cy + dr[1] * (a * sdD + roll) + rr[1] * b * sdL, dr, pin, w, acc);
  return tot; }
const partsSum = p => p.w + p.b + p.t + p.o + p.s;
const partsWhy = (p, guard) => { const m = Math.max(p.w, p.b, p.t, p.s, p.o); return m === p.w ? (guard ? 'water guards green' : 'water ahead') : m === p.b ? (guard ? 'bunkers guard green' : 'bunkers ahead') : m === p.t ? (guard ? 'trees guard green' : 'trees ahead') : m === p.s ? 'steep bank ahead' : 'other hole in play'; };

/* ---------- v14: LiDAR ball-lie slope (6 m plane under the ball) ---------- */
function lieSlope(B, d) { if (typeof DEM === 'undefined' || !DEM || !DEM.z || !inDEM(B[0], B[1])) return null; const P = [];
  for (let a = -3; a <= 3; a++) for (let b = -3; b <= 3; b++) if (a * a + b * b <= 10) P.push([B[0] + a, B[1] + b, getZ(B[0] + a, B[1] + b)]);
  const f = fitPlane(P), z0 = f(B[0], B[1]), gx = f(B[0] + 1, B[1]) - z0, gy = f(B[0], B[1] + 1) - z0, r = [d[1], -d[0]], rad = 180 / Math.PI;
  return { along: Math.atan(gx * d[0] + gy * d[1]) * rad, cross: Math.atan(gx * r[0] + gy * r[1]) * rad };   // along > 0 = uphill toward the target; cross > 0 = ground rises to the right = ball ABOVE feet (right-hander)
}
const LIE_MIN_CROSS = 3.5, LIE_MIN_ALONG = 4, LIE_CAP = 8;

/* ---------- v14: green false fronts, tiers and backstops (LiDAR, conservative: silent on ordinary greens) ---------- */
function greenFeatures(h, B) { if (typeof DEM === 'undefined' || !DEM || !DEM.z) return null;
  let dx = h.gc[0] - B[0], dy = h.gc[1] - B[1], L = hyp(dx, dy); if (L < 12) { const p = atS(h.line, h.cum, Math.max(0, h.len - 45)); dx = h.gc[0] - p[0]; dy = h.gc[1] - p[1]; L = hyp(dx, dy) || 1; }
  const d = [dx / L, dy / L], key = Math.round(Math.atan2(d[0], d[1]) * 60 / Math.PI); if (h._gf && h._gf.key === key) return h._gf.v;
  const r = [d[1], -d[0]], ring = h.gr[0]; let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
  for (const p of ring) { const u = (p[0] - h.gc[0]) * d[0] + (p[1] - h.gc[1]) * d[1], v = (p[0] - h.gc[0]) * r[0] + (p[1] - h.gc[1]) * r[1]; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
  const depth = u1 - u0, N = Math.floor(depth) + 1, V = { ff: null, tier: null, back: null, depth }, XY = (u, v) => [h.gc[0] + d[0] * u + r[0] * v, h.gc[1] + d[1] * u + r[1] * v];
  if (depth >= 14 && depth <= 75) { const prof = [];
    for (let i = 0; i < N; i++) { const u = u0 + i; let s = 0, n = 0; for (let v = v0; v <= v1; v += 1) { const q = XY(u, v); if (inPoly(q[0], q[1], h.gr)) { s += getZ(q[0], q[1]); n++; } } prof.push(n >= 5 ? s / n : null); }
    if (prof.filter(v => v != null).length >= N * 0.85) { for (let i = 0; i < N; i++) if (prof[i] == null) { let a = i - 1, b = i + 1; while (a >= 0 && prof[a] == null) a--; while (b < N && prof[b] == null) b++; prof[i] = a >= 0 && b < N ? prof[a] + (prof[b] - prof[a]) * (i - a) / (b - a) : prof[a >= 0 ? a : b]; }
      const Ps = prof.map((_, i) => { let s = 0, n = 0; for (let k = -1; k <= 1; k++) if (prof[i + k] != null) { s += prof[i + k]; n++; } return s / n; });   // 3 m running mean on top of the width-wide average
      let ff = null;   // false front: the first 4-7 m of the green (from the player's side) rise >= 4 % (>= 0.25 m) toward the back, then it flattens or falls
      for (let Bl = 4; Bl <= 7; Bl++) { const i0 = 1, j0 = i0 + Bl, j1 = Math.min(N - 2, j0 + 9); if (j1 - j0 < 5) continue; const sB = (Ps[j0] - Ps[i0]) / Bl, sR = (Ps[j1] - Ps[j0]) / (j1 - j0), rel = Ps[j0] - Ps[i0];
        if (sB >= 0.04 && rel >= 0.3 && sR <= 0.5 * sB) { const sc = rel * (sB - sR); if (!ff || sc > ff.sc) ff = { sc, x: Bl, relief: rel, slope: sB }; } }
      V.ff = ff;
      let tr = null;   // tier: an 8 m span with >= 0.45 m of relief that is >= 2.2x steeper than the rest of the green (not just a tilted green)
      for (let i = 2; i + 8 <= N - 3; i++) { const s = (Ps[i + 8] - Ps[i]) / 8; if (!tr || Math.abs(s) > Math.abs(tr.s)) tr = { i, s }; }
      if (tr) { let so = 0, n = 0; for (let i = 0; i + 1 < N; i++) if (i + 1 <= tr.i || i >= tr.i + 8) { so += Ps[i + 1] - Ps[i]; n++; } const sOut = n >= 6 ? so / n : null, rel = tr.s * 8;
        if (sOut != null && Math.abs(tr.s) >= 0.055 && Math.abs(rel) >= 0.45 && Math.abs(tr.s) >= 2.2 * Math.max(Math.abs(sOut), 0.01) && (!ff || tr.i > ff.x + 3)) V.tier = { dz: rel, up: rel > 0 }; } }
    const zb = u => { let s = 0, n = 0; for (let v = v0 / 2; v <= v1 / 2; v += 1.5) { const q = XY(u, v); if (inDEM(q[0], q[1])) { s += getZ(q[0], q[1]); n++; } } return n ? s / n : null; };   // backstop: bank rising behind the back edge
    const zi = zb(u1 - 1), zo = zb(u1 + 9); if (zi != null && zo != null && zo - zi >= 1.5) V.back = { rise: zo - zi }; }
  h._gf = { key, v: V }; return V; }
const gfText = (g, withBack) => { if (!g) return ''; const t = [];
  if (g.ff) t.push('False front. Carry +' + fmt(dU(g.ff.x)) + dUnit() + ' past front');
  if (g.tier) t.push('Tiered green. Back ' + fmt(Math.abs(g.tier.dz), 1) + 'm ' + (g.tier.up ? 'higher, don\'t be short' : 'lower, don\'t go long'));
  if (withBack && g.back) t.push('Backstop behind green');
  return t.join(' · '); };

function compute() {
  const h = curHole(), B = [st.ball.x, st.ball.y], wind = windNow(); intelFor(h); const LRN = learned();
  const toVec = (wind.from + 180) * Math.PI / 180, wEff = wind.ms + (wind.gust > wind.ms ? 0.2 * (wind.gust - wind.ms) : 0), wv = [Math.sin(toVec) * wEff, Math.cos(toVec) * wEff]; // wind blows toward (+20% of the gust excess)
  const pp = pinPoints(h, B), pinPt = pp.mid;
  const cond = condNow(), air = airNow(), airF = airFrac(air), lie = st.lie || 'fairway', clubs = bagClubs().filter(k => k.n !== 'Driver' || st.ball.src === 'tee'), maxC = clubs.length ? clubs[clubs.length - 1].c : 0, zB = getZ(B[0], B[1]);
  const pr = project(h.line, h.cum, B[0], B[1]), remRoute = h.len - pr.s + pr.d * 0.5, direct = hyp(pinPt[0] - B[0], pinPt[1] - B[1]);
  // shot shape x crosswind: a left-to-right wind (+cross) amplifies a fade and holds a draw; a right-to-left wind holds a fade and amplifies a draw
  const shapeMul = cross => Math.max(.55, Math.min(1.6, 1 + 0.22 * (SHAPE_K[S.shape] || 0) * HS() * Math.sign(cross)));
  const driftOf = (d, Dm) => { // lateral drift (m, +right) for aim direction d over distance Dm
    const r = [d[1], -d[0]], lat = (wv[0] * r[0] + wv[1] * r[1]) * MPH; return lat * (Dm * YD) * 0.006 / YD * shapeMul(lat); };
  const headOf = d => -(wv[0] * d[0] + wv[1] * d[1]) * MPH;
  const clubFor = Dm => clubs.find(k => k.c >= Dm * YD - 2) || clubs[clubs.length - 1] || null;
  const dspFor = Dm => { const k = clubFor(Dm); return k ? dispersion(k.n, Math.min(Dm, k.c / YD), LRN) : dispersion('', Dm, null); };
  /* v14 DECADE scan: every candidate landing spot (angle x distance) is scored by the probability-weighted stroke cost of its whole dispersion oval (water/OB, deep bunkers, steep banks, trees, rough, other holes) + remaining distance.
     next=true (lay-ups from an approach distance): score = trouble at the landing oval + expected cost of the NEXT shot from there, so the lay-up distance is picked for the cheapest next shot, not a wedge number. */
  const nextShot = (x, y) => { const rem = hyp(h.gc[0] - x, h.gc[1] - y) || 1, dr = [(h.gc[0] - x) / rem, (h.gc[1] - y) / rem], dsp = dspFor(rem); return expCost(h, h.gc[0], h.gc[1], dr, dsp.sd, dsp.depSd, 0, h.gc, null); };
  const scan = (D, windLim, fks, aMax, next) => { const base = atS(h.line, h.cum, pr.s + D), baseB = Math.atan2(base[0] - B[0], base[1] - B[1]), dc = {}, acc = {}; let best = null; const byFk = {};
    const evalC = (fk, a) => { const th = baseB + a * Math.PI / 180, dr = [Math.sin(th), Math.cos(th)], rr = [dr[1], -dr[0]];
      const hd = headOf(dr), Dd = fk * (windLim ? D / Math.max(.75, Math.min(1.25, 1 + (hd >= 0 ? 0.01 : 0.005) * hd)) / Math.max(.9, Math.min(1.1, 1 + airF)) : D);   // headwind / cold air shortens what the longest club reaches
      if (next && Dd < 35) return;
      const dw = driftOf(dr, Dd), x = B[0] + dr[0] * Dd + rr[0] * dw, y = B[1] + dr[1] * Dd + rr[1] * dw, k5 = Math.round(Dd / 5), dsp = dc[k5] || (dc[k5] = dspFor(Dd)), cb = S.aimBias ? 0 : dsp.bias,
        q = project(h.line, h.cum, x, y, pr.s, pr.s + Dd * 1.25), roll = next ? 0 : rollFor(Dd, cond);
      let cost = expCost(h, x + rr[0] * cb, y + rr[1] * cb, dr, dsp.sd, dsp.depSd, roll, h.gc, acc); const parts = Object.assign({}, acc);
      if (next) cost = partsSum(parts) + nextShot(x, y);
      cost += 0.006 * corridorPen(h, B, x, y, q.d) + 0.004 * q.d + 0.0006 * Math.abs(a);                                                                                // this hole's corridor, neighbours' tree lines
      const c = { sc: -cost, x, y, fk, Dd, a, parts }; if (!best || c.sc > best.sc) best = c; if (!byFk[fk] || c.sc > byFk[fk].sc) byFk[fk] = c; };
    for (const fk of fks) for (let a = -aMax; a <= aMax; a += 1.5) evalC(fk, a);
    if (best) { const b0 = best; for (const da of [-1.2, -0.8, -0.4, 0.4, 0.8, 1.2]) evalC(b0.fk, b0.a + da); }   // fine pass around the winner (1.5 deg is ~6 m at 235 m)
    return { best, byFk }; };
  let mode, L, notes = [], strat = null, ap = null; const pinTap = !!(st.target && inPoly(st.target.x, st.target.y, h.gr));
  if (st.target) { mode = 'target'; L = [st.target.x, st.target.y]; }
  else if (direct * YD <= maxC * 1.02 && direct <= remRoute * 1.08 + 5) { mode = 'approach'; L = pinPt; }
  else { mode = 'tee';
    let D = maxC / YD, windLim = true; D = Math.max(30, Math.min(D, remRoute)); if (D >= remRoute) windLim = false;
    const tr_ = scan(D, windLim, [1, .93, .86, .79, .7, .6, .5], 22, false); L = [tr_.best.x, tr_.best.y];
    const full = tr_.byFk[1];   // v14 strategy cue: only when the longest advance has real trouble in its oval and a shorter spot is clearly cheaper
    if (tr_.best.fk <= (h.par >= 5 ? 0.86 : 0.79) && full && partsSum(full.parts) >= 0.1 && full.sc < tr_.best.sc - 0.03) strat = { kind: 'lay', text: 'Lay up to ' + fmt(dU(hyp(h.gc[0] - L[0], h.gc[1] - L[1]))) + dUnit() + '. ' + partsWhy(full.parts, false) }; }
  // v14 approach / tapped pin: DECADE aim = the point whose WHOLE oval costs the fewest strokes, staying >= 5 % of the approach distance inside the nearest green edge / hazard
  if (mode === 'approach' || (mode === 'target' && pinTap)) {
    const pin = mode === 'target' ? [st.target.x, st.target.y] : pinPt, dP = hyp(pin[0] - B[0], pin[1] - B[1]) || 1, dr0 = [(pin[0] - B[0]) / dP, (pin[1] - B[1]) / dP], rr0 = [dr0[1], -dr0[0]];
    const k0 = (st.club && clubs.find(k => k.n === st.club)) || clubFor(dP), dsp0 = k0 ? dispersion(k0.n, Math.min(dP, k0.c / YD), LRN) : dispersion('', dP, null), cb = S.aimBias ? 0 : dsp0.bias;
    const inset = 0.05 * dP, win = cond === 'wet' ? 6 : 12, acc = {}; let best = null;
    for (let a = -win; a <= win; a += 2) for (let b = -win; b <= win; b += 2) { const x = pin[0] + a, y = pin[1] + b, inG = bbHit(h.gr, x, y); if ((a || b) && !inG) continue;
      let cost = expCost(h, x + rr0[0] * cb, y + rr0[1] * cb, dr0, dsp0.sd, dsp0.depSd, 0, pin, acc) + (inG ? 0.25 * Math.max(0, inset - edgeDist(h, x, y)) : 0.5);
      if (!best || cost < best.cost) best = { cost, x, y, parts: Object.assign({}, acc) }; }
    ap = best;
    if (mode === 'approach' && dP > 150 && (h.par === 5 || (h.par === 4 && st.ball.src === 'tee'))) {   // par 5s and driveable par 4s only   // v14 go-for-it vs lay-up: compare expected strokes of the green attempt with the best lay-up (cheapest NEXT shot), lay up only when real trouble is inside the green-attempt oval
      const trg = partsSum(ap.parts) - ap.parts.o, lay = scan(Math.max(40, dP - 30), false, [.94, .86, .78, .7, .6, .5, .4], 14, true);
      if (lay.best && trg >= 0.12 && -lay.best.sc < ap.cost - 0.06) { mode = 'tee'; L = [lay.best.x, lay.best.y]; ap = null; strat = { kind: 'lay', text: 'Lay up to ' + fmt(dU(hyp(h.gc[0] - L[0], h.gc[1] - L[1]))) + dUnit() + '. ' + partsWhy(best.parts, true) }; }
      else if (trg < 0.08) strat = { kind: 'go', text: 'Green light. Clear landing zone' }; } }
  if (ap) { const ref = mode === 'target' ? [st.target.x, st.target.y] : pinPt, moved = hyp(ap.x - ref[0], ap.y - ref[1]); L = [ap.x, ap.y];
    if (mode === 'target') { if (moved >= 1.5) notes.push('Fat side: aim ' + fmt(dU(moved)) + ' ' + dUnit() + ' inside the pin'); } else if (moved > 0.5) notes.push('Aim shifted away from greenside hazard');
    if (cond === 'firm') { const k = 4, dd0 = hyp(L[0] - B[0], L[1] - B[1]) || 1, bd = [(B[0] - L[0]) / dd0, (B[1] - L[1]) / dd0], Ls = [L[0] + bd[0] * k, L[1] + bd[1] * k]; if (inPoly(Ls[0], Ls[1], h.gr)) { L = Ls; notes.push('Firm: land ' + fmt(dU(k)) + ' ' + dUnit() + ' short, releases to pin'); } }
    else if (cond === 'wet') notes.push('Wet: carry to the flag, little release'); }
  // aim point compensating crosswind + shot shape + (v14) the slope under the ball
  let dist = hyp(L[0] - B[0], L[1] - B[1]) || 1, d = [(L[0] - B[0]) / dist, (L[1] - B[1]) / dist];
  const greenside = pr0(h, B) < 45, onGreen = inPoly(B[0], B[1], h.gr);
  let bank = null; if (mode === 'tee') { const si = steepInfo(L[0], L[1], d), bl = si.L >= 2.5 || si.riseL >= 2.5 && si.riseL > si.L, br = si.R >= 2.5 || si.riseR >= 2.5 && si.riseR > si.R;   // steep bank / gully guarding a side of the landing zone
    if (bl || br) { const side = bl && br ? 'both' : br ? 'right' : 'left'; bank = { side, dropL: si.L, dropR: si.R, text: side === 'both' ? 'Steep banks both sides. Stay centre' : 'Steep bank ' + side + '. Aim ' + (side === 'right' ? 'left' : 'right') + '-centre' }; notes.push(bank.text); } }
  const distYd = dist * YD;
  /* v14 lie slope: plane fitted over ~6 m under the BALL (not on the tee box / green). Cross-slope shifts the start line (ball above feet pulls left, below pushes right); >= 4 deg up/downhill changes the distance. Flat lies: nothing at all. */
  let lieS = null; { const ls = st.ball.src !== 'tee' && !onGreen ? lieSlope(B, d) : null;
    if (ls) { const kn = clubFor(dist), lk = 0.18 + 0.009 * flightFor(st.club || (kn ? kn.n : '')).la, cs = Math.abs(ls.cross) >= LIE_MIN_CROSS ? Math.min(LIE_CAP, Math.abs(ls.cross)) * Math.sign(ls.cross) : 0, al = Math.abs(ls.along) >= LIE_MIN_ALONG ? Math.min(LIE_CAP, Math.abs(ls.along)) * Math.sign(ls.along) : 0;
      if (cs || al) { const lat = cs ? -Math.tan(lk * cs * Math.PI / 180) * dist : 0, pct = al > 0 ? 0.006 * al : al < 0 ? 0.0015 * al : 0;   // lat: + = ball finishes right of the line. uphill ~+3 % per 5 deg, downhill a little shorter + more run
        const both = cs && al, adjM = distYd * pct / YD, bits = [], abv = cs * HS() > 0;   // the ball curves the same way for both hands; only above / below the feet flips
        if (cs) bits.push((both ? (abv ? 'Above' : 'Below') + ' feet ' : 'Ball ' + (abv ? 'above' : 'below') + ' feet (') + Math.round(Math.abs(cs)) + (both ? '°. Aim ' : '°). Aim ') + (cs > 0 ? 'right' : 'left'));
        if (al) bits.push(both ? (al > 0 ? 'Uphill ' : 'Downhill ') + Math.round(Math.abs(al)) + '° ' + sg(dU(adjM)) + dUnit() : (al > 0 ? 'Uphill' : 'Downhill') + ' lie ' + Math.round(Math.abs(al)) + '°' + (al > 0 ? '. Plays ' + sg(dU(adjM)) + dUnit() : '. Flies low, runs out'));   // one line, never wider than the HUD note box
        lieS = { cross: cs, along: al, lat, pct, adj: distYd * pct, text: bits.join(' · '), k: lk }; } } }
  const lieLat = lieS ? lieS.lat : 0, drift = driftOf(d, dist), rv = [d[1], -d[0]], A = [L[0] - rv[0] * (drift + lieLat), L[1] - rv[1] * (drift + lieLat)];
  const bear = bearing(B, L);
  const head = -(wv[0] * d[0] + wv[1] * d[1]) * MPH, cross = (wv[0] * rv[0] + wv[1] * rv[1]) * MPH; // mph; head>0 = into wind; cross>0 = blowing to the right
  const dz = getZ(L[0], L[1]) - zB, slopeAdj = dz, windAdj = distYd * (head >= 0 ? 0.01 : 0.005) * head;
  const lieF = lie === 'rough' ? (cond === 'wet' ? 0.10 : 0.07) : lie === 'bunker' && !greenside ? 0.10 : 0, wetF = cond === 'wet' && mode !== 'tee' ? 0.02 : 0;
  const tempAdj = distYd * airF, lieAdj = distYd * lieF, condAdj = distYd * wetF, lieSlAdj = lieS ? lieS.adj : 0;
  if (lie === 'rough') notes.push('Rough: take one more club'); else if (lie === 'bunker') notes.push(greenside ? 'Greenside bunker: splash, commit through the sand' : 'Fairway bunker: +10%, clean strike, extra club');
  const crossAdj = distYd * 0.0015 * Math.abs(cross) + (Math.hypot(distYd, (drift + lieLat) * YD) - distYd);   // crosswind: slightly shorter carry (~0.15 %/mph) + the longer, drifted flight path
  const plays = distYd + slopeAdj + windAdj + crossAdj + tempAdj + lieAdj + condAdj + lieSlAdj;
  let roll = 0, rollWarn = ''; if (mode === 'tee') { roll = rollFor(dist, cond); if (roll > 0) { const e = [L[0] + d[0] * roll, L[1] + d[1] * roll], q = project(h.line, h.cum, e[0], e[1]);
    if (hazPenalty(h, e[0], e[1], 3) > 0) rollWarn = 'Firm: rollout (+' + fmt(dU(roll)) + ' ' + dUnit() + ') reaches a hazard'; else if (q.d > 32) rollWarn = 'Firm: rollout may run through the dogleg corner'; }
    notes.push(roll ? (roll > 0 ? 'Firm: +' : 'Wet: −') + fmt(Math.abs(dU(roll))) + ' ' + dUnit() + ' rollout' : ''); if (rollWarn) notes.push(rollWarn); }
  let rec = clubs.find(c => c.c >= plays - 2); let short = false; if (!rec && clubs.length) { rec = clubs[clubs.length - 1]; short = true; }
  if (rec && !short && rec.mn && rec.mn > plays + 2) { const lo = clubs.filter(c => c.c < rec.c && c.mx && c.mx >= plays - 2).pop(); if (lo) rec = lo; } // plays-like is below the chosen club's min carry but inside a shorter club's range: use the shorter club (v4b fix)
  // hazards near the shot line (carry / clear measured from ball)
  const hz = [], tgtEnd = [L[0] + d[0] * 20, L[1] + d[1] * 20];
  for (const z of hazAll(h)) { const pts = z.f.dens; let near = 1e9, far = 0, lat = 1e9;
    for (const p of pts) { const dd = hyp(p[0] - B[0], p[1] - B[1]); near = Math.min(near, dd); far = Math.max(far, dd); lat = Math.min(lat, segDist(p[0], p[1], B, tgtEnd)[0]); }
    if (lat > 28 || far < 4) continue; const c = centroid(z.f.rings[0]); const side = ((c[0] - B[0]) * d[1] - (c[1] - B[1]) * d[0]) > 0 ? 'R' : 'L';
    hz.push({ kind: z.kind, near, far, lat, side, inline: lat < 3, al: (c[0] - B[0]) * d[0] + (c[1] - B[1]) * d[1], bi: z.kind === 'bunker' ? z.bi : null, lidar: !!z.lidar }); }
  hz.sort((a, b) => a.near - b.near);
  /* v14 "never short": on an approach the club must carry the front edge + front trouble (front bunkers / water) + any false front with ~90 % confidence (longitudinal spread), unless the longer club would run through the back */
  const apprM = mode === 'approach' || (mode === 'target' && pinTap), gf = apprM || (mode === 'target' && hyp(B[0] - h.gc[0], B[1] - h.gc[1]) < 200) ? greenFeatures(h, B) : null; let ns = null;
  if (apprM && rec && !short && !onGreen && dist >= 40 && !st.club) {
    const tf = hyp(pp.front[0] - B[0], pp.front[1] - B[1]), tb = hyp(pp.back[0] - B[0], pp.back[1] - B[1]), adjPl = plays - distYd; let Rm = tf, why = 'front edge';
    for (const z of hz) if (z.al < tf - 1 && z.far > tf - 40 && z.lat < 7 && z.near < tf) { const need = Math.min(z.far, tf + 4) + 1.5; if (need > Rm) { Rm = need; why = z.kind === 'water' ? 'front water' : 'front bunker'; } }
    if (gf && gf.ff) { Rm += gf.ff.x; why = 'false front'; }
    const Rp = Rm * YD + adjPl, Bp = tb * YD + adjPl + (gf && gf.back ? 5 * YD : 0), i0 = clubs.indexOf(rec); let pick = null;
    for (let i = i0; i < clubs.length && i <= i0 + 2; i++) { const k = clubs[i], dm = dispersion(k.n, Math.min(dist, k.c / YD), LRN).depSd;
      if (k.c - (why === 'front edge' ? 1.0 : 1.2816) * dm * YD >= Rp) { pick = k; break; } /* ~84 % to clear a plain front edge, ~90 % to clear front trouble / a false front */ const nx = clubs[i + 1]; if (!nx || nx.c > Bp) break; }
    if (pick && pick !== rec) { ns = { from: rec.n, to: pick.n, why, text: 'Club up to ' + abbr(pick.n) + '. Carry ' + why }; rec = pick; }
    else if (gf && gf.ff) ns = { ff: true, text: gfText({ ff: gf.ff }) }; }
  /* v56 silent risk coaching (tee shots only, once per shot, no mid-round nagging). Uses the TRUE left / right spread (Total set):
     tight hole (trouble inside the spread) -> club down to the tighter club; one side open -> shift the aim away from the trouble. A tighter driver spread lowers the risk score, so the driver comes back by itself. */
  let risk = null, riskShift = 0;
  if (mode === 'tee' && rec && !short && !st.club && dist >= 60) { const TZ = treesFor(h);
    const costAt = (x, y) => { let c = hazPenalty(h, x, y, 0) / 9 + otherHolePen(h, x, y, 0); if (TZ.length) for (const z of TZ) if (z.h >= 8 && inZone(z, x, y)) { c += 12; break; } return c; };
    const riskOf = k => { const dm = Math.min(dist, k.c / YD), ds = dispersion(k.n, dm, LRN), P = [B[0] + d[0] * dm, B[1] + d[1] * dm], W_ = [[-2, .1], [-1, .25], [0, .3], [1, .25], [2, .1]]; let t = 0, lt = 0, rt = 0;
      for (const [m, w] of W_) { const u = ds.bias + m * ds.sd, c = w * costAt(P[0] + rv[0] * u, P[1] + rv[1] * u); t += c; if (m < 0) lt += c; else if (m > 0) rt += c; }
      return { t, lt, rt, sd: ds.sd }; };
    const r0 = riskOf(rec), i0 = clubs.indexOf(rec);
    if (r0.t >= 6 && i0 > 0) { for (let i = i0 - 1; i >= 0 && i >= i0 - 2; i--) { const k = clubs[i]; if (k.c / YD < dist * 0.6) break; const r1 = riskOf(k);
        if (r1.t <= r0.t * 0.4) { risk = { kind: 'club', from: rec.n, to: k.n, shift: 0, save: Math.max(0.05, Math.min(0.6, (r0.t - r1.t) / 40)), text: 'Tight hole. ' + abbr(k.n) + ' keeps it in play' }; rec = k; break; } } }
    const r2 = riskOf(rec); if (!risk || risk.kind === 'club') { const a = r2.lt, b2 = r2.rt;
      if ((a >= 3 && b2 < 1) || (b2 >= 3 && a < 1)) { riskShift = Math.min(8, Math.max(2, 0.8 * r2.sd)) * (b2 > a ? 1 : -1); const sv = Math.max(0.05, Math.min(0.4, Math.max(a, b2) / 40));   // + = aim left (trouble right)
        if (risk) { risk.shift = riskShift; risk.text += '. Aim ' + (riskShift > 0 ? 'left' : 'right'); risk.save += sv; } else risk = { kind: 'aim', shift: riskShift, save: sv, text: (b2 > a ? 'Trouble right. Aim ' : 'Trouble left. Aim ') + (riskShift > 0 ? 'left' : 'right') + ' of the line' }; } } }
  const clubSel = (st.club && (clubs.find(k => k.n === st.club) || bag.find(k => k.n === st.club))) || rec, dsp = clubSel ? dispersion(clubSel.n, Math.min(dist, clubSel.c / YD), LRN) : dispersion('', dist, null);
  const biasAim = (S.aimBias ? dsp.bias : 0) + riskShift, A2 = [A[0] - rv[0] * biasAim, A[1] - rv[1] * biasAim];   // start line: aim opposite the curve (fade -> aim left)
  const av = S.aimBias || riskShift ? A2 : A, al = hyp(av[0] - B[0], av[1] - B[1]) || 1, tree = treeCheck(h, B, [(av[0] - B[0]) / al, (av[1] - B[1]) / al], dist, zB, dz, clubSel ? clubSel.n : '');
  const blind = !onGreen && mode !== 'putt' ? blindCheck(B, L, d, dist, zB) : null, missS = !onGreen && dist >= 40 ? missSide(h, [B[0] + d[0] * Math.min(dist, (clubSel ? clubSel.c / YD : dist)), B[1] + d[1] * Math.min(dist, (clubSel ? clubSel.c / YD : dist))], d, dsp.sd) : '';
  const gadv = h.slope ? greenAdvice(h, B) : null, tip = gadv && gadv.steep && hyp(B[0] - h.gc[0], B[1] - h.gc[1]) <= 140 && pr0(h, B) > 8 ? gadv : null;
  st.calc = { mode, B, L, A, A2, dsp, biasAim, gadv, d, dist, distYd, dz, head, cross, windAdj, slopeAdj, tempAdj, lieAdj, condAdj, cond, lie, air, roll, rollWarn, greenside, tip, plays, rec, short, bear, drift, driftYd: drift * YD, crossAdj, tree, bank, shapeMul: shapeMul(cross), pp, pinPt, hz, wind, notes: notes.filter(Boolean), zB, remRoute, clubs, lieS, lieLat, lieSlAdj, aimShift: drift + lieLat, ns, risk, blind, miss: missS, gf, strat, pinTap, ap: ap && { cost: ap.cost, parts: ap.parts } };
}

/* ---------- v51: Full-Course Overview ("Course" map view) ----------
   One tap shows the whole course, north-up, on the already-loaded aerial mosaic: every hole numbered, tee-to-green routing,
   the current hole highlighted, the next tee marked, and the live GPS dot. Tap any number to open that hole. */
const CO = { hits: [], pulse: 0, savedUV: null, cid: '' };
const CO_FRAME = { toUV: (x, y) => [x, y], toXY: (u, v) => [u, v] };   // north-up frame
function coBounds() { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; const add = p => { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); };
  for (const h of HOLES) { for (const p of h.line) add(p); if (h.gr) for (const p of h.gr[0]) add(p); if (h.tee) add(h.tee); }
  return x0 > x1 ? null : [x0, y0, x1, y1]; }
function coFit() { const b = coBounds() || [-500, -500, 500, 500], pad = 34; const u0 = b[0] - pad, u1 = b[2] + pad, v0 = b[1] - pad, v1 = b[3] + pad;
  const side = 16, sc = Math.min((W - 2 * side) / (u1 - u0), (H - TOPPAD() - BOTPAD()) / (v1 - v0)), base = { sc, cu: (u0 + u1) / 2, cv: (v0 + v1) / 2 }, z = st.uv || resetUV();
  view = { sc: sc * z.z, cu: base.cu + z.du, cv: base.cv + z.dv, f: CO_FRAME, yc: YC(), base }; }
const coPtAt = (h, s) => { const L = h.line; for (let i = 1; i < L.length; i++) if (h.cum[i] >= s || i === L.length - 1) { const t = Math.max(0, Math.min(1, (s - h.cum[i - 1]) / ((h.cum[i] - h.cum[i - 1]) || 1))); return [L[i - 1][0] + (L[i][0] - L[i - 1][0]) * t, L[i - 1][1] + (L[i][1] - L[i - 1][1]) * t]; } return L[0]; };
const coMid = h => coPtAt(h, h.cum[h.cum.length - 1] / 2);
function coSyncBtn() { const b = $('btn-course'); if (!b) return; const on = !!st.courseView;
  b.hidden = !on;
  const rb = $('resetview'); b.classList.toggle('below-reset', !!rb && !rb.hidden && !on); b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.setAttribute('aria-label', 'Back to hole ' + S.hole); b.querySelector('.btxt').textContent = 'Back to hole';
  const hint = $('cohint'); if (hint) hint.hidden = !on; $('mapwrap').classList.toggle('co', on); }
function coLeave() { if (!st.courseView) return; st.courseView = false; cancelAnimationFrame(CO.pulse); CO.pulse = 0;
  st.uv = CO.savedUV ? Object.assign({}, CO.savedUV) : { z: 1, du: 0, dv: 0 }; CO.savedUV = null; st.bgKey = ''; }
function setCourseView(on) { on = !!on; if (on === !!st.courseView) return; if (on && (!h_ok() || !W)) return;
  if (G.on) gxEnd();
  if (on) { if (st.greenView) setGreenView(false); CO.savedUV = st.uv ? Object.assign({}, st.uv) : null; CO.cid = CID; st.courseView = true; resetUV(); st.bgKey = ''; }
  else coLeave();
  computeView(); draw(); renderResetBtn(); }
function coTap(cx, cy) { const r = $('mapwrap').getBoundingClientRect(), px = cx - r.left, py = cy - r.top; let best = null, bd = 1e9;
  for (const q of CO.hits) { const d = hyp(q.x - px, q.y - py); if (d < bd) { bd = d; best = q; } }
  if (best && bd <= Math.max(26, best.r + 12)) { const n = best.n; coLeave(); if (n !== S.hole) setHole(n); else update(); } }
function coBackdrop(g, RS) { const M = MOS; if (!M.cv || !M.n) return;
  if (!M.blur) { mosDraw(g, RS, null, true); }   // builds M.blur
  const src = M.blur || M.cv, xf = mosXform(RS, null), sx = M.cv.width / src.width, sy = M.cv.height / src.height;
  const A = xf[0] * sx, B = xf[1] * sx, Cc = xf[2] * sy, D = xf[3] * sy, det = Math.abs(A * D - B * Cc) || 1e-9;
  const kx = Math.hypot(A, B) * src.width, ky = Math.hypot(Cc, D) * src.height;   // mosaic size on the canvas, device px
  const bw = g.canvas.width, bh = g.canvas.height, k = Math.max(1, (bw * 1.05) / (kx || 1), (bh * 1.05) / (ky || 1)) * 1.6;   // zoom out enough to cover the screen
  const cx = xf[4] + (A * src.width + Cc * src.height) / 2, cy = xf[5] + (B * src.width + D * src.height) / 2;
  g.save(); g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'medium';
  g.setTransform(A * k, B * k, Cc * k, D * k, cx - k * (A * src.width + Cc * src.height) / 2, cy - k * (B * src.width + D * src.height) / 2);
  g.drawImage(src, 0, 0); g.setTransform(1, 0, 0, 1, 0, 0); g.fillStyle = 'rgba(8,12,16,.5)'; g.fillRect(0, 0, bw, bh); g.restore(); }
function drawCourseOverview() {
  if (CO.cid !== CID) { coLeave(); draw(); return; }
  const NH = HOLES.length, cur = S.hole, nxt = (S.hole % NH) + 1, R = 14, FONT = '-apple-system,BlinkMacSystemFont,"SF Pro Text",Helvetica,sans-serif';
  ctx.save(); ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.fillStyle = 'rgba(8,12,16,.22)'; ctx.fillRect(0, 0, W, H);   // light veil so lines and numbers read over bright fairways and dark trees alike
  for (const h of HOLES) { if (!h.gr) continue; polyPath(ctx, h.gr); ctx.fillStyle = h.ref === cur ? 'rgba(52,211,153,.55)' : 'rgba(255,255,255,.22)'; ctx.fill(); ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.stroke(); }
  const route = h => { ctx.beginPath(); h.line.forEach((p, i) => { const [x, y] = xy2s(p[0], p[1]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); };
  const arrow = (h, col) => { const L = h.cum[h.cum.length - 1]; if (L < 40) return; const a = coPtAt(h, L * 0.78), b = coPtAt(h, Math.min(L - 6, L * 0.78 + 14)), [ax, ay] = xy2s(a[0], a[1]), [bx, by] = xy2s(b[0], b[1]);
    const an = Math.atan2(by - ay, bx - ax), s = 6; ctx.save(); ctx.translate(bx, by); ctx.rotate(an); ctx.beginPath(); ctx.moveTo(s, 0); ctx.lineTo(-s * .7, s * .75); ctx.lineTo(-s * .7, -s * .75); ctx.closePath();
    ctx.lineWidth = 2.2; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.stroke(); ctx.fillStyle = col; ctx.fill(); ctx.restore(); };
  for (const h of HOLES) { if (h.ref === cur) continue; route(h); ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(0,0,0,.45)'; ctx.stroke(); ctx.lineWidth = 1.8; ctx.strokeStyle = 'rgba(255,255,255,.82)'; ctx.stroke(); arrow(h, 'rgba(255,255,255,.95)'); }
  { const h = curHole(); if (h) { route(h); ctx.lineWidth = 7; ctx.strokeStyle = 'rgba(0,0,0,.5)'; ctx.stroke(); ctx.lineWidth = 3.6; ctx.strokeStyle = '#34d399'; ctx.stroke(); arrow(h, '#34d399');
      const [tx, ty] = xy2s(h.tee[0], h.tee[1]); ctx.beginPath(); ctx.arc(tx, ty, 4.5, 0, 7); ctx.fillStyle = '#34d399'; ctx.fill(); ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke(); } }
  let nextTeeScr = null;
  if (NH > 1 && gpsSure() && (hdOf(cur).done || nextTeeOk(st.gps.x, st.gps.y))) { const h = HOLES[nxt - 1]; if (h && h.ref !== cur && teeVerified(h)) { const [tx, ty] = xy2s(h.tee[0], h.tee[1]); nextTeeScr = [tx, ty]; ctx.beginPath(); ctx.arc(tx, ty, 9, 0, 7); ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(0,0,0,.5)'; ctx.stroke(); ctx.lineWidth = 2.4; ctx.strokeStyle = '#f5c542'; ctx.stroke(); } }
  // numbered badges at each hole midpoint, pushed apart when they overlap, kept on screen and clear of the map controls
  const B = HOLES.map(h => { const m = coMid(h), [x, y] = xy2s(m[0], m[1]); return { n: h.ref, x, y, ox: x, oy: y }; });
  const avoid = ovRects().filter(r => r[4] !== 'lcol' && r[4] !== 'notes');
  const sep = 2 * R + 5, x0 = R + 6, x1 = W - R - 6, y0 = R + 6, y1 = H - BOTPAD() + 10;
  for (let it = 0; it < 80; it++) { let moved = false;
    for (let i = 0; i < B.length; i++) for (let j = i + 1; j < B.length; j++) { const a = B[i], b = B[j]; let dx = b.x - a.x, dy = b.y - a.y, d = hyp(dx, dy);
      if (d < sep) { if (d < 0.01) { dx = (i % 2) ? 1 : -1; dy = 0.3; d = hyp(dx, dy); } const p = (sep - d) / 2 / d; a.x -= dx * p; a.y -= dy * p; b.x += dx * p; b.y += dy * p; moved = true; } }
    for (const b of B) { for (const r of avoid) { if (b.x + R > r[0] - 3 && b.x - R < r[2] + 3 && b.y + R > r[1] - 3 && b.y - R < r[3] + 3) {
          const dl = b.x + R - (r[0] - 3), dr = (r[2] + 3) - (b.x - R), dt = b.y + R - (r[1] - 3), db = (r[3] + 3) - (b.y - R), m = Math.min(dl, dr, dt, db);
          if (m === db) b.y += db; else if (m === dt) b.y -= dt; else if (m === dl) b.x -= dl; else b.x += dr; moved = true; } }
      const cx = Math.max(x0, Math.min(x1, b.x)), cy = Math.max(y0, Math.min(y1, b.y)); if (cx !== b.x || cy !== b.y) { b.x = cx; b.y = cy; } }
    if (!moved) break; }
  for (const b of B) if (hyp(b.x - b.ox, b.y - b.oy) > R + 3) { ctx.beginPath(); ctx.moveTo(b.ox, b.oy); ctx.lineTo(b.x, b.y); ctx.lineWidth = 1.2; ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.stroke(); }
  const order = B.slice().sort((a, b) => (a.n === cur) - (b.n === cur));
  for (const b of order) { const isC = b.n === cur;
    ctx.beginPath(); ctx.arc(b.x, b.y, R + 1.5, 0, 7); ctx.fillStyle = 'rgba(0,0,0,.28)'; ctx.fill();   // soft shadow
    ctx.beginPath(); ctx.arc(b.x, b.y, isC ? R + 1 : R, 0, 7); ctx.fillStyle = isC ? '#10b981' : 'rgba(12,17,22,.92)'; ctx.fill();
    ctx.lineWidth = isC ? 2.6 : 1.6; ctx.strokeStyle = isC ? '#f5c542' : 'rgba(255,255,255,.88)'; ctx.stroke();
    ctx.font = '800 ' + (b.n >= 10 ? 14 : 15) + 'px ' + FONT; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = '#fff'; ctx.fillText(String(b.n), b.x, b.y + .5); }
  if (nextTeeScr) { const t = 'Next tee'; ctx.font = '700 11.5px ' + FONT; const w = ctx.measureText(t).width + 12;
    let lx = nextTeeScr[0], ly = nextTeeScr[1] - 21; lx = Math.max(w / 2 + 4, Math.min(W - w / 2 - 4, lx));
    const hit = (x, y) => B.some(b => Math.abs(b.x - x) < w / 2 + R + 2 && Math.abs(b.y - y) < 9 + R + 2) || avoid.some(r => x + w / 2 > r[0] && x - w / 2 < r[2] && y + 9 > r[1] && y - 9 < r[3]);
    if (hit(lx, ly)) ly = nextTeeScr[1] + 21;
    if (!hit(lx, ly) && ly > 10 && ly < H - 10) { ctx.beginPath(); ctx.roundRect ? ctx.roundRect(lx - w / 2, ly - 9, w, 18, 9) : ctx.rect(lx - w / 2, ly - 9, w, 18); ctx.fillStyle = 'rgba(12,17,22,.88)'; ctx.fill(); ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(245,197,66,.85)'; ctx.stroke();
      ctx.fillStyle = '#f6e3a1'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(t, lx, ly + .5); } }
  if (st.gps) { const [gx, gy] = xy2s(st.gps.x, st.gps.y); if (gx > -20 && gx < W + 20 && gy > -20 && gy < H + 20) {
    const ph = (performance.now() % 1800) / 1800, hr = 9 + ph * 13; ctx.beginPath(); ctx.arc(gx, gy, hr, 0, 7); ctx.fillStyle = 'rgba(10,132,255,' + (0.32 * (1 - ph)).toFixed(3) + ')'; ctx.fill();
    ctx.beginPath(); ctx.arc(gx, gy, 7.5, 0, 7); ctx.fillStyle = '#fff'; ctx.fill(); ctx.beginPath(); ctx.arc(gx, gy, 5.5, 0, 7); ctx.fillStyle = '#0a84ff'; ctx.fill(); } }
  ctx.restore();
  CO.hits = B.map(b => ({ n: b.n, x: b.x, y: b.y, r: R }));
  if (!CO.pulse && st.gps && !st.gxLive && !matchMedia('(prefers-reduced-motion: reduce)').matches) { let last = 0;
    const tick = t => { CO.pulse = 0; if (!st.courseView || !st.gps) return; if (t - last > 66 && !st.gx && !G.on && !st.anim) { last = t; draw(); } CO.pulse = requestAnimationFrame(tick); };
    CO.pulse = requestAnimationFrame(tick); }
}

/* ---------- map rendering ---------- */
function fitCanvas() { const r = $('mapwrap').getBoundingClientRect(); DPR = Math.min(window.devicePixelRatio || 1, 2); MAP_DPR = Math.min(window.devicePixelRatio || 1, 1.5); W = Math.round(r.width); H = Math.round(r.height);
  cv.width = Math.round(W * MAP_DPR); cv.height = Math.round(H * MAP_DPR); ctx.setTransform(MAP_DPR, 0, 0, MAP_DPR, 0, 0); st.bgKey = '';
  if (ov) { ov.width = Math.round(W * DPR); ov.height = Math.round(H * DPR); octx.setTransform(DPR, 0, 0, DPR, 0, 0); } }
function computeView() {
  if (st.courseView) { coFit(); return; }
  const h = curHole(), f = frame(h); let pts = [];
  if (st.greenView) { for (const p of h.gr[0]) pts.push(f.toUV(p[0], p[1])); }
  else if (S.zoom === 'shot' && st.calc) { const c = st.calc; pts = [c.B, c.L, c.A, c.A2, c.pp.front, c.pp.back].map(p => f.toUV(p[0], p[1])); }
  else { for (const p of h.line) pts.push(f.toUV(p[0], p[1])); for (const p of h.gr[0]) pts.push(f.toUV(p[0], p[1]));
    for (const z of h.haz) { if (z.weak) continue; for (const p of z.f.rings[0]) if (project(h.line, h.cum, p[0], p[1]).d < 55) pts.push(f.toUV(p[0], p[1])); } }
  let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9; for (const [u, v] of pts) { u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
  const pad = st.greenView ? 7 : S.zoom === 'shot' ? 22 : 24; u0 -= pad; u1 += pad; v0 -= pad; v1 += pad + 6;
  const minSpan = st.greenView ? 24 : S.zoom === 'shot' ? 90 : 150; if (v1 - v0 < minSpan) { const m = (v0 + v1) / 2; v0 = m - minSpan / 2; v1 = m + minSpan / 2; }
  const w = u1 - u0, hh = v1 - v0, sc = Math.min(W / w, (H - TOPPAD() - BOTPAD()) / hh), base = { sc, cu: (u0 + u1) / 2, cv: (v0 + v1) / 2 }, z = st.uv || resetUV();
  view = { sc: sc * z.z, cu: base.cu + z.du, cv: base.cv + z.dv, f, yc: YC(), base }; }   // v14b: st.uv = the golfer's pinch zoom / drag pan on top of the fitted view
const resetUV = () => (st.uv = { z: 1, du: 0, dv: 0 });
/* hole view: bottom padding follows the real caddie-tip height (notes strip + its offset + margin) so the tee never sits under it */
function holeBotPad() { const n = $('notes'); if (!n || n.style.display === 'none') return 34; const h = n.offsetHeight; return h ? Math.max(34, Math.round(h + 18 + 10)) : 34; }
const TOPPAD = () => st.courseView ? 14 : st.greenView ? 16 : 54, BOTPAD = () => st.courseView ? 62 : st.greenView ? 78 : holeBotPad(), YC = () => TOPPAD() + (H - TOPPAD() - BOTPAD()) / 2;
/* v14b: screen boxes of the HTML overlays on the map (HUD stack, credit, Reset View, caddie notes, pin bar, green callout) so canvas labels never land underneath them */
function ovRects() { if (st.gxLive && G.ovR) return G.ovR; const w = $('mapwrap'), m = w.getBoundingClientRect(), o = [];
  for (const id of ['lcol', 'mapcredit', 'resetview', 'btn-3d', 'notes', 'pinbar', 'gcall']) { const e = $(id); if (!e || e.hidden) continue; const r = e.getBoundingClientRect(); if (!r.width || !r.height || getComputedStyle(e).display === 'none') continue; o.push([r.left - m.left, r.top - m.top, r.right - m.left, r.bottom - m.top, id]); }
  return o; }
const rHit = (a, b, pad = 0) => a[0] - pad < b[2] && a[2] + pad > b[0] && a[1] - pad < b[3] && a[3] + pad > b[1];
const cHit = (c, r) => { const qx = Math.max(r[0], Math.min(c[0], r[2])), qy = Math.max(r[1], Math.min(c[1], r[3])); return hyp(qx - c[0], qy - c[1]) < c[2]; };
/* first candidate spot whose label box clears every circle [x,y,r] / box [x0,y0,x1,y1] in `avoid`; null when nothing fits on screen */
function fitLabel(txt, sz, cands, avoid) { ctx.font = '800 ' + sz + 'px -apple-system,BlinkMacSystemFont,"SF Pro Text",Helvetica,sans-serif'; const w = ctx.measureText(txt).width + 12;
  for (const [x, y] of cands) { const r = [x - w / 2, y - 10, x + w / 2, y + 10]; if (r[0] < 4 || r[2] > W - 4 || r[1] < 4 || r[3] > H - 4) continue;
    if (avoid.some(a => a.length === 3 ? cHit(a, r) : rHit(a, r, 2))) continue; return { x, y, r }; } return null; }
const uv2s = (u, v) => [W / 2 + (u - view.cu) * view.sc, YC() - (v - view.cv) * view.sc];
const xy2s = (x, y) => { const [u, v] = view.f.toUV(x, y); return uv2s(u, v); };
function s2xy(px, py) { return view.f.toXY(view.cu + (px - W / 2) / view.sc, view.cv - (py - YC()) / view.sc); }

function renderShade() {
  const h = curHole(), RS = Math.min(DPR, 1.5), bw = Math.round(W * RS), bh = Math.round(H * RS); if (!shade) shade = document.createElement('canvas'); shade.width = bw; shade.height = bh;
  const g = shade.getContext('2d'), img = g.createImageData(bw, bh), px = img.data, zb = new Float32Array(bw * bh), f = view.f;
  const al = h.ang - Math.PI / 4, alt = 40 * Math.PI / 180, L = [Math.sin(al) * Math.cos(alt), Math.cos(al) * Math.cos(alt), Math.sin(alt)], EX = 3;
  const hsb = new Float32Array(bw * bh);
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) { const u = view.cu + ((i + .5) / RS - W / 2) / view.sc, v = view.cv - ((j + .5) / RS - YC()) / view.sc, [x, y] = f.toXY(u, v), k = j * bw + i;
    zb[k] = getZ(x, y); const gx = sampleG(DEM.gx, x, y) * EX, gy = sampleG(DEM.gy, x, y) * EX, n = 1 / Math.sqrt(gx * gx + gy * gy + 1);
    hsb[k] = Math.max(0, (-gx * L[0] - gy * L[1] + L[2]) * n); }
  const samp = []; for (let k = 0; k < zb.length; k += 7) samp.push(zb[k]); samp.sort((a, b) => a - b);
  const zlo = samp[Math.floor(samp.length * .03)], zhi = Math.max(samp[Math.floor(samp.length * .97)], zlo + 4), ci = (zhi - zlo) > 20 ? 2 : 1;
  const lo = [24, 86, 44], mid = [66, 130, 58], hi = [158, 156, 84];
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) { const k = j * bw + i, t = Math.max(0, Math.min(1, (zb[k] - zlo) / (zhi - zlo))), a = t < .5 ? lo : mid, b = t < .5 ? mid : hi, tt = t < .5 ? t * 2 : (t - .5) * 2;
    let sh = 0.30 + 0.85 * hsb[k]; const zr = i + 1 < bw ? zb[k + 1] : zb[k], zd = j + 1 < bh ? zb[k + bw] : zb[k];
    const cl = Math.floor(zb[k] / ci) !== Math.floor(zr / ci) || Math.floor(zb[k] / ci) !== Math.floor(zd / ci); if (cl) sh *= 0.62;
    const o = k * 4; px[o] = (a[0] + (b[0] - a[0]) * tt) * sh; px[o + 1] = (a[1] + (b[1] - a[1]) * tt) * sh; px[o + 2] = (a[2] + (b[2] - a[2]) * tt) * sh; px[o + 3] = 255; }
  g.putImageData(img, 0, 0); }


/* ---------- aerial imagery (LINZ Basemaps NZ Aerial, plain <img>, no crossOrigin) + hole-corridor focus ---------- */
const TILES = new Map(); let tileRaf = 0;
const tileUrl = (z, x, y) => { if (!TILE_US) return LINZ_TILE_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y);
  const w = 2 * MERC_R / Math.pow(2, z), x0 = -MERC_R + x * w, y1 = MERC_R - y * w; return USGS_NAIP_URL + [x0, y1 - w, x0 + w, y1].map(v => v.toFixed(3)).join(','); };
const mercXY = (lat, lon) => { const s = Math.sin(lat * Math.PI / 180); return [(lon + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)]; };
const tileLL = (z, x, y) => { const n = Math.pow(2, z); return [Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI, x / n * 360 - 180]; };
const xy2ll = (x, y) => [LAT0 + y / 110574, LON0 + x / (111320 * Math.cos(LAT0 * Math.PI / 180))];
let tileT = 0, tileLast = 0;
function scheduleTileRedraw() {
  if (st.gx || st.anim) { st.gxPend = true; return; }
  const now = performance.now(), wait = tileLast ? Math.max(0, 200 - (now - tileLast)) : 0;
  if (tileT) return;
  tileT = setTimeout(() => { tileT = 0; tileLast = performance.now(); if (!st.gx && !st.anim) update(); else st.gxPend = true; }, wait);
}
function getTile(z, x, y) { const k = z + '/' + x + '/' + y; let t = TILES.get(k);
  if (!t) { const img = new Image(); img.crossOrigin = 'anonymous'; t = { img, ok: false, bad: false }; img.onload = () => { t.ok = true; scheduleTileRedraw(); }; img.onerror = () => { if (t.retried || !TILE_US) { t.bad = true; return; } t.retried = true; setTimeout(() => { img.src = tileUrl(z, x, y); }, 1500); };   // USGS ImageServer sheds load with a 5xx now and then: retry a tile once before giving up
    img.src = tileUrl(z, x, y); TILES.set(k, t); }
  return t; }
function blurCanvas(src, dst, f1) { // guaranteed-everywhere blur: stepped downscale then stepped bilinear upscale (+ ctx.filter polish where supported)
  const w = src.width, h = src.height, a = document.createElement('canvas'), b = document.createElement('canvas');
  a.width = Math.max(8, Math.round(w / f1)); a.height = Math.max(8, Math.round(h / f1)); b.width = Math.max(8, Math.round(w / (f1 / 2))); b.height = Math.max(8, Math.round(h / (f1 / 2)));
  const ga = a.getContext('2d'), gb = b.getContext('2d'), gd = dst.getContext('2d'); for (const g of [ga, gb, gd]) { g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high'; }
  const mid = document.createElement('canvas'); mid.width = Math.round(w / 2); mid.height = Math.round(h / 2); const gm = mid.getContext('2d'); gm.imageSmoothingEnabled = true; gm.imageSmoothingQuality = 'high';
  gm.drawImage(src, 0, 0, mid.width, mid.height); ga.drawImage(mid, 0, 0, a.width, a.height);
  try { gb.filter = 'blur(1.2px)'; } catch (e) {} gb.drawImage(a, 0, 0, b.width, b.height); try { gb.filter = 'none'; } catch (e) {}
  gd.drawImage(b, 0, 0, w, h); }
function corridorMask(bw, bh, RS) { // feathered alpha (1 inside the hole corridor) at 1/4 res, upscaled smoothly
  const h = curHole(), F = C.features, K = 4, mw = Math.ceil(W / K), mh = Math.ceil(H / K), m = document.createElement('canvas'); m.width = mw; m.height = mh;
  const g = m.getContext('2d'), sc = view.sc / K, tr = (x, y) => { const [sx, sy] = xy2s(x, y); return [sx / K, sy / K]; };
  const near = (f, t) => { for (const p of f.dens) if (project(h.line, h.cum, p[0], p[1]).d < t) return true; return false; };
  g.lineJoin = 'round'; g.lineCap = 'round'; g.fillStyle = g.strokeStyle = '#fff';
  const band = (rings, buf) => { g.beginPath(); for (const r of rings) { r.forEach((p, i) => { const [x, y] = tr(p[0], p[1]); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.closePath(); } g.fill('evenodd'); g.lineWidth = 2 * buf * sc; g.stroke(); };
  g.lineWidth = 2 * CORR.line * sc; g.beginPath(); h.line.forEach((p, i) => { const [x, y] = tr(p[0], p[1]); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.stroke();
  for (const i of h.n_fairway) { const f = F.fairway[i]; if (near(f, 14)) band(f.rings, CORR.poly); }
  band(F.green[h.green].rings, CORR.poly); for (const i of h.n_green) if (i !== h.green && near(F.green[i], 6)) band(F.green[i].rings, CORR.poly);
  for (const i of h.n_tee) { const f = F.tee[i]; if (f.dens.some(p => hyp(p[0] - h.tee[0], p[1] - h.tee[1]) < 30)) band(f.rings, CORR.poly); }
  for (const z of h.haz) if (z.kind === 'bunker' && near(z.f, 30)) band(z.f.rings, CORR.poly);
  for (const i of h.n_bunker) if (near(F.bunker[i], 30)) band(F.bunker[i].rings, CORR.poly);
  for (const i of h.n_water) if (near(F.water[i], 30)) band(F.water[i].rings, CORR.poly);
  const id = g.getImageData(0, 0, mw, mh), A = new Float32Array(mw * mh), T = new Float32Array(mw * mh); for (let i = 0; i < A.length; i++) A[i] = id.data[i * 4 + 3] / 255;
  const r = Math.max(1, Math.round(CORR.feather * sc / 3)); // 3 box passes ~ gaussian; total ramp ~ CORR.feather metres
  const box = (src, dst, horiz) => { const n = horiz ? mw : mh, lines = horiz ? mh : mw, st_ = horiz ? 1 : mw, ls = horiz ? mw : 1;
    for (let l = 0; l < lines; l++) { const o = l * ls; let acc = 0; for (let i = -r; i <= r; i++) acc += src[o + Math.min(n - 1, Math.max(0, i)) * st_];
      for (let i = 0; i < n; i++) { dst[o + i * st_] = acc / (2 * r + 1); acc += src[o + Math.min(n - 1, i + r + 1) * st_] - src[o + Math.max(0, i - r) * st_]; } } };
  for (let k = 0; k < 3; k++) { box(A, T, true); box(T, A, false); }
  for (let i = 0; i < A.length; i++) { const v = Math.max(0, Math.min(1, (A[i] - 0.08) / 0.84)), a = v * v * (3 - 2 * v); id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = 255; id.data[i * 4 + 3] = Math.round(a * 255); }
  g.clearRect(0, 0, mw, mh); g.putImageData(id, 0, 0);
  const out = document.createElement('canvas'); out.width = bw; out.height = bh; const go = out.getContext('2d'); go.imageSmoothingEnabled = true; go.imageSmoothingQuality = 'high'; go.drawImage(m, 0, 0, bw, bh); return out; }
const CORR = { line: 36, poly: 40, feather: 16, dim: 0.46 };
/* v47: ONE aerial zoom per course, composited into a single offscreen course canvas (mercator-aligned tile mosaic).
   Every render (settled, gesture, preload) draws from this one canvas, so the whole course has one seamless colour grade and no lower-zoom
   parent tiles of a different grade ever pop in. Zoom: z18, stepping down to z17/z16 only when the course mosaic would exceed ~4096 px a side. */
const MOS = { id: '', z: 0, tx0: 0, ty0: 0, tx1: -1, ty1: -1, cv: null, blur: null, n: 0, painted: new Set(), list: [] };
function mosPlan() { const b = courseBoundsM(PRE_MARGIN); if (!b) return null;
  for (const z of [18, 17, 16, 15]) { const ts = tilesInBounds(b, z); if (!ts.length) continue; const xs = ts.map(t => t[1]), ys = ts.map(t => t[2]);
    const tx0 = Math.min(...xs), tx1 = Math.max(...xs), ty0 = Math.min(...ys), ty1 = Math.max(...ys);
    if ((tx1 - tx0 + 1) * 256 <= 2560 && (ty1 - ty0 + 1) * 256 <= 2560) return { z, ts, tx0, tx1, ty0, ty1 };
    if (z === 15) return { z, ts, tx0, tx1, ty0, ty1 }; } return null; }
function mosEnsure() { if (MOS.id === CID && MOS.cv) return MOS; const p = mosPlan(); if (!p) return null;
  MOS.id = CID; MOS.z = p.z; MOS.tx0 = p.tx0; MOS.tx1 = p.tx1; MOS.ty0 = p.ty0; MOS.ty1 = p.ty1; MOS.list = p.ts; MOS.painted = new Set(); MOS.n = 0; MOS.blur = null;
  MOS.cv = document.createElement('canvas'); MOS.cv.width = (p.tx1 - p.tx0 + 1) * 256; MOS.cv.height = (p.ty1 - p.ty0 + 1) * 256; return MOS; }
function mosPaint() { const M = mosEnsure(); if (!M) return 0; let added = 0; const g = M.cv.getContext('2d');
  for (const [z, x, y] of M.list) { const k = z + '/' + x + '/' + y; if (M.painted.has(k)) continue; const t = getTile(z, x, y); if (t.ok) { g.drawImage(t.img, (x - M.tx0) * 256, (y - M.ty0) * 256, 256, 256); M.painted.add(k); added++; } }
  if (added) { M.n += added; M.blur = null; } return M.n; }
/* affine mosaic-pixel -> canvas-pixel mapping, from the three mosaic corners through the same projection drawTiles uses */
function mosXform(RS, off) { const M = MOS, oX = off ? off[0] : 0, oY = off ? off[1] : 0, z = M.z;
  const P = ll => { const q = ll2xy(ll[0], ll[1]), s = xy2s(q[0], q[1]); return [(s[0] + oX) * RS, (s[1] + oY) * RS]; };
  const a = P(tileLL(z, M.tx0, M.ty0)), b = P(tileLL(z, M.tx1 + 1, M.ty0)), c = P(tileLL(z, M.tx0, M.ty1 + 1)), w = M.cv.width, h = M.cv.height;
  return [(b[0] - a[0]) / w, (b[1] - a[1]) / w, (c[0] - a[0]) / h, (c[1] - a[1]) / h, a[0], a[1]]; }
function mosDraw(gs, RS, off, blurred) { const M = MOS; if (!M.cv || !M.n) return false; let src = M.cv;
  if (blurred) { if (!M.blur) { M.blur = document.createElement('canvas'); M.blur.width = Math.max(16, Math.round(M.cv.width / 4)); M.blur.height = Math.max(16, Math.round(M.cv.height / 4)); const gb = M.blur.getContext('2d'); gb.imageSmoothingEnabled = true; gb.imageSmoothingQuality = 'high'; gb.drawImage(M.cv, 0, 0, M.blur.width, M.blur.height); blurCanvas(M.blur, M.blur, 2); } src = M.blur; }
  const xf = mosXform(RS, off), sx = M.cv.width / src.width, sy = M.cv.height / src.height;
  gs.imageSmoothingEnabled = true; gs.imageSmoothingQuality = st.gxLive ? 'medium' : 'high';
  gs.setTransform(xf[0] * sx, xf[1] * sx, xf[2] * sy, xf[3] * sy, xf[4], xf[5]); gs.drawImage(src, 0, 0); gs.setTransform(1, 0, 0, 1, 0, 0); return true; }
function drawTiles(gs, need, z, RS, off) {
  const oX = off ? off[0] : 0, oY = off ? off[1] : 0, P = ll => { const q = ll2xy(ll[0], ll[1]), s = xy2s(q[0], q[1]); return [(s[0] + oX) * RS, (s[1] + oY) * RS]; };
  const put = (tz, tx, ty, img) => { const a = P(tileLL(tz, tx, ty)), b = P(tileLL(tz, tx + 1, ty)), c = P(tileLL(tz, tx, ty + 1));
    gs.setTransform((b[0] - a[0]) / 256, (b[1] - a[1]) / 256, (c[0] - a[0]) / 256, (c[1] - a[1]) / 256, a[0], a[1]);
    gs.drawImage(img, 0, 0, 256, 256, -0.5, -0.5, 257, 257); };
  const parents = new Set();
  for (const [x, y, t] of need) { if (t.ok) continue; for (let dz = 1; dz <= 4 && z - dz >= 14; dz++) { const pz = z - dz, px = x >> dz, py = y >> dz, pk = pz + '/' + px + '/' + py, pt = TILES.get(pk);
    if (pt && pt.ok) { if (!parents.has(pk)) { parents.add(pk); put(pz, px, py, pt.img); } break; } } }
  for (const [x, y, t] of need) { if (t.ok) put(z, x, y, t.img); }
  gs.setTransform(1, 0, 0, 1, 0, 0); }
function renderBg() {
  const RS = Math.min(DPR, 1.5), bw = Math.round(W * RS), bh = Math.round(H * RS), drag = !!st.dragging;
  const vkey = [S.hole, W, H, view.sc.toFixed(2), view.cu.toFixed(1), view.cv.toFixed(1), YC().toFixed(1)].join('|');
  if (!drag && !st.greenView && (vkey !== st.shadeKey || !shade)) { renderShade(); st.shadeKey = vkey; st.maskKey = ''; }
  // needed aerial tiles + 1-tile preload ring around the viewport so dragging never hits black edges
  const cs = [[0, 0], [W, 0], [0, H], [W, H]].map(([x, y]) => { const [px, py] = s2xy(x, y), [la, lo] = xy2ll(px, py); return mercXY(la, lo); });
  const M = mosEnsure(), z = M ? M.z : 18, nOk = mosPaint(), key = vkey + '|' + z + '|' + nOk + (drag ? '|d' : '|s'); if (key === st.bgKey && bg) return; st.bgKey = key;
  if (!bg) bg = document.createElement('canvas'); if (bg.width !== bw || bg.height !== bh) { bg.width = bw; bg.height = bh; }
  const g = bg.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0);
  if (drag || st.greenView || st.courseView) { g.fillStyle = '#18241b'; g.fillRect(0, 0, bw, bh);
    if (nOk && st.courseView) coBackdrop(g, RS);   // v51: blurred, dimmed copy of the mosaic fills any letterbox beyond the mosaic edge
    if (nOk) { st.aerial = true; st.tileZ = z; mosDraw(g, RS); } else if (shade) g.drawImage(shade, 0, 0); return; }
  g.drawImage(shade, 0, 0);
  if (!nOk) { st.aerial = false; st.maskCv = null; return; } st.aerial = true; st.tileZ = z;
  const sharp = document.createElement('canvas'); sharp.width = bw; sharp.height = bh; const gs = sharp.getContext('2d'); gs.drawImage(shade, 0, 0);
  mosDraw(gs, RS);
  // blurred + dimmed copy, revealed only outside the feathered hole corridor (v47: blurred once per mosaic, not per frame)
  const far = document.createElement('canvas'); far.width = bw; far.height = bh; const gfar = far.getContext('2d'); gfar.drawImage(shade, 0, 0); mosDraw(gfar, RS, null, true);
  const gf = far.getContext('2d'); gf.fillStyle = 'rgba(8,12,16,' + CORR.dim + ')'; gf.fillRect(0, 0, bw, bh);
  const gr = gf.createRadialGradient(bw / 2, bh / 2, Math.min(bw, bh) * 0.35, bw / 2, bh / 2, Math.hypot(bw, bh) * 0.6); gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, 'rgba(0,0,0,.35)'); gf.fillStyle = gr; gf.fillRect(0, 0, bw, bh);
  const mk = corridorMask(bw, bh, RS); st.maskCv = mk; gf.globalCompositeOperation = 'destination-out'; gf.drawImage(mk, 0, 0); gf.globalCompositeOperation = 'source-over';
  g.drawImage(sharp, 0, 0); g.drawImage(far, 0, 0); }
/* v12: Chaikin corner-cutting (2 iterations, closed rings) so OSM bunker polygons draw as natural curved sand traps; cached per feature */
function chaikin(r, it = 2) { let p = r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1] ? r.slice(0, -1) : r.slice(); if (p.length < 3) return r;
  for (let k = 0; k < it; k++) { const q = []; for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i + 1) % p.length]; q.push([.75 * a[0] + .25 * b[0], .75 * a[1] + .25 * b[1]], [.25 * a[0] + .75 * b[0], .25 * a[1] + .75 * b[1]]); } p = q; } return p; }
const smoothRings = f => f._sm || (f._sm = f.rings.map(r => chaikin(r)));
function polyPath(c, rings) { c.beginPath(); for (const r of rings) { r.forEach((p, i) => { const [x, y] = xy2s(p[0], p[1]); i ? c.lineTo(x, y) : c.moveTo(x, y); }); c.closePath(); } }
/* screen-space collision pass for hole-view pills: labels queue up (LQ) and flush by priority; lower-priority ones that touch a higher one / a marker are dropped */
let LQ = null;
function lblBox(c, txt, x, y, o) { c.font = (o.w || '800') + ' ' + (o.sz || 13) + 'px -apple-system,BlinkMacSystemFont,"SF Pro Text",Helvetica,sans-serif'; const w = c.measureText(txt).width + 10; return [x - w / 2, y - 10, x + w / 2, y + 10]; }
function flushLabels(obst) { const q = LQ; LQ = null; if (!q || !q.length) return; const placed = obst.slice();
  q.map((e, i) => [e, i]).sort((a, b) => (b[0].o.pri || 1) - (a[0].o.pri || 1) || a[1] - b[1]).forEach(([e]) => { if (placed.some(r => rHit(r, e.box, 3))) return; placed.push(e.box); e.draw(); }); }
function label(c, txt, x, y, o = {}) { if (LQ) { const box = lblBox(c, txt, x, y, o); LQ.push({ o, box, draw: () => label(c, txt, x, y, Object.assign({}, o, { now: 1 })) }); return box; }
  c.font = (o.w || '800') + ' ' + (o.sz || 13) + 'px -apple-system,BlinkMacSystemFont,"SF Pro Text",Helvetica,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
  const w = c.measureText(txt).width + 10; c.save(); c.beginPath(); c.roundRect ? c.roundRect(x - w / 2, y - 10, w, 20, 10) : c.rect(x - w / 2, y - 10, w, 20); c.lineWidth = 2.5; c.strokeStyle = 'rgba(0,0,0,.52)'; c.stroke(); c.fillStyle = o.bg || 'rgba(12,17,22,.90)'; c.fill(); c.lineWidth = 1; c.strokeStyle = 'rgba(255,255,255,.16)'; c.stroke(); c.restore();
  c.fillStyle = o.fg || '#f8fafc'; c.fillText(txt, x, y + 1); return [x - w / 2, y - 10, x + w / 2, y + 10]; }
/* ---------- v47 Green View: Tour greens-book read on the crisp overlay ----------
   slope-intensity tint (grid-space canvas, bilinear-scaled, clipped to the putting surface) + 10 cm hairline contours (marching squares) +
   a course-metre aligned grid of thin downhill chevrons (› gentle / ›› moderate / ››› steep) kept clear of the pin, landing ring and every UI badge. */
const GV_BANDS = [[1.5, [52, 211, 153], .22], [3, [255, 200, 50], .27], [1e9, [255, 72, 104], .30]];
function gvTint(G) { if (G._tint) return G._tint; const { nx, ny } = G, cv_ = document.createElement('canvas'); cv_.width = nx; cv_.height = ny; const g = cv_.getContext('2d'), im = g.createImageData(nx, ny), d = im.data;
  const col = p => { // smooth 0.3 %-wide blends at the 1.5 / 3 % breaks so band edges read as soft gradients, not steps
    const t1 = Math.max(0, Math.min(1, (p - 1.3) / .4)), t2 = Math.max(0, Math.min(1, (p - 2.8) / .4)), A = GV_BANDS[0], B = GV_BANDS[1], C_ = GV_BANDS[2];
    const mix = (a, b, t) => a + (b - a) * t, c = [0, 1, 2].map(k => mix(mix(A[1][k], B[1][k], t1), C_[1][k], t2)); return [c[0], c[1], c[2], mix(mix(A[2], B[2], t1), C_[2], t2)]; };
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const k = j * nx + i, o = ((ny - 1 - j) * nx + i) * 4, c = col(hyp(G.sx[k], G.sy[k]) * 100);   // image row 0 = north
    d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; d[o + 3] = Math.round(c[3] * 255); }
  g.putImageData(im, 0, 0); return G._tint = cv_; }
function gvContours(G, step = 0.1) { if (G._ct) return G._ct; const { nx, ny, x0, y0, cs } = G, minor = [], major = [], z = new Float32Array(G.z), t = new Float32Array(z.length);
  for (let p = 0; p < 3; p++) { for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const k = j * nx + i; t[k] = (z[i ? k - 1 : k] + z[k] + z[i < nx - 1 ? k + 1 : k]) / 3; }   // 3 x 3-cell box passes (sigma ~0.35 m): de-stairs the 1 cm quantisation
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const k = j * nx + i; z[k] = (t[j ? k - nx : k] + t[k] + t[j < ny - 1 ? k + nx : k]) / 3; } }
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) { const k = j * nx + i, a = z[k], b = z[k + 1], c = z[k + nx + 1], d = z[k + nx];   // corners: a=SW b=SE c=NE d=NW
    const lo = Math.min(a, b, c, d), hi = Math.max(a, b, c, d); for (let q = Math.ceil(lo / step - 1e-3); q * step < hi; q++) { const L = q * step + 1e-4;   // integer level index + epsilon: every cell sees the identical level, so lines never break
      const px = [], e = (z1, z2, p1, p2) => { if ((z1 < L) !== (z2 < L)) { const t = (L - z1) / (z2 - z1); px.push([p1[0] + (p2[0] - p1[0]) * t, p1[1] + (p2[1] - p1[1]) * t]); } };
      const X = x0 + i * cs, Y = y0 + j * cs, SW = [X, Y], SE = [X + cs, Y], NE = [X + cs, Y + cs], NW = [X, Y + cs];
      e(a, b, SW, SE); e(b, c, SE, NE); e(c, d, NE, NW); e(d, a, NW, SW); if (px.length < 2) continue;
      const out = Math.abs(q % 5) === 0 ? major : minor;
      if (px.length === 2) out.push(px[0][0], px[0][1], px[1][0], px[1][1]);
      else { const m = (a + b + c + d) / 4; if ((m < L) === (a < L)) out.push(px[0][0], px[0][1], px[3][0], px[3][1], px[1][0], px[1][1], px[2][0], px[2][1]); else out.push(px[0][0], px[0][1], px[1][0], px[1][1], px[2][0], px[2][1], px[3][0], px[3][1]); } } }   // saddle: centre value decides the pairing
  return G._ct = { minor: new Float32Array(minor), major: new Float32Array(major) }; }
function gvAffine() { const o = xy2s(0, 0), ex = xy2s(1, 0), ey = xy2s(0, 1); return [ex[0] - o[0], ex[1] - o[1], ey[0] - o[0], ey[1] - o[1], o[0], o[1]]; }   // world metres -> CSS px
function gvSurface(h, G) {   // v49: world-space cached 0.5 m tint + 10 cm contours — built ONCE per hole/green, composited in <0.5 ms during pinch/pan & target drag
  const key = CID + '|' + h.ref + '|' + (G.hd ? 'hd' : 'dem');
  let sc = G._wSurf;
  if (!sc || sc.key !== key) {
    const [bx0, bx1, by0, by1] = bboxOf(h.gr[0]);
    const pad = 1.5, x0 = bx0 - pad, y0 = by0 - pad, x1 = bx1 + pad, y1 = by1 + pad, span = Math.max(x1 - x0, y1 - y0, 1);
    const ppm = Math.min(18, Math.max(8, Math.floor(768 / span)));
    const cw = Math.max(16, Math.ceil((x1 - x0) * ppm)), ch = Math.max(16, Math.ceil((y1 - y0) * ppm));
    const cv_ = document.createElement('canvas'); cv_.width = cw; cv_.height = ch;
    const g = cv_.getContext('2d');
    g.save();
    g.beginPath();
    for (const r of h.gr) { r.forEach((p, i) => { const cx = (p[0] - x0) * ppm, cy = (y1 - p[1]) * ppm; i ? g.lineTo(cx, cy) : g.moveTo(cx, cy); }); g.closePath(); }
    g.clip('evenodd');
    const T = gvTint(G), cs = G.cs, wx0 = G.x0 - cs / 2, wy1 = G.y0 + (G.ny - .5) * cs;
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(T, (wx0 - x0) * ppm, (y1 - wy1) * ppm, G.nx * cs * ppm, G.ny * cs * ppm);
    const ct = gvContours(G), seg = (arr, col, lw) => {
      g.beginPath();
      for (let k = 0; k < arr.length; k += 4) { g.moveTo((arr[k] - x0) * ppm, (y1 - arr[k + 1]) * ppm); g.lineTo((arr[k + 2] - x0) * ppm, (y1 - arr[k + 3]) * ppm); }
      g.strokeStyle = col; g.lineWidth = lw; g.stroke();
    };
    g.lineCap = 'round'; g.lineJoin = 'round';
    seg(ct.minor, 'rgba(255,255,255,.45)', Math.max(0.85, ppm * 0.08));
    seg(ct.major, 'rgba(255,255,255,.68)', Math.max(1.15, ppm * 0.11));
    g.restore();
    sc = G._wSurf = { cv: cv_, key, x0, y1, ppm };
  }
  const A = gvAffine(), inv = 1 / sc.ppm;
  ctx.save();
  ctx.setTransform(DPR * A[0] * inv, DPR * A[1] * inv, -DPR * A[2] * inv, -DPR * A[3] * inv, DPR * (A[4] + A[0] * sc.x0 + A[2] * sc.y1), DPR * (A[5] + A[1] * sc.x0 + A[3] * sc.y1));
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = st.gxLive ? 'medium' : 'high';
  ctx.drawImage(sc.cv, 0, 0);
  ctx.restore(); }
function gvChevData(h, G, step) {   // v49: precompute valid inside-green chevron sample points ONCE per (hole, step)
  const map = G._chv || (G._chv = {}); if (map[step]) return map[step];
  const [bx0, bx1, by0, by1] = bboxOf(h.gr[0]), pts = [];
  for (let x = Math.ceil(bx0 / step) * step; x <= bx1; x += step) {
    for (let y = Math.ceil(by0 / step) * step; y <= by1; y += step) {
      if (!inPoly(x, y, h.gr)) continue;
      const ed = edgeDist(h, x, y); if (ed < 0.8) continue;
      const gx = gridAt(G, G.sx, x, y), gy = gridAt(G, G.sy, x, y); if (!isFinite(gx)) continue;
      pts.push([x, y, ed, gx, gy, hyp(gx, gy) * 100]);
    }
  }
  return map[step] = pts;
}
function drawGreenView(h) { const c = st.calc, G = gvGrid(h), gs = gvSlope(h) || h.slope, adv = gs ? greenAdvice(h, c.B, gs) : c.gadv, sc = view.sc;
  const near = intelFor(h).bunkers.filter(b => b.bi.ok && b.bi.depth >= 0.3 && distToHaz({ haz: [{ kind: 'bunker', f: b.f }] }, h.gc[0], h.gc[1]) < 30).sort((a, b) => b.bi.depth - a.bi.depth)[0];
  const el = $('gtext'), txt = (adv ? adv.text : 'No slope data for this green') + (greenPace().note ? ' · ' + greenPace().note : '') + (near ? ' · ' + bunkerTxt(near.bi, 'Greenside bunker') : '') + (() => { const t = gfText(greenFeatures(h, c.B), true); return t ? ' · ' + t : ''; })();
  if (el && el.textContent !== txt) el.textContent = txt; const hint = $('gvhint'); if (hint && hint.textContent[0] !== '›') hint.textContent = '› points downhill · Swipe up to return to the hole';
  gvSurface(h, G);
  // layout: everything that must stay clear of chevrons, in CSS px (cached during gestures -> zero forced DOM reflow)
  const ovR = ovRects(), gcBox = ovR.find(r => r[4] === 'gcall'), gTop = gcBox ? gcBox[1] : H - 78, boxes = ovR.filter(r => r[4] !== 'gcall').map(r => r.slice(0, 4)).concat(st.gvPills || []);
  const pinG = st.target && inPoly(st.target.x, st.target.y, h.gr) ? [st.target.x, st.target.y] : h.gc, [px, py] = xy2s(pinG[0], pinG[1]); st.gvPin = [px, py];   // v14b: a pin tapped on the green is drawn where it was tapped
  const circles = [[px, py, 20]]; boxes.push([px - 8, py - 30, px + 22, py + 4]);
  let ring = null; if (adv) { const [rx, ry] = xy2s(adv.P[0], adv.P[1]), rr = adv.r * sc; ring = [rx, ry, rr]; circles.push([rx, ry, rr * 1.45 + 8]); }
  const sbm = sc * 10 > 150 ? 5 : 10; let sbY = gTop - 14; while (sbY > gTop - 120 && (st.gvPills || []).some(r => rHit(r, [8, sbY - 18, 22 + sbm * sc, sbY + 8], 3))) sbY -= 8;   // lift the scale bar clear of a bunker depth pill
  boxes.push([8, sbY - 18, 22 + sbm * sc, sbY + 8]);
  // legend pill: top-left unless the green is there; then top-right under the credit, then lower left, then bottom-left above the scale bar
  const items = [['<1.5', 0], ['1.5–3', 1], ['>3%', 2]]; ctx.save(); ctx.font = '600 11px -apple-system,BlinkMacSystemFont,"SF Pro Text",Helvetica,sans-serif';
  const iw = items.map(i => ctx.measureText(i[0]).width), pw = 11 + iw.reduce((s, w) => s + w + 10, 0) + 2 * 9 + 11, ph = 24;
  const sRing = h.gr.map(r => r.map(p => xy2s(p[0], p[1]))), inGreen = (x, y) => { let k = false; for (const r of sRing) if (inRing(x, y, r)) k = !k; return k; };
  const credit = ovR.find(r => r[4] === 'mapcredit'), cB = credit ? credit[3] : 30;
  const cands = [[10, 10], [10, cB + 8], [W - pw - 10, cB + 8], [10, sbY - 28 - ph]], cost = ([x, y]) => { let n = 0; for (let a = 0; a <= 6; a++) for (let b = 0; b <= 2; b++) if (inGreen(x - 6 + (pw + 12) * a / 6, y - 6 + (ph + 12) * b / 2)) n++;
      if (boxes.concat([[W - 160, 30, W, 84]]).some(r => rHit(r, [x, y, x + pw, y + ph], 4)) || circles.some(q => cHit([q[0], q[1], q[2]], [x, y, x + pw, y + ph]))) n += 50; return n; };
  let lp = cands[0], lc = 1e9; for (const p of cands) { const k = cost(p); if (k < lc) { lc = k; lp = p; } if (!k) break; } boxes.push([lp[0], lp[1], lp[0] + pw, lp[1] + ph]);
  ctx.restore();
  // chevron grid, aligned to course metres so it does not swim while panning (v49: precomputed points + zero shadowBlur)
  const step = [1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(s => s * sc >= 38) || 10, lim = Math.max(0.8, 9 / sc), chev = new Path2D(), dots = new Path2D();
  let n = 0; const clear = (x, y, r) => x > r && x < W - r && y > r && y < gTop - r && !circles.some(q => hyp(x - q[0], y - q[1]) < q[2] + r) && !boxes.some(b => x > b[0] - r && x < b[2] + r && y > b[1] - r && y < b[3] + r);
  const A = gvAffine(), pts = gvChevData(h, G, step);
  for (let i = 0; i < pts.length; i++) { const [x, y, ed, gx, gy, pct] = pts[i]; if (ed < lim) continue;
    const sx = A[0] * x + A[2] * y + A[4], sy = A[1] * x + A[3] * y + A[5]; if (!clear(sx, sy, 9)) continue;
    if (pct < 0.25) { dots.moveTo(sx + 1.1, sy); dots.arc(sx, sy, 1.1, 0, 7); continue; }
    let fx = -(A[0] * gx + A[2] * gy), fy = -(A[1] * gx + A[3] * gy); const l = hyp(fx, fy) || 1; fx /= l; fy /= l; const nx_ = -fy, ny_ = fx;
    const m = pct < 1.5 ? 1 : pct < 3 ? 2 : 3, L = 5.6, ca = .62, sa = .78, gap = 3.8;   // arms 5.6 px at ~52 deg from the fall line
    for (let k = 0; k < m; k++) { const o = (k - (m - 1) / 2) * gap + 1.6, tx = sx + fx * o, ty = sy + fy * o;
      chev.moveTo(tx - fx * L * ca + nx_ * L * sa, ty - fy * L * ca + ny_ * L * sa); chev.lineTo(tx, ty); chev.lineTo(tx - fx * L * ca - nx_ * L * sa, ty - fy * L * ca - ny_ * L * sa); }
    n++; }
  st.arrows = n; ctx.save(); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(0,0,0,.52)'; ctx.lineWidth = 3.1; ctx.stroke(chev);
  ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.lineWidth = 1.45; ctx.stroke(chev); ctx.fillStyle = 'rgba(255,255,255,.62)'; ctx.fill(dots); ctx.restore();
  // recommended landing ring: one clean gold hairline ring with a soft halo (zero shadowBlur)
  if (ring) { const [rx, ry, rr] = ring; ctx.save(); const gr = ctx.createRadialGradient(rx, ry, rr * .55, rx, ry, rr * 1.45); gr.addColorStop(0, 'rgba(250,204,21,.18)'); gr.addColorStop(.7, 'rgba(250,204,21,.08)'); gr.addColorStop(1, 'rgba(250,204,21,0)');
    ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(rx, ry, rr * 1.45, 0, 7); ctx.fill();
    ctx.lineWidth = 4.2; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.beginPath(); ctx.arc(rx, ry, rr, 0, 7); ctx.stroke();
    ctx.lineWidth = 2.25; ctx.strokeStyle = '#facc15'; ctx.beginPath(); ctx.arc(rx, ry, rr, 0, 7); ctx.stroke();
    ctx.lineWidth = 1.25; ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.beginPath(); ctx.arc(rx, ry, 2.5, 0, 7); ctx.stroke(); ctx.restore(); }
  // flag (zero shadowBlur, crisp dark halo)
  ctx.save(); ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px, py - 24); ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.lineWidth = 3.5; ctx.stroke(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.75; ctx.stroke();
  ctx.beginPath(); ctx.moveTo(px, py - 24); ctx.lineTo(px + 14, py - 19); ctx.lineTo(px, py - 14); ctx.closePath(); ctx.lineWidth = 1.6; ctx.strokeStyle = 'rgba(0,0,0,.48)'; ctx.stroke(); ctx.fillStyle = '#ff3b30'; ctx.fill();
  ctx.beginPath(); ctx.arc(px, py, 3, 0, 7); ctx.fillStyle = '#0b0f13'; ctx.fill(); ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.stroke(); ctx.restore();
  // scale bar, just above the caddie card (zero shadowBlur, crisp dark outline)
  ctx.save(); ctx.fillStyle = 'rgba(0,0,0,.52)'; ctx.fillRect(13, sbY - 1, sbm * sc + 2, 3.5); ctx.fillRect(13, sbY - 4, 3.5, 6.5); ctx.fillRect(13 + sbm * sc - 1.5, sbY - 4, 3.5, 6.5);
  ctx.fillStyle = 'rgba(255,255,255,.94)'; ctx.fillRect(14, sbY, sbm * sc, 1.5); ctx.fillRect(14, sbY - 3, 1.5, 4.5); ctx.fillRect(14 + sbm * sc - 1.5, sbY - 3, 1.5, 4.5);
  ctx.font = '600 11px -apple-system,BlinkMacSystemFont,"SF Pro Text",Helvetica,sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.fillText(sbm + ' m', 14, sbY - 6); ctx.restore();
  // legend pill
  { const [lx, ly] = lp; ctx.save(); ctx.font = '600 11px -apple-system,BlinkMacSystemFont,"SF Pro Text",Helvetica,sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(18,22,28,.62)'; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(lx, ly, pw, ph, ph / 2) : ctx.rect(lx, ly, pw, ph); ctx.fill(); ctx.lineWidth = .75; ctx.strokeStyle = 'rgba(255,255,255,.16)'; ctx.stroke();
    let x = lx + 11; const cy = ly + ph / 2; items.forEach((it, k) => { const b = GV_BANDS[it[1]][1]; ctx.fillStyle = 'rgb(' + b.join(',') + ')'; ctx.beginPath(); ctx.arc(x + 3, cy, 3.5, 0, 7); ctx.fill();
      ctx.fillStyle = 'rgba(248,250,252,.92)'; ctx.fillText(it[0], x + 10, cy + .5); x += iw[k] + 10 + 9; });
    ctx.restore(); }
  st.gvDbg = { hd: !!G.hd, step, chev: n, legend: lp.map(Math.round), legendCost: lc, slope: gs ? +gs.pct.toFixed(2) : null }; }
function treeBadge(x, y, h) { if (LQ) { const q = { o: { pri: 1 }, box: [x - 18, y - 9, x + 18, y + 9], draw: null }; q.draw = () => treeBadge(x, y, h); LQ.push(q); return; } ctx.save(); ctx.font = '800 11px -apple-system,Helvetica,sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; const t = h + 'm', w = ctx.measureText(t).width + 10;
  ctx.fillStyle = 'rgba(15,20,25,.84)'; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x - w / 2, y - 9, w, 18, 9) : ctx.rect(x - w / 2, y - 9, w, 18); ctx.fill(); ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(212,168,75,.8)'; ctx.stroke(); ctx.fillStyle = '#f8fafc'; ctx.fillText(t, x, y + .5); ctx.restore(); }
/* Hole View only: soft canopy shading + dashed outlines for the LiDAR tree clusters along this hole, with compact height badges on the tallest / most relevant ones */
function drawTrees(h) { st.treeBadges = []; st.treePts = []; if (!TREES || !S.trees || !S.treeVis || st.greenView) return; const Z = treesFor(h); if (!Z.length) return;
  ctx.save(); ctx.lineJoin = 'round';
  for (const z of Z) { const sm = z._sm || (z._sm = [chaikin(z.ring)]), t = Math.min(1, z.h / 30); polyPath(ctx, sm); ctx.fillStyle = 'rgba(8,16,14,' + (0.10 + 0.20 * t).toFixed(2) + ')'; ctx.fill(); ctx.strokeStyle = 'rgba(248,250,252,' + (0.18 + 0.22 * t).toFixed(2) + ')'; ctx.lineWidth = 1; ctx.setLineDash([2, 4]); ctx.stroke(); }
  ctx.setLineDash([]); const ov = ovRects(); const cands = Z.filter(z => z.h >= 12).map(z => ({ z, sc: z.h * Math.sqrt(z.a) / (1 + project(h.line, h.cum, z.c[0], z.c[1]).d / 20) })).sort((a, b) => b.sc - a.sc), placed = [];
  for (const { z } of cands) { if (placed.length >= 6) break; const [sx, sy] = xy2s(z.c[0], z.c[1]);
    if (sx < 20 || sx > W - 20 || sy < 14 || sy > H - 14 || ov.some(r => rHit(r, [sx - 22, sy - 10, sx + 22, sy + 10], 3)) || placed.some(q => hyp(q[0] - sx, q[1] - sy) < 56)) continue;
    placed.push([sx, sy]); treeBadge(sx, sy, z.h); st.treeBadges.push(z.h); }
  st.treePts = placed;
  ctx.restore(); }
/* v14b item 9: which mapped features belong to THIS hole (closer to its routing line than to any other hole's). Everything else is drawn under the spotlight mask. */
function featOwn(h) { if (h._fown) return h._fown; const others = HOLES.filter(o => o !== h), m = new Map();
  const dOf = (o, p) => project(o.line, o.cum, p[0], p[1]).d;
  const own = f => { const c = f._c || (f._c = centroid(f.rings[0])), d = dOf(h, c); if (d > 70) return false; for (const o of others) if (dOf(o, c) < d - 4) return false; return true; };
  return (h._fown = f => { if (!f) return true; let v = m.get(f); if (v === undefined) { v = own(f); m.set(f, v); } return v; }); }
function draw() {
  if (!C || !DEM || !st.ball || !st.calc || !W || st.anim || st.gx) return; computeView(); renderBg();
  const h = curHole(), c = st.calc, F = C.features; ctx.setTransform(MAP_DPR, 0, 0, MAP_DPR, 0, 0); ctx.clearRect(0, 0, W, H); ctx.drawImage(bg, 0, 0, W, H);
  if (octx) { ctx = octx; ctx.setTransform(DPR, 0, 0, DPR, 0, 0); ctx.clearRect(0, 0, W, H); ov.classList.remove('anim'); }   // v16: vectors + labels go on the crisp overlay layer
  try { if (st.courseView) drawCourseOverview(); else drawVectors(h, c, F); } finally { LQ = null; ctx = baseCtx || ctx; } }
function drawVectors(h, c, F) {
  LQ = st.greenView ? null : [];
  const fill = (rings, col, stroke, lw) => { polyPath(ctx, rings); ctx.fillStyle = col; ctx.fill('evenodd'); if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 1; ctx.stroke(); } };
  const AE = !!st.aerial, GV = !!st.greenView, own = featOwn(h), it = intelFor(h); st.depthPills = 0; st.gvPills = [];
  const onScr = (x, y) => x > 24 && x < W - 24 && y > 14 && y < H - 14;
  const drawFeat = mine => { const pick = f => GV || own(f) === mine;   // Green View: everything is close and relevant, draw it all crisp
    if (!AE) for (const i of h.n_fairway) if (pick(F.fairway[i])) fill(F.fairway[i].rings, 'rgba(120,230,100,.30)');
    for (const i of h.n_tee) if (pick(F.tee[i])) fill(F.tee[i].rings, AE ? 'rgba(255,255,255,.10)' : 'rgba(40,160,70,.85)', AE ? 'rgba(255,255,255,.6)' : '#0c4a1b', 1);
    for (const i of h.n_water) if (pick(F.water[i])) fill(F.water[i].rings, AE ? 'rgba(60,140,235,.18)' : 'rgba(60,140,235,.82)', '#bfe0ff', 1.5);
    for (const i of h.n_green) if (i === h.green ? mine || GV : pick(F.green[i])) fill(F.green[i].rings, AE ? (i === h.green ? 'rgba(255,255,255,.08)' : 'rgba(255,255,255,.04)') : (i === h.green ? 'rgba(80,240,100,.92)' : 'rgba(80,240,100,.5)'), AE ? 'rgba(255,255,255,.8)' : '#0d6a22', AE ? 1.2 : 1.5);
    for (const b of it.bunkers) { if (!pick(b.f)) continue; const dep = b.bi.ok ? b.bi.depth : 0, tier = dep >= 1.2 ? 2 : dep >= 0.6 ? 1 : 0, sm = smoothRings(b.f);
      ctx.save(); polyPath(ctx, sm); ctx.fillStyle = AE ? 'rgba(255,236,170,.12)' : 'rgba(240,222,160,.96)'; ctx.fill('evenodd');   // depth-graded inner shadow, clipped to the curved shape
      if (dep > 0) { ctx.clip('evenodd'); ctx.lineJoin = 'round'; const a = [[.10, 5, .14, 1.6], [.18, 8, .24, 2.4], [.28, 11, .42, 3.4]][tier];
        ctx.strokeStyle = 'rgba(70,40,5,' + a[0] + ')'; ctx.lineWidth = 2 * a[1]; ctx.stroke(); ctx.strokeStyle = 'rgba(50,28,0,' + a[2] + ')'; ctx.lineWidth = 2 * a[3]; ctx.stroke(); }
      ctx.restore();
      polyPath(ctx, sm); ctx.lineJoin = 'round'; ctx.strokeStyle = AE ? 'rgba(214,184,120,.85)' : '#b59a58'; ctx.lineWidth = 1.1 + .5 * tier; ctx.stroke();   // subtle warm sand edge
      if (tier === 2 && b.bi.ok && b.bi.steep !== false) { const gx = h.gc[0], gy = h.gc[1]; ctx.save(); ctx.strokeStyle = 'rgba(255,250,225,.9)'; ctx.lineWidth = 1.8; ctx.lineCap = 'round';   // crisp lip highlight on the green-facing rim
        for (const r of sm) { let ar = 0; for (let k = 0; k < r.length; k++) { const p = r[k], q = r[(k + 1) % r.length]; ar += p[0] * q[1] - q[0] * p[1]; } const sg = ar > 0 ? 1 : -1;
          for (let k = 0; k < r.length; k++) { const p = r[k], q = r[(k + 1) % r.length], ex = q[0] - p[0], ey = q[1] - p[1], L = hyp(ex, ey) || 1, nx = sg * ey / L, ny = -sg * ex / L, mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2, gl = hyp(gx - mx, gy - my) || 1;
            if (nx * (gx - mx) / gl + ny * (gy - my) / gl > .55) { const [x1, y1] = xy2s(p[0], p[1]), [x2, y2] = xy2s(q[0], q[1]); ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); } } } ctx.restore(); }
      // v14b: bunker depth pills only in Green View, or on Hole View when the golfer turns "Bunker depths" on (the depth always feeds the caddie maths)
      if (mine && (GV || S.bunkerVis) && dep >= (GV ? 0.8 : 0.5)) { const cc = centroid(b.f.rings[0]), [bx, by] = xy2s(cc[0], cc[1]); if (onScr(bx, by)) { st.gvPills.push(label(ctx, dep.toFixed(1) + 'm', bx, by, { sz: 10, bg: 'rgba(60,34,0,.6)', fg: '#ffeab0' })); st.depthPills++; } } }
    if (mine && S.lidarBunkers && (GV || S.bunkerVis)) for (const d of it.lid) { const [tx_, ty_] = xy2s(d.c[0], d.c[1]); if (GV && !onScr(tx_, ty_)) continue;
      polyPath(ctx, d.rings); ctx.fillStyle = 'rgba(255,170,40,.07)'; ctx.fill(); ctx.setLineDash([5, 4]); ctx.strokeStyle = d.depth >= 0.6 ? 'rgba(255,176,40,.9)' : 'rgba(255,176,40,.55)'; ctx.lineWidth = 1.5; ctx.stroke(); ctx.setLineDash([]);   // shallow dips (<0.6 m) are drawn fainter: lower confidence
      if (onScr(tx_, ty_)) { st.gvPills.push(label(ctx, '~' + d.depth.toFixed(1) + 'm', tx_, ty_, { sz: 10, bg: 'rgba(60,34,0,.62)', fg: '#ffc766' })); st.depthPills++; } } };
  if (!GV && !st.gxLive) {   // neighbouring holes: render into a layer clipped by the hole spotlight, so their tees / greens / bunkers never sit crisp on top of the dimmed, blurred surroundings (skipped mid-gesture for 60fps)
    const oc = draw._oc || (draw._oc = document.createElement('canvas')); const ow = ctx.canvas.width, oh = ctx.canvas.height; if (oc.width !== ow || oc.height !== oh) { oc.width = ow; oc.height = oh; }
    const og = oc.getContext('2d'), main = ctx; og.setTransform(1, 0, 0, 1, 0, 0); og.clearRect(0, 0, oc.width, oc.height); og.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx = og; try { drawFeat(false); } finally { ctx = main; }
    if (st.maskCv) { og.setTransform(1, 0, 0, 1, 0, 0); og.globalCompositeOperation = 'destination-in';
      if (st.gxLive && G.v0 && view) { const RS = st.maskCv.width / W, kk = view.sc / G.v0.sc, yc = YC(); og.setTransform(DPR * kk, 0, 0, DPR * kk, DPR * (W / 2 - kk * W / 2 + (G.v0.cu - view.cu) * view.sc), DPR * (yc - kk * yc - (G.v0.cv - view.cv) * view.sc)); og.drawImage(st.maskCv, 0, 0, W, H); }
      else og.drawImage(st.maskCv, 0, 0, oc.width, oc.height);
      og.globalCompositeOperation = 'source-over'; }
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = .45; ctx.drawImage(oc, 0, 0); ctx.restore(); }
  drawFeat(true);
  // lidar green slope: full break-arrow grid + landing ring only in the green view; main view gets one tiny fall arrow beside the pin
  st.arrows = 0;
  const gs = h.slope;
  const BRK = pct => pct < 1.5 ? '#e6f4ff' : pct < 3 ? '#ffc23d' : '#ff6b57';
  const arrowAt = (sx, sy, fx, fy, len, lw, col, al) => { const x1_ = sx - fx * len / 2, y1_ = sy - fy * len / 2, x2 = sx + fx * len / 2, y2 = sy + fy * len / 2, hx = len * .4, a1 = Math.atan2(fy, fx); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const pass of [0, 1]) { ctx.strokeStyle = pass ? col : 'rgba(15,20,25,.75)'; ctx.globalAlpha = pass ? al : 1; ctx.lineWidth = pass ? lw : lw + 1.8;
      ctx.beginPath(); ctx.moveTo(x1_, y1_); ctx.lineTo(x2, y2); ctx.moveTo(x2 - hx * Math.cos(a1 - .6), y2 - hx * Math.sin(a1 - .6)); ctx.lineTo(x2, y2); ctx.lineTo(x2 - hx * Math.cos(a1 + .6), y2 - hx * Math.sin(a1 + .6)); ctx.stroke(); } ctx.globalAlpha = 1; ctx.lineCap = 'butt'; };
  draw.arrowAt = arrowAt; draw.BRK = BRK; st.treeBadges = []; st.arcs = 0; st.arcPts = []; st.arcDs = []; if (GV) { st.oval = null; st.aimLabel = null; drawGreenView(h); return; }
  drawTrees(h);
  const ov = ovRects(), noteH = (() => { const n = $('notes'); return n && n.style.display !== 'none' ? n.offsetHeight : 0; })(), NA = [W - 22, H - noteH - (noteH ? 46 : 26)];   // north arrow spot: bottom-right, above the caddie line
  // hole routing line
  ctx.setLineDash([5, 7]); ctx.strokeStyle = 'rgba(255,255,255,.42)'; ctx.lineWidth = 1.25; ctx.beginPath(); h.line.forEach((p, i) => { const [x, y] = xy2s(p[0], p[1]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); ctx.stroke(); ctx.setLineDash([]);
  // v14b: just two short dotted 100 / 150 yardage arcs around the pin (the 200 arc is gone), parked beside the fairway, never on the aim line / target / HUD / notes
  const [px0, py0] = xy2s(c.pinPt[0], c.pinPt[1]), P_B = xy2s(c.B[0], c.B[1]), P_A = xy2s(c.A[0], c.A[1]), P_L = xy2s(c.L[0], c.L[1]);
  if (S.arcVis) { const sd = (x, y, p, q) => { const dx = q[0] - p[0], dy = q[1] - p[1], l2 = dx * dx + dy * dy || 1, t = Math.max(0, Math.min(1, ((x - p[0]) * dx + (y - p[1]) * dy) / l2)); return hyp(x - p[0] - dx * t, y - p[1] - dy * t); };
    const pend = st.cur && hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y) > 3 ? xy2s(st.cur.x, st.cur.y) : null, mid = [(P_B[0] + P_L[0]) / 2 + 28, (P_B[1] + P_L[1]) / 2];
    const rects = ov.map(r => r.slice(0, 4)).concat([[NA[0] - 18, NA[1] - 26, W, NA[1] + 18]]);
    const ok = (x, y, pad) => x > pad && x < W - pad && y > pad + 4 && y < H - pad && !rects.some(r => x > r[0] - pad / 2 && x < r[2] + pad / 2 && y > r[1] - pad / 2 && y < r[3] + pad / 2) &&
      sd(x, y, P_B, P_A) > 30 && sd(x, y, P_A, P_L) > 30 && hyp(x - P_L[0], y - P_L[1]) > 44 && hyp(x - P_B[0], y - P_B[1]) > 30 && hyp(x - mid[0], y - mid[1]) > 46 && hyp(x - px0, y - py0) > 40 &&
      (!pend || (hyp(x - pend[0], y - pend[1]) > 34 && sd(x, y, P_B, pend) > 24)) && !(st.treePts || []).some(q => hyp(x - q[0], y - q[1]) < 36);
    const placed = []; let pref = 1;
    for (const d of [100, 150]) { const rm = isYd() ? d / YD : d, rs = rm * view.sc; if (rm > c.remRoute + 25 || rs < 30) continue;
      let lp = null; for (let i = 0; i < h.line.length - 1 && !lp; i++) { const a = h.line[i], b = h.line[i + 1], da = hyp(a[0] - c.pinPt[0], a[1] - c.pinPt[1]) - rm, db = hyp(b[0] - c.pinPt[0], b[1] - c.pinPt[1]) - rm;
        if (da * db <= 0 && da !== db) { const t = da / (da - db); lp = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; } }
      if (!lp) lp = atS(h.line, h.cum, Math.max(0, h.len - rm));
      const [lsx, lsy] = xy2s(lp[0], lp[1]), th0 = Math.atan2(lsy - py0, lsx - px0), hs = 40 / rs; let best = null;
      for (const off of [34, 50, 70, 92]) { for (const sd_ of [pref, -pref]) { const th = th0 + sd_ * (off * view.sc) / rs, pts = [-1, -.5, 0, .5, 1].map(k => [px0 + rs * Math.cos(th + k * hs), py0 + rs * Math.sin(th + k * hs)]);
          if (pts.every(p => ok(p[0], p[1], 14)) && [-28, 28].every(dx => ok(pts[2][0] + dx, pts[2][1], 8)) && !placed.some(q => hyp(q[0] - pts[2][0], q[1] - pts[2][1]) < 28)) { best = { th, sd_ }; break; } } if (best) break; }
      if (!best) continue; pref = best.sd_; const cx = px0 + rs * Math.cos(best.th), cy = py0 + rs * Math.sin(best.th); placed.push([cx, cy]); st.arcDs.push(d);
      const arcStroke = () => { ctx.beginPath(); ctx.arc(px0, py0, rs, best.th - hs, best.th + hs); ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.setLineDash([1.5, 5]); ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.stroke(); ctx.setLineDash([]); ctx.lineCap = 'butt'; };
      if (LQ) { const q = { o: { pri: 2 }, box: [cx - 16, cy - 10, cx + 16, cy + 10], draw: null }; q.draw = () => { arcStroke(); label(ctx, String(d), cx, cy, { sz: 11, w: '700', bg: 'rgba(15,20,25,.72)', now: 1 }); }; LQ.push(q); }
      else { arcStroke(); label(ctx, String(d), cx, cy, { sz: 11, w: '700', bg: 'rgba(15,20,25,.72)', pri: 2 }); } }
    st.arcs = placed.length; st.arcPts = placed; }
  // flag + tee
  const [tx, ty] = xy2s(h.tee[0], h.tee[1]), tsel = teeSel(), tsel59 = tsel, tcc = tsel ? teeCol(tsel)[2] : '#eab308'; st.teeScreen = [tx, ty];
  if (tsel && (h.teeSrc === 'pad' || h.teeSrc === 'pin')) {   // v59: colour-coded tee pin: filled disc, crisp white ring, soft dark edge so it reads on dark aerials
    ctx.beginPath(); ctx.arc(tx, ty, 8.6, 0, 7); ctx.strokeStyle = 'rgba(8,12,16,.55)'; ctx.lineWidth = 1.4; ctx.stroke();
    ctx.beginPath(); ctx.arc(tx, ty, 7.4, 0, 7); ctx.fillStyle = tcc; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.6; ctx.stroke();
    if (tsel === 'white') { ctx.beginPath(); ctx.arc(tx, ty, 5.4, 0, 7); ctx.strokeStyle = 'rgba(15,20,25,.35)'; ctx.lineWidth = 1; ctx.stroke(); }
  } else {
  ctx.beginPath(); ctx.arc(tx, ty, 7, 0, 7); ctx.fillStyle = tcc; ctx.fill(); ctx.strokeStyle = '#0f1419'; ctx.lineWidth = 2.5; ctx.stroke();
  ctx.beginPath(); ctx.arc(tx, ty, 10, 0, 7); ctx.strokeStyle = h.teeSrc === 'gps' ? '#38bdf8' : 'rgba(255,255,255,.9)'; ctx.lineWidth = 1.5; if (h.teeSrc === 'gps') ctx.setLineDash([3, 3]); ctx.stroke(); ctx.setLineDash([]); }
  const pinD = c.pinTap && st.target ? xy2s(st.target.x, st.target.y) : [px0, py0], [fx0, fy0] = pinD;   // a pin tapped in Green View is drawn where it was tapped
  ctx.beginPath(); ctx.moveTo(fx0, fy0); ctx.lineTo(fx0, fy0 - 24); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
  ctx.beginPath(); ctx.moveTo(fx0, fy0 - 24); ctx.lineTo(fx0 + 14, fy0 - 19); ctx.lineTo(fx0, fy0 - 14); ctx.fillStyle = '#ff3b30'; ctx.fill();
  ctx.beginPath(); ctx.arc(fx0, fy0, 4, 0, 7); ctx.fillStyle = '#000'; ctx.fill();
  if (gs && gs.pct >= GREEN_T && hyp(c.B[0] - h.gc[0], c.B[1] - h.gc[1]) <= 140) { const a0 = xy2s(0, 0), b0 = xy2s(gs.fall[0], gs.fall[1]), l0 = hyp(b0[0] - a0[0], b0[1] - a0[1]) || 1;
    arrowAt(px0 - 20, py0 - 10, (b0[0] - a0[0]) / l0, (b0[1] - a0[1]) / l0, 15, 2, BRK(gs.pct), .85); st.arrows = 1; }
  // dispersion ellipse (2 sigma) at the landing point + faint dashed start line shifted against the fade/draw
  { const ds = c.dsp, rvv = [c.d[1], -c.d[0]], ec = [c.L[0] + rvv[0] * (S.aimBias ? 0 : ds.bias), c.L[1] + rvv[1] * (S.aimBias ? 0 : ds.bias)], [ex, ey] = xy2s(ec[0], ec[1]), e2 = xy2s(ec[0] + c.d[0], ec[1] + c.d[1]), th = Math.atan2(e2[1] - ey, e2[0] - ex);
    const orx = Math.max(7, 2 * ds.depSd * view.sc), ory = Math.max(5, 2 * ds.sd * view.sc);   // v13c: dispersion OVAL — long axis along the shot line = carry spread, short axis across = lateral spread (2 sigma)
    st.oval = { cx: ex, cy: ey, rx: orx, ry: ory, rot: th, depSd: ds.depSd, latSd: ds.sd, club: c.rec && c.rec.n };
    ctx.save(); ctx.beginPath(); ctx.ellipse(ex, ey, orx, ory, th, 0, Math.PI * 2); ctx.fillStyle = 'rgba(234,179,8,.20)'; ctx.fill(); ctx.lineWidth = 4.2; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.stroke(); ctx.lineWidth = 2.2; ctx.strokeStyle = 'rgba(234,179,8,.95)'; ctx.stroke();
    ctx.beginPath(); ctx.ellipse(ex, ey, orx * .5, ory * .5, th, 0, Math.PI * 2); ctx.lineWidth = 1; ctx.setLineDash([2, 3]); ctx.strokeStyle = 'rgba(248,250,252,.6)'; ctx.stroke(); ctx.restore();
    if ((S.aimBias || c.risk) && Math.abs(c.biasAim) >= 0.7) { const [bx0, by0] = xy2s(c.B[0], c.B[1]), [a2x, a2y] = xy2s(c.A2[0], c.A2[1]); ctx.save(); ctx.setLineDash([7, 6]); ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(190,235,255,.7)'; ctx.beginPath(); ctx.moveTo(bx0, by0); ctx.lineTo(a2x, a2y); ctx.stroke(); ctx.setLineDash([]); ctx.fillStyle = 'rgba(190,235,255,.85)'; ctx.beginPath(); ctx.arc(a2x, a2y, 3.5, 0, 7); ctx.fill(); ctx.restore(); } }
  // aim line (ball -> aim point) and flight to landing target
  const [bx, by] = xy2s(c.B[0], c.B[1]), [ax, ay] = xy2s(c.A[0], c.A[1]), [lx, ly] = xy2s(c.L[0], c.L[1]);
  ctx.save(); ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(ax, ay); ctx.lineWidth = 6.5; ctx.strokeStyle = 'rgba(0,0,0,.68)'; ctx.stroke(); ctx.lineWidth = 4; ctx.strokeStyle = '#eab308'; ctx.stroke(); ctx.restore();   // v49: crisp dark halo, zero shadowBlur
  const ang = Math.atan2(ay - by, ax - bx); ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(ax - 14 * Math.cos(ang - .45), ay - 14 * Math.sin(ang - .45)); ctx.lineTo(ax - 14 * Math.cos(ang + .45), ay - 14 * Math.sin(ang + .45)); ctx.fillStyle = '#eab308'; ctx.fill();
  if (Math.hypot(ax - lx, ay - ly) > 4) { ctx.save(); ctx.setLineDash([3, 5]); ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(ax, ay); ctx.quadraticCurveTo((ax + lx) / 2, (ay + ly) / 2, lx, ly); ctx.lineWidth = 5.5; ctx.strokeStyle = 'rgba(0,0,0,.68)'; ctx.stroke(); ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.stroke(); ctx.restore(); }
  // distance along the shot (placed clear of the crosshair, HUD and notes)
  const dTxt = fmt(dU(c.dist)) + dUnit(), mdx = (bx + lx) / 2, mdy = (by + ly) / 2, dl = fitLabel(dTxt, 14, [[mdx + 30, mdy], [mdx - 30, mdy], [mdx + 30, mdy + 40], [mdx - 30, mdy - 40], [mdx + 30, mdy - 40], [mdx - 30, mdy + 40]], ov.map(r => r.slice(0, 4)).concat([[lx, ly, 26], [bx, by, 16]], (st.treePts || []).map(q => [q[0] - 24, q[1] - 11, q[0] + 24, q[1] + 11]), (st.arcPts || []).map(q => [q[0], q[1], 22])));
  st.aimLabel = null;
  if (Math.abs(c.aimShift) >= 0.8 && hyp(ax - lx, ay - ly) > 6) { const ga = Math.atan2(ly - ay, lx - ax), tip = [lx - 14 * Math.cos(ga), ly - 14 * Math.sin(ga)];   // wind-adjusted aim: where to point (AIM) vs where the ball finishes
    ctx.save(); ctx.fillStyle = '#f8fafc'; ctx.beginPath(); ctx.moveTo(tip[0], tip[1]); ctx.lineTo(tip[0] - 9 * Math.cos(ga - .5), tip[1] - 9 * Math.sin(ga - .5)); ctx.lineTo(tip[0] - 9 * Math.cos(ga + .5), tip[1] - 9 * Math.sin(ga + .5)); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.arc(ax, ay, 6, 0, 7); ctx.fillStyle = 'rgba(15,20,25,.85)'; ctx.fill(); ctx.lineWidth = 2.5; ctx.strokeStyle = '#eab308'; ctx.stroke(); ctx.restore();
    // v14b: the AIM label never sits on the target crosshair, the ball path, the HUD or the notes: try spots around the aim marker, away from the landing target first
    const at = 'AIM ' + (c.aimShift > 0 ? '←' : '→') + ' ' + fmt(dU(Math.abs(c.aimShift))) + dUnit(), away = lx >= ax ? -1 : 1;
    ctx.font = '800 11px -apple-system,BlinkMacSystemFont,Helvetica,sans-serif'; const hw = ctx.measureText(at).width / 2 + 6;
    const cand = [[ax + away * (hw + 12), ay], [ax + away * (hw + 10), ay - 22], [ax + away * (hw + 10), ay + 22], [ax, ay - 34], [ax, ay + 36], [ax - away * (hw + 30), ay - 30], [ax - away * (hw + 30), ay + 30]];
    const avoid = ov.map(r => r.slice(0, 4)).concat([[lx, ly, 25], [ax, ay, 9], [bx, by, 16]], dl ? [dl.r] : [], (st.treePts || []).map(q => [q[0] - 24, q[1] - 11, q[0] + 24, q[1] + 11]), (st.arcPts || []).map(q => [q[0], q[1], 22])), fl = fitLabel(at, 11, cand, avoid);
    if (fl) { label(ctx, at, fl.x, fl.y, { sz: 11, fg: '#eab308', pri: 4 }); st.aimLabel = { r: fl.r, cross: [lx, ly, 19] }; } }
  // target marker
  ctx.save(); ctx.lineWidth = 5.5; ctx.strokeStyle = 'rgba(0,0,0,.68)'; ctx.beginPath(); ctx.arc(lx, ly, 12, 0, 7); ctx.stroke(); [[-19, 0, -9, 0], [9, 0, 19, 0], [0, -19, 0, -9], [0, 9, 0, 19]].forEach(([a, b, cc, d]) => { ctx.beginPath(); ctx.moveTo(lx + a, ly + b); ctx.lineTo(lx + cc, ly + d); ctx.stroke(); }); ctx.restore();   // v49 crisp halo
  ctx.lineWidth = 3; ctx.strokeStyle = '#ff9f0a'; ctx.beginPath(); ctx.arc(lx, ly, 12, 0, 7); ctx.stroke(); ctx.beginPath(); ctx.arc(lx, ly, 3, 0, 7); ctx.fillStyle = '#ff9f0a'; ctx.fill();
  [[-19, 0, -9, 0], [9, 0, 19, 0], [0, -19, 0, -9], [0, 9, 0, 19]].forEach(([a, b, cc, d]) => { ctx.beginPath(); ctx.moveTo(lx + a, ly + b); ctx.lineTo(lx + cc, ly + d); ctx.stroke(); });
  st.cross = [lx, ly, 19];
  if (dl) label(ctx, dTxt, dl.x, dl.y, { fg: '#eab308', sz: 14, pri: 3 });
  // logged shot trail
  const hr = R.holes[S.hole];
  if (hr) hr.shots.forEach((sh, i) => { const [x1, y1] = xy2s(sh.fx, sh.fy), [x2, y2] = xy2s(sh.tx, sh.ty), last = i === hr.shots.length - 1;
    ctx.save(); ctx.lineCap = 'round'; ctx.setLineDash(last ? [] : [8, 5]); ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.lineWidth = 5.5; ctx.strokeStyle = 'rgba(0,0,0,.68)'; ctx.stroke(); ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.stroke(); ctx.restore(); ctx.setLineDash([]);
    label(ctx, fmt(dU(sh.m)) + dUnit(), (x1 + x2) / 2 - 24, (y1 + y2) / 2, { sz: 12, fg: '#fff', pri: 3.5 }); });
  if (hr) hr.shots.forEach((sh, i) => { const [x2, y2] = xy2s(sh.tx, sh.ty); ctx.beginPath(); ctx.arc(x2, y2, 10, 0, 7); ctx.fillStyle = '#e8412f'; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.font = '800 12px -apple-system,BlinkMacSystemFont,Helvetica,sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(i + 1), x2, y2 + 1); });
  // pending ball position (GPS / tapped) before it is marked
  if (st.cur && hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y) > 3) { const [cx, cy] = xy2s(st.cur.x, st.cur.y), gps = st.cur.src === 'gps';
    ctx.save(); ctx.setLineDash([4, 5]); ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(cx, cy); ctx.lineWidth = 5; ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke(); ctx.lineWidth = 2.5; ctx.strokeStyle = '#6bd0ff'; ctx.stroke(); ctx.restore(); ctx.setLineDash([]);
    if (st.cur.acc && gps) { ctx.beginPath(); ctx.arc(cx, cy, Math.max(8, st.cur.acc * view.sc), 0, 7); ctx.fillStyle = 'rgba(80,160,255,.22)'; ctx.fill(); }
    ctx.beginPath(); ctx.arc(cx, cy, 9, 0, 7); ctx.fillStyle = gps ? '#2f8cff' : '#fff'; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = gps ? '#fff' : '#2f8cff'; ctx.stroke();
    label(ctx, fmt(dU(hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y))) + dUnit(), cx + 34, cy - 14, { fg: '#6bd0ff', sz: 13, pri: 5 }); }
  // current lie
  if (hr && hr.shots.length) { ctx.beginPath(); ctx.arc(bx, by, 14, 0, 7); ctx.lineWidth = 3; ctx.strokeStyle = '#eab308'; ctx.stroke(); } else { ctx.beginPath(); ctx.arc(bx, by, 7, 0, 7); ctx.fillStyle = '#fff'; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = '#eab308'; ctx.stroke(); }
  // v59: the gold ball ring is drawn on top of the tee; repaint the colour-coded tee pin above it when the ball is still on the tee
  if (tsel59 && (h.teeSrc === 'pad' || h.teeSrc === 'pin') && Math.hypot(c.B[0] - h.tee[0], c.B[1] - h.tee[1]) < 1.5) {
    const tcc2 = teeCol(tsel59)[2];
    ctx.beginPath(); ctx.arc(tx, ty, 9.0, 0, 7); ctx.strokeStyle = 'rgba(8,12,16,.6)'; ctx.lineWidth = 1.4; ctx.stroke();
    ctx.beginPath(); ctx.arc(tx, ty, 7.6, 0, 7); ctx.fillStyle = tcc2; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.8; ctx.stroke();
    if (tsel59 === 'white') { ctx.beginPath(); ctx.arc(tx, ty, 5.2, 0, 7); ctx.strokeStyle = 'rgba(15,20,25,.28)'; ctx.lineWidth = 1; ctx.stroke(); }
  }
  // small north arrow (the map is rotated to play up the screen), tucked bottom-right above the caddie line. No scale bar: the 100 / 150 arcs do that job.
  const na = -h.ang; ctx.save(); ctx.translate(NA[0], NA[1]); ctx.rotate(na); ctx.beginPath(); ctx.moveTo(0, -11); ctx.lineTo(5, 5); ctx.lineTo(0, 1.5); ctx.lineTo(-5, 5); ctx.closePath(); ctx.lineWidth = 2.4; ctx.strokeStyle = 'rgba(0,0,0,.62)'; ctx.stroke(); ctx.fillStyle = 'rgba(248,250,252,.94)'; ctx.fill(); ctx.restore();
  ctx.fillStyle = 'rgba(248,250,252,.85)'; ctx.font = '700 9.5px -apple-system,BlinkMacSystemFont,Helvetica,sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('N', NA[0] + Math.sin(na) * 18, NA[1] - Math.cos(na) * 18);
  if (st.pin && st.pin.p) { const [qx, qy] = xy2s(st.pin.p[0], st.pin.p[1]); st.pinScreen = [qx, qy]; ctx.save(); ctx.beginPath(); ctx.arc(qx, qy, 17, 0, 7); ctx.fillStyle = 'rgba(15,20,25,.5)'; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = '#eab308'; ctx.stroke();
    ctx.beginPath(); ctx.arc(qx, qy, 8, 0, 7); ctx.fillStyle = teeCol(st.pin.col)[2]; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke(); ctx.restore(); }
  // collision pass: markers / target / flag / tee / HUD boxes are fixed obstacles; labels fight for the rest by priority
  { const cr = (x, y, r) => [x - r, y - r, x + r, y + r], OB = ov.map(r => r.slice(0, 4)).concat([cr(lx, ly, 20), cr(bx, by, 15), cr(tx, ty, 12), [fx0 - 6, fy0 - 27, fx0 + 17, fy0 + 6]]);
    if (hr) hr.shots.forEach(sh => { const [x2, y2] = xy2s(sh.tx, sh.ty); OB.push(cr(x2, y2, 11)); });
    if (st.cur && hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y) > 3) { const [cx, cy] = xy2s(st.cur.x, st.cur.y); OB.push(cr(cx, cy, 10)); }
    if (st.pin && st.pin.p) OB.push(cr(st.pinScreen[0], st.pinScreen[1], 18));
    flushLabels(OB); }
}

/* ---------- UI render ---------- */
/* v14b: crisp 1.5px SF-Symbol-style line icons (no emoji anywhere in the UI) */
const ICON = { chevR: '<path d="M9.5 5.5 16 12l-6.5 6.5"/>', chevD: '<path d="m7 10 5 5 5-5"/>', check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>', loc: '<path d="M20 4 4 10.6l7 2.4 2.4 7z"/>', reset: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 4.5v4h4"/>',
  down: '<path d="M12 4v11"/><path d="m7 10.5 5 5 5-5"/><path d="M5 20h14"/>', pin: '<circle cx="12" cy="9" r="3.5"/><path d="M12 12.5V21"/>', share: '<path d="M12 15V4"/><path d="m7.5 8.5 4.5-4.5 4.5 4.5"/><path d="M5 13v5.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V13"/>',
  x: '<path d="m6.5 6.5 11 11M17.5 6.5l-11 11"/>', refresh: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4h-4"/>', flag: '<path d="M7 21V3.5"/><path d="M7 4h10.5l-2.8 3.7 2.8 3.7H7"/>' };
const ico = (n, cls) => '<svg class="ico' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" aria-hidden="true">' + ICON[n] + '</svg>';

function updateHeader() { const h = curHole(); $('hno').textContent = h.ref; $('hsub').textContent = 'Par ' + scPar(h, teeSel()) + ' · ' + fmt(dU(dispLen(h))) + ' ' + dUnit(); renderTeeDot(); renderWindPill();
  const m = summ(), sc = $('scorechip'); sc.hidden = !m.thru; sc.innerHTML = m.thru ? '<b>' + relStr(m.d) + '</b><small>thru ' + m.thru + '</small>' : ''; }
function breakdown(c) { const u = v => sg(dU(v / YD)), parts = [u(c.slopeAdj) + ' slope', u(c.windAdj + c.crossAdj) + ' wind'], r = v => Math.round(dU(v / YD)) !== 0;
  if (r(c.tempAdj)) parts.push(u(c.tempAdj) + (c.air.c >= 21 ? ' warm' : c.air.c <= 19 ? ' cold' : ' air')); if (r(c.lieAdj)) parts.push(u(c.lieAdj) + ' ' + c.lie); if (r(c.condAdj)) parts.push(u(c.condAdj) + ' ' + c.cond); if (r(c.lieSlAdj)) parts.push(u(c.lieSlAdj) + (c.lieSlAdj > 0 ? ' uphill' : ' downhill'));
  return parts.join(' '); }
function cls(v) { return v > 0.5 ? 'up' : v < -0.5 ? 'down' : ''; }
function detailsHTML() {
  const c = st.calc;
  const side = c.cross >= 0 ? 'right' : 'left', aimOff = -(c.aimShift + c.biasAim), aimSide = aimOff >= 0 ? 'right' : 'left';
  let html = '<div class="card" style="margin:0 0 8px"><div class="row"><span>Distance to ' + (c.mode === 'target' ? 'target' : c.mode === 'tee' ? 'landing spot' : 'middle of green') + '</span><b>' + fmt(dU(c.dist)) + ' ' + dUnit() + '</b></div>' +
    '<div class="row"><span>Elevation ' + (c.dz >= 0 ? 'rise' : 'drop') + '</span><b class="' + cls(c.dz) + '">' + sg(c.dz, 1) + ' m → ' + sg(dU(c.slopeAdj / YD)) + ' ' + dUnit() + '</b></div>' +
    '<div class="row"><span>Wind / air</span><b class="' + cls(c.windAdj + c.crossAdj + c.tempAdj) + '">' + sg(dU((c.windAdj + c.crossAdj + c.tempAdj) / YD)) + ' ' + dUnit() + '</b></div>' +
    '<div class="row"><span>Wind ' + compass(c.wind.from) + ' · ' + (c.head >= 0 ? 'head ' : 'tail ') + fmt(wU(Math.abs(c.head) / MPH)) + ' · cross ' + fmt(wU(Math.abs(c.cross) / MPH)) + ' ' + wUnit() + '</span><b>' + (Math.abs(c.drift) < 0.5 ? 'no drift' : fmt(dU(Math.abs(c.drift))) + ' ' + dUnit() + (c.drift > 0 ? ' R' : ' L')) + '</b></div>' + (c.tree ? '<div class="row"><span class="' + (c.tree.kind === 'tough' ? 'up' : '') + '">' + c.tree.text + '</span></div>' : '') +
    (c.lieS ? '<div class="row"><span>' + c.lieS.text + '</span><b>' + (c.lieS.lat ? fmt(dU(Math.abs(c.lieS.lat))) + ' ' + dUnit() + ' ' + (c.lieS.lat > 0 ? 'R' : 'L') : sg(dU(c.lieSlAdj / YD)) + ' ' + dUnit()) + '</b></div>' : '') + '<div class="row"><span>Course ' + cap(c.cond) + ' · Lie ' + cap(c.lie) + '</span><b class="' + cls(c.lieAdj + c.condAdj) + '">' + sg(dU((c.lieAdj + c.condAdj) / YD)) + ' ' + dUnit() + '</b></div>' +
    '<div class="row"><span>Aim ' + (S.aimBias && S.shape !== 'straight' ? '(' + SHAPES[S.shape] + ') ' : '') + '</span><b>' + (Math.abs(aimOff) < 1 ? 'at target' : fmt(Math.abs(dU(aimOff))) + ' ' + dUnit() + ' ' + aimSide) + '</b></div>' +
    '<div class="row"><span>Bearing</span><b>' + fmt(c.bear) + '°</b></div>' +
    '<div class="row"><span>Ball ' + fmt(c.zB, 1) + ' m → target ' + fmt(c.zB + c.dz, 1) + ' m</span><b class="dim">' + (st.ball.src === 'mark' ? 'last mark' : 'tee') + '</b></div>' +
    (c.notes.length ? '<div class="row"><span class="dim">' + c.notes.join('; ') + '</span></div>' : '') + '</div>';
  html += '<div class="card" style="margin:0"><h3>Hazards from ball (' + dUnit() + ')</h3>';
  html += c.hz.length ? c.hz.map(z => '<div class="haz"><span class="' + (z.kind === 'water' ? 'w' : 'b') + '">' + (z.kind === 'water' ? 'Water' : z.lidar ? 'Possible bunker ~' + z.bi.depth.toFixed(1) + 'm' : bunkerTxt(z.bi)) + ' · ' + (z.inline ? 'on line' : z.side === 'L' ? 'left' : 'right') + '</span><b>' + fmt(dU(z.near)) + ' / ' + fmt(dU(z.far)) + '</b></div>').join('') : '<div class="dim">None mapped near the shot line</div>';
  return html + '</div>'; }
const SHAPES = { draw: 'Draw', straight: 'Straight', slight: 'Slight fade', fade: 'Fade' };
const abbr = n => n === 'Driver' ? 'Dr' : n.replace(/^(\d) Wood$/, '$1W').replace(/^(\d) Iron$/, '$1i');
const LIES = ['fairway', 'rough', 'bunker'];
const nearGreen = () => { const h = curHole(), p = st.cur || st.ball; return !!p && (inPoly(p.x, p.y, h.gr) || hyp(p.x - h.gc[0], p.y - h.gc[1]) <= 20); };
function parName(d) { return d <= -3 ? 'Albatross' : d === -2 ? 'Eagle' : d === -1 ? 'Birdie' : d === 0 ? 'Par' : d === 1 ? 'Bogey' : d === 2 ? 'Double' : '+' + d; }
function updatePanel() {
  const c = st.calc, h = curHole(), ho = hdOf(S.hole);
  const lab = c.mode === 'tee' ? (st.ball.src === 'tee' ? 'Tee shot' : 'Lay-up') : c.mode === 'target' && !c.pinTap ? 'To target' : 'To pin';
  $('hud').innerHTML = '<div class="pl">' + lab + ' · plays like</div><div class="row1"><span class="num">' + fmt(dU(c.plays / YD)) + '<small>' + dUnit() + '</small></span>' +
    '<span class="club">' + (c.rec ? abbr(c.rec.n) : '–') + (c.short ? '+' : '') + '</span></div>' + (c.tip && c.tip.hint ? '<div class="gh">' + c.tip.hint + '</div>' : '');
  /* v14b: ONE short plain-English caddie call (two lines at most). Weather / turf / lie are automatic and silent unless they change the shot. */
  const lines = [];
  const ln = c.notes.find(x => /^(Rough|Greenside|Fairway bunker)/.test(x)); if (ln) lines.push('<div class="nt lie">' + ln + '</div>');
  if (c.mode === 'tee') { if (c.roll) lines.push('<div class="' + (c.rollWarn ? 'warn' : 'nt') + '">' + (c.roll > 0 ? 'Firm: +' : 'Wet: −') + fmt(Math.abs(dU(c.roll))) + ' ' + dUnit() + ' rollout' + (c.rollWarn ? ' · ' + c.rollWarn.replace(/^Firm: /, '').replace(/^rollout /, '') : '') + '</div>'); }
  else { const a = c.notes.find(x => /^(Firm: land|Wet:)/.test(x)); if (a) lines.push('<div class="nt">' + a + '</div>'); }
  const wl = Math.abs(c.drift) >= 1.5 ? '<div class="nt wnd">Wind ' + (c.cross >= 0 ? 'left to right ' : 'right to left ') + fmt(wU(Math.abs(c.cross) / MPH)) + ' ' + wUnit() + ' · aim ' + fmt(dU(Math.abs(c.drift))) + ' ' + dUnit() + (c.drift > 0 ? ' left' : ' right') + '</div>' : '';
  const nb = $('notes'); const pri = lines.find(l => /class="(tip|warn|nt lie)"/.test(l)) || lines[0], out = [];
  if (c.blind) out.push('<div class="tr blind">' + c.blind.text + (c.miss ? ' Safe miss ' + c.miss + '.' : '') + '</div>');
  if (c.risk) out.push('<div class="tr risk">' + c.risk.text + '</div>');
  else if (c.miss && !c.blind && (c.mode !== 'tee' || c.dist >= 90)) out.push('<div class="tr miss">Safe miss ' + c.miss + '</div>');
  if (c.tree && (S.treeVis || c.tree.kind === 'tough')) out.push('<div class="tr ' + c.tree.kind + '">' + c.tree.text + '</div>');   // tree-height notes only when the golfer turns Tree heights on (the clearance maths always runs)
  if (c.bank && !/class="warn"/.test(pri || '')) out.push('<div class="tr bank">' + c.bank.text + '</div>');
  if (c.strat) out.push('<div class="tr strat ' + c.strat.kind + '">' + c.strat.text + '</div>');
  if (c.ns) out.push('<div class="tr ns' + (c.ns.ff ? ' ff' : '') + '">' + c.ns.text + '</div>');
  if (c.lieS) out.push('<div class="tr lieS">' + c.lieS.text + '</div>');
  if (c.gf && c.mode !== 'tee' && !(c.ns && c.ns.ff)) { const t = gfText({ tier: c.gf.tier, ff: c.ns ? null : c.gf.ff }, true); if (t && !c.ns) out.push('<div class="tr gf">' + t + '</div>'); }
  if (pri) out.push(pri); else if (wl) out.push(wl);
  nb.innerHTML = out.slice(0, 2).join(''); nb.style.display = out.length ? 'block' : 'none';
  const b = $('badge'), cu = st.cur; const msg = st.test ? 'Ball placed by tap' : st.place === 'target' ? 'Tap sets target' : cu && cu.src === 'gps' ? 'GPS ±' + Math.round(cu.acc || 0) + ' m' : (st.gps ? 'GPS off course' : 'No GPS · tap map');
  b.style.display = msg ? '' : 'none'; b.textContent = msg; b.className = 'badge' + (cu && cu.src === 'gps' ? ' on' : ''); renderTeePill();
  // control row
  const club = st.club || (c.rec ? c.rec.n : '–'); $('clubname').textContent = club + (!st.club && c.short ? '+' : '');
  const n = ho.shots.length + 1, mv = st.cur ? hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y) : 0;
  $('marktxt').textContent = 'Mark Ball (Shot ' + n + ')'; $('marksub').textContent = ho.done ? 'Hole finished · ' + ho.strokes + ' strokes' : (mv > 3 ? 'ball is ' + fmt(dU(mv)) + ' ' + dUnit() + ' away' : '');
  $('marksub').style.display = $('marksub').textContent ? 'block' : 'none';
  if (typeof renderResetBtn === 'function') renderResetBtn();
  renderLast(); }
function renderLast() { const ho = hdOf(S.hole), el = $('lastshot'), pb = $('puttbar'), n = ho.shots.length, s = ho.shots[n - 1];
  const showPutt = !ho.done && nearGreen();
  pb.hidden = !showPutt; if (showPutt) pb.innerHTML = '<b>Putts</b>' + [0, 1, 2, 3, 4].map(v => '<button class="pb" data-putt="' + v + '">' + (v === 4 ? '4+' : v) + '</button>').join('');
  el.hidden = showPutt || !n; if (el.hidden) return;
  el.className = 'strip lastshot' + (s.bad ? ' isbad' : '');
  el.innerHTML = '<span><b>Shot ' + s.n + '</b> · ' + abbr(s.club) + ' · ' + fmt(dU(s.m)) + ' ' + dUnit() + (typeof s.lat === 'number' && Math.abs(s.lat) >= 1 ? ' · ' + fmt(dU(Math.abs(s.lat))) + ' ' + dUnit() + (s.lat > 0 ? ' R' : ' L') : '') + '</span><button id="btn-undo" class="sec">Undo</button>'; }
function toggleBad(hole, i) { const s = hdOf(hole).shots[i]; if (!s) return; s.bad = !s.bad; if (!s.bad) delete s.bad; saveR(); update(); renderSetupIfOpen(); toast(s.bad ? 'Bad shot: counts for score, not club average' : 'Shot counted in club average again'); }
const renderSetupIfOpen = () => { if ($('v-setup').classList.contains('active')) renderSetup(); };
const compass = d => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(d / 45) % 8] + ' ' + Math.round(d) + '°';
function update() { if (!C || !DEM || !st.ball) return; if (st.gx) { st.gxPend = true; return; } if (st.greenView && st.gvKey !== CID + ':' + S.hole) st.greenView = false; $('mapwrap').classList.toggle('gv', !!st.greenView); compute(); updateHeader(); updatePanel(); draw(); if ($('v-score').classList.contains('active')) renderScore(); }
S.zoom = 'hole';

/* ---------- v13: wind pill / wind sheet, tee card, admin tee-pin tool ---------- */
const holeBearing = h => (h.ang * 180 / Math.PI + 360) % 360;
function renderWindPill() { const el = $('windpill'); if (!el || !HOLES.length) return; const w = windNow(), h = curHole(), none = w.src === 'none', man = S.windMode === 'manual' || /manual/.test(w.src), live = !man && st.wxStatus === 'live' && !!st.wx;
  $('warr').style.transform = 'rotate(' + (((w.from + 180) - holeBearing(h) + 360) % 360).toFixed(0) + 'deg)'; $('wtxt').textContent = none ? '– ' + wUnit() : fmt(wU(w.ms)) + ' ' + wUnit();
  el.className = 'windpill ' + (none ? 'none' : man ? 'man' : live ? 'live' : 'stale'); el.title = none ? 'Wind: no data yet' : (man ? 'Manual wind' : live ? 'Live wind' : 'Wind (' + w.src + ')') + ' from ' + compass(w.from); }
function openWind() { sh = { t: 'wind' }; const w = windNow(), c = st.calc, h = curHole(), man = S.windMode === 'manual' || /manual/.test(w.src), age = st.wx ? Math.round((Date.now() - st.wx.t) / 60000) : null;
  const status = man ? 'Manual override' : st.wxStatus === 'live' ? 'Automatic · updated ' + (age < 1 ? 'just now' : age + ' min ago') : st.wxStatus === 'Updating…' ? 'Updating…' : st.wx ? 'Automatic · cached' : 'Automatic · waiting for data', rel = ((w.from + 180) - holeBearing(h) + 360) % 360;
  const a = airNow(), r = rain48(), cond = condNow(), k = c && Math.round(dU(c.tempAdj / YD)) !== 0 ? ' · ' + sg(dU(c.tempAdj / YD)) + ' ' + dUnit() : '';
  openSheet('<h2>Weather</h2><div class="wsub">' + esc(status) + '</div><div class="wbig"><span class="warr big" style="transform:rotate(' + rel.toFixed(0) + 'deg)"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19.5V5"/><path d="m6.5 10.5 5.5-5.5 5.5 5.5"/></svg></span><div><b id="wbigv">' + fmt(wU(w.ms)) + ' ' + wUnit() + '</b><small>' + (w.gust != null && !man ? 'gusts ' + fmt(wU(w.gust)) + ' ' + wUnit() + ' · ' : '') + 'from ' + compass(w.from) + '</small></div></div>' +
    '<div class="group">' + (c ? '<div class="row"><span>This shot</span><b>' + (c.head >= 0 ? 'Into ' : 'Helping ') + fmt(wU(Math.abs(c.head) / MPH)) + ' · ' + (c.cross >= 0 ? 'left to right ' : 'right to left ') + fmt(wU(Math.abs(c.cross) / MPH)) + '</b></div>' +
      '<div class="row"><span>Aim for wind</span><b>' + (Math.abs(c.drift) < 0.5 ? 'at target' : fmt(dU(Math.abs(c.drift))) + ' ' + dUnit() + (c.drift > 0 ? ' left' : ' right')) + '</b></div>' : '') +
    '<div class="row"><span>Air temperature</span><b>' + (a.known ? Math.round(a.c) + '°C' + k : '–') + '</b></div>' +
    '<div class="row"><span>Course</span><b>' + cap(cond) + (r.mm != null ? ' · ' + fmt(r.mm, r.mm < 10 ? 1 : 0) + ' mm rain (48 h)' : '') + '</b></div></div>' +
    '<div class="wfoot">Wind, temperature and course firmness come from Open-Meteo automatically and are already in every Plays-Like number.' + (man ? ' A manual override is on (Settings › Weather).' : '') + '</div>' +
    '<div class="grid g2"><button data-act="wx-refresh" class="sec">' + ico('refresh') + 'Refresh</button><button class="sec" data-act="close">Done</button></div>'); }
function teeCardHtml() { const h = curHole(), av = teesAvail(), sel = teeSel(), adm = isAdmin(), pins = pinsOf()[h.ref] || {};
  const chips = '<button data-act="tee" data-c="" class="tc ' + (!sel ? 'on' : '') + '">Mapped</button>' + av.map(t => '<button data-act="tee" data-c="' + t[0] + '" class="tc ' + (sel === t[0] ? 'on' : '') + '"><i style="background:' + t[2] + '"></i>' + t[1] + (pins[t[0]] ? '<em>•</em>' : '') + '</button>').join('');
  return '<div class="card teecard" id="teecard"><h3>TEE · ' + (h.teeSrc === 'gps' ? 'set from your GPS' : h.teeSrc === 'pin' ? cap(sel) + ' (pinned)' : sel ? cap(sel) : 'mapped position') + '</h3><div class="tchips">' + chips + '</div>' +
    '<div class="grid g2"><button data-act="tee-gps" class="sec">' + ico('loc') + 'Tee from my GPS</button><button data-act="tee-reset" class="sec"' + (h.teeSrc === 'gps' ? '' : ' disabled') + '>Reset to mapped</button>' + (adm ? '<button data-act="pin-start" class="sec" id="pin-start">' + ico('pin') + 'Pin tee pad</button><button data-act="pin-export" class="sec" id="pin-export">' + ico('share') + 'Export tee pins</button>' : '') + '</div></div>'; }
function renderTeePill() { const el = $('teepill'); if (!el) return; const h = curHole(), ho = hdOf(S.hole), show = !st.greenView && !st.pin && !ho.done && !ho.shots.length && !!st.ball && st.ball.src === 'tee';
  el.hidden = !show; if (!show) return; const near = st.gpsValid && st.gps && hyp(st.gps.x - h.tee0[0], st.gps.y - h.tee0[1]) < 30 && st.gps.acc <= 15;
  if (h.teeSrc === 'gps') { el.className = 'teepill set'; el.innerHTML = ico('loc') + '<span>GPS tee · tap to reset</span>'; } else { el.className = 'teepill' + (near ? ' hot' : ''); el.innerHTML = ico('loc') + '<span>Tee from my GPS</span>'; } }
/* ---------- v59: tee-colour chooser, header dot, one-off smart prompt ---------- */
function renderTeeDot() { const d = $('teedot'); if (!d) return; const all = teeColoursAll(), sel = teeSel(); d.hidden = !all.length; if (!all.length) return;
  const h = curHole(), miss = !!sel && !colPin(h, sel), c = sel ? teeCol(sel) : null;
  d.className = 'tdot' + (sel ? '' : ' none') + (miss ? ' miss' : ''); d.style.setProperty('--tc', c ? c[2] : 'transparent');
  d.setAttribute('aria-label', sel ? c[1] + ' tees. Tap to change tee colour' + (miss ? '. Not mapped on this hole' : '') : 'Choose your tee colour'); }
function teeChooserHtml(intro) { const all = teeColoursAll(), sel = teeSel(), h = curHole(), miss = !!sel && !colPin(h, sel);
  return '<h2>Which tees do you play?</h2><div class="dim" style="font-size:13px;margin-bottom:8px">' + (intro || 'Pick your colour once and Kaddify remembers it.') + '</div><div class="tchips teebig">' +
    all.map(k => { const t = teeCol(k); return '<button data-act="teec" data-c="' + k + '" class="tc ' + (sel === k ? 'on' : '') + '"><i style="background:' + t[2] + '"></i>' + t[1] + '</button>'; }).join('') + '</div>' +
    (miss ? '<div class="dim" style="font-size:13px;margin:8px 0 6px">The ' + teeCol(sel)[1].toLowerCase() + ' tee is not on the map for hole ' + S.hole + ' yet. You can place it yourself.</div><button class="primary2" data-act="teec-set" data-c="' + sel + '">Set tee on map</button>' : '') +
    '<div class="grid g2" style="margin-top:8px">' + (sel ? '<button class="sec" data-act="teec-map">Use the mapped tee</button>' : '') + '<button class="sec" data-act="close">' + (miss ? 'Not now' : 'Done') + '</button></div>'; }
function openTeeChooser(intro) { if (!teeColoursAll().length) return; sh = { t: 'teec' }; openSheet(teeChooserHtml(intro)); }
function pickTeeColour(col) { S.teeBy[CID] = col; setTeePref(col); saveS(); applyAllTees(); st.target = null; st.cur = curFromGps(); update(); const h = curHole();
  if (colPin(h, col)) { closeSheet(); toast(teeCol(col)[1] + ' tees · ' + fmt(dU(dispLen(h))) + ' ' + dUnit()); } else if (sh && sh.t === 'teec') $('spanel').innerHTML = teeChooserHtml(); else openTeeChooser(); }
const TPROMPT_KEY = 'kaddify_tee_prompt_v1';
const teeWant = () => { const b = S.teeBy[CID]; return b ? b : teePref(); };   // explicit per-course colour, else the global preference
function teeNeedsPrompt() { if (!teeColoursAll().length || !HOLES.length || S.teeBy[CID] === '') return false; const p = teeWant();
  if (!p) return true; return !colHasPads(p); }
function anyShots() { return Object.keys(R.holes || {}).some(n => (R.holes[n].shots || []).length); }
let tpTries = 0, tpTimer = 0;
function maybeTeePrompt() { clearTimeout(tpTimer); const cid = CID, day = new Date().toISOString().slice(0, 10), seen = LS.get(TPROMPT_KEY, {});
  if (!booted || !teeNeedsPrompt() || seen[cid] === day || anyShots()) return;
  const g = $('betagate'), gate = g && !document.documentElement.classList.contains('beta-ok') && getComputedStyle(g).display !== 'none', busy = gate || !$('sheet').hidden || !$('onboard').hidden || st.pin || st.courseView || !$('v-caddie').classList.contains('active') || (window.Kaddify3D && window.Kaddify3D.isOpen());
  if (busy) { if (tpTries++ < 40) tpTimer = setTimeout(maybeTeePrompt, 2500); return; }
  tpTries = 0; seen[cid] = day; LS.set(TPROMPT_KEY, seen); showTeePrompt(); }
function showTeePrompt() { const el = $('teeprompt'); if (!el) return; const p = teeWant(), all = teeColoursAll();
  el.innerHTML = '<div class="tpt"><b>' + (p ? 'Your ' + teeCol(p)[1].toLowerCase() + ' tees are not on this map yet' : 'Which tees do you play?') + '</b><button class="tpx" data-tp="x" aria-label="Dismiss">' + '&times;' + '</button></div>' +
    '<div class="tchips teebig">' + all.map(k => { const t = teeCol(k); return '<button data-tp="' + k + '" class="tc"><i style="background:' + t[2] + '"></i>' + t[1] + '</button>'; }).join('') + '</div>';
  el.hidden = false; clearTimeout(showTeePrompt.t); showTeePrompt.t = setTimeout(() => { el.hidden = true; }, 25000); }
function hideTeePrompt() { const el = $('teeprompt'); if (el) el.hidden = true; }
function startPin(col0) { if (st.greenView) { st.greenView = false; $('mapwrap').classList.remove('gv'); } resetUV(); const h = curHole(), col = col0 || teeSel() || teeColoursAll()[0] || 'blue', cp = colPin(h, col); st.pin = { col, p: (cp ? cp.p : h.tee0).slice(), drag: false }; closeSheet(); hideTeePrompt(); cv.style.touchAction = 'none'; renderPinbar(); update(); }
function endPin() { if (!st.pin) return; st.pin = null; cv.style.touchAction = ''; renderPinbar(); update(); }
function renderPinbar() { const b = $('pinbar'), pn = st.pin; if (!b) return; b.hidden = !pn; $('lcol').style.display = pn ? 'none' : ''; if (!pn) return;
  b.innerHTML = '<div class="pbh"><div class="pbt"><b>' + (isAdmin() ? 'PIN TEE' : 'SET TEE') + ' · HOLE ' + S.hole + '</b><small>Tap or drag onto the tee</small></div><div class="pbb"><button data-pa="reset" class="sec">Clear</button><button data-pa="done" class="primary2">Done</button></div></div><div class="tchips">' + (isAdmin() ? TEE_COLOURS : TEE_COLOURS.filter(t => teeColoursAll().includes(t[0]) || t[0] === pn.col)).map(t => '<button data-pc="' + t[0] + '" class="tc ' + (pn.col === t[0] ? 'on' : '') + '"><i style="background:' + t[2] + '"></i>' + t[1] + '</button>').join('') + '</div>'; }
function pinSave() { const pn = st.pin; if (!pn) return; saveTeePin(S.hole, pn.col, pn.p); renderPinbar(); update(); const ch = curHole(); toast(isAdmin() ? teeCol(pn.col)[1] + ' tee saved · hole ' + S.hole + ' now ' + fmt(dU(Math.round(ch.len_m + (ch.len - ch.len0)))) + ' ' + dUnit() : 'Saved your ' + teeCol(pn.col)[1].toLowerCase() + ' tee for hole ' + S.hole); }
function openTeeExport() { if (!isAdmin()) return; const j = JSON.stringify(teeExport(), null, 1); sh = { t: 'teex' };
  openSheet('<h2>Tee pins · ' + esc(curCourse().name) + '</h2><div class="dim" style="font-size:13px;margin-bottom:6px">Saved on this device only. Merge each <b>tee_pins</b> into the matching hole of course.json.</div><textarea id="teejson" class="teejson" readonly spellcheck="false">' + esc(j) + '</textarea><div class="grid g2"><button data-act="tee-copy" class="primary2">Copy JSON</button><button data-act="tee-dl" class="sec">Download</button></div><button class="sec" data-act="close" style="margin-top:8px">Close</button>'); }

/* ---------- Wind / bag / options views ---------- */
function renderWind() { const el = $('windcard'); if (!el) return; const auto = S.windMode === 'auto', spMax = isYd() ? 40 : 60;
  el.innerHTML = '<div class="ctl"><label>Wind</label><div class="seg"><button data-wm="auto" class="' + (auto ? 'on' : '') + '">Live</button><button data-wm="manual" class="' + (!auto ? 'on' : '') + '">Manual</button></div></div>' +
    (auto ? '' : '<div class="ctl"><label>Speed</label><input type="range" id="wsp" min="0" max="' + spMax + '" step="1" value="' + Math.round(wU(S.manual.ms)) + '"><span class="val" id="wspv">' + fmt(wU(S.manual.ms)) + ' ' + wUnit() + '</span></div>' +
      '<div class="ctl"><label>From</label><input type="range" id="wdir" min="0" max="359" step="5" value="' + S.manual.dir + '"><span class="val" id="wdirv">' + Math.round(S.manual.dir) + '°</span></div>' +
      '<div class="compass">' + ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'].map((n, i) => '<button data-cd="' + i * 45 + '" class="' + (Math.round(S.manual.dir / 45) % 8 === i ? 'on' : '') + '">' + n + '</button>').join('') + '</div>');
}
function renderCond() { const el = $('condcard'); if (!el) return; const cn = condNow(), auto = S.cond === 'auto' || !S.cond;
  el.innerHTML = '<div class="ctl"><label>Course</label><div class="seg" id="seg-cond">' + CONDS.map(k => '<button data-cond="' + k + '" class="' + (!auto && S.cond === k ? 'on' : '') + (auto && cn === k ? ' auto' : '') + '">' + cap(k) + '</button>').join('') + '<button data-cond="auto" class="' + (auto ? 'on' : '') + '">Auto</button></div></div>' +

    '<div class="ctl"><label>Temp</label><div class="seg"><button data-tm="auto" class="' + (S.tempMode !== 'manual' ? 'on' : '') + '">Live</button><button data-tm="manual" class="' + (S.tempMode === 'manual' ? 'on' : '') + '">Manual</button></div>' +
    (S.tempMode === 'manual' ? '<input type="range" id="tmp" min="-5" max="40" step="1" value="' + Math.round(S.manualT) + '"><span class="val" id="tmpv">' + Math.round(S.manualT) + '°C</span>' : '') + '</div>'; }
const learnCtl = () => '<div class="ctl"><label>Distances</label><div class="seg"><button data-learn="0" class="' + (!S.learn ? 'on' : '') + '">My bag</button><button data-learn="1" class="' + (S.learn ? 'on' : '') + '">Learned</button></div></div><div class="ctl"><button data-lrst="*" class="sec linkbtn">Reset learned stats</button></div>';
function resetLearned(k) { S.lrReset[k] = Date.now(); saveS(); toast(k === '*' ? 'Learned club stats reset' : k + ' learned stats reset'); }
function latTxt(l) { if (!l || l.lat.length < MIN_LEARN) return ''; const b = l.latAvg; return (Math.abs(b) < 0.5 ? 'straight' : fmt(dU(Math.abs(b))) + ' ' + dUnit() + (b > 0 ? ' R' : ' L')) + ' · ±' + fmt(dU(l.latSd || 0)) + ' ' + dUnit(); }
function totTxt(l) { if (!l || !l.tm || !l.tm.length) return '–'; const u = ' ' + dUnit(), lat = l.tlat.length >= MIN_LEARN ? (Math.abs(l.tLatAvg) < 0.5 ? 'straight' : fmt(dU(Math.abs(l.tLatAvg))) + (l.tLatAvg > 0 ? ' R' : ' L')) + ' ±' + fmt(dU(l.tLatSd || 0)) : '';
  return fmt(dU(l.tAvg)) + u + (lat ? ' · ' + lat : ''); }
function learnedList() { const L = learned(), rows = bag.filter(k => L[k.n] && (L[k.n].good.length >= MIN_LEARN || L[k.n].lat.length >= MIN_LEARN)).map(k => { const a = L[k.n];
    return '<div class="lrow"><span><b>' + abbr(k.n) + '</b> · Clean ' + (a.good.length >= MIN_LEARN ? fmt(dU(a.avg)) + ' ' + dUnit() : '–') + '<br><span class="dim">All shots ' + totTxt(a) + '</span></span><button data-lrst="' + k.n + '" aria-label="Reset ' + k.n + '">' + ico('reset') + '</button></div>'; });
  return '<div class="dim" style="font-size:13px;margin:6px 0 2px">Learned (Clean ignores duffs and recovery shots, All shots shows your true spread)</div>' + (rows.length ? rows.join('') : '<div class="dim" style="font-size:13px">Nothing learned yet · using ' + SHAPES[S.shape].toLowerCase() + ' defaults (driver ' + sg(SHAPE_K[S.shape] * 8) + ' m → wedges ' + sg(SHAPE_K[S.shape] * 2) + ' m)</div>'); }
function renderBag() { const rc = st.calc && st.calc.rec;
  $('bagcard').innerHTML = '<div class="ctl"><label>Hand</label><div class="seg" id="seg-hand"><button data-hand="R" class="' + (S.hand !== 'L' ? 'on' : '') + '">Right</button><button data-hand="L" class="' + (S.hand === 'L' ? 'on' : '') + '">Left</button></div></div>' +
    '<div class="ctl stack"><label>Shot shape</label><div class="seg" id="seg-shape">' + Object.keys(SHAPES).map(s => '<button data-shape="' + s + '" class="' + (S.shape === s ? 'on' : '') + '">' + SHAPES[s] + '</button>').join('') + '</div></div>' +
    learnCtl() + '<div class="ctl"><label>Aim for your shot shape</label><div class="seg"><button data-aim="1" class="' + (S.aimBias ? 'on' : '') + '">On</button><button data-aim="0" class="' + (!S.aimBias ? 'on' : '') + '">Off</button></div></div>' +
    '<div class="baghd"><span>Carry (' + dUnit() + ')</span><button class="linkbtn" id="btn-quickbag">Quick setup</button></div>' +
    bag.map((k, i) => '<div class="bagrow' + (rc && rc.n === k.n ? ' rec' : '') + '" data-i="' + i + '"><input type="checkbox" data-on="' + i + '"' + (k.on ? ' checked' : '') + ' aria-label="' + k.n + ' in bag"><span class="n">' + k.n + '<small class="rng">' + Math.round(cU(k.mn)) + '–' + Math.round(cU(k.mx)) + '</small></span><input type="number" inputmode="decimal" data-c="' + i + '" value="' + Math.round(cU(k.c)) + '" aria-label="' + k.n + ' carry"></div>').join('') +
    '<details class="adv"><summary>Learned from your rounds</summary>' + learnedList() + '</details>' +
    '<div class="ctl"><button id="btn-bagreset" class="sec linkbtn">Reset bag</button></div>'; }
function renderOpts() { $('optcard').innerHTML = '<div class="ctl"><label>Units</label><div class="seg"><button data-u="m" class="' + (!isYd() ? 'on' : '') + '">Metres</button><button data-u="yd" class="' + (isYd() ? 'on' : '') + '">Yards</button></div></div>' +
  '<div class="ctl"><label>Hole</label><div class="seg"><button data-ah="1" class="' + (S.autoHole ? 'on' : '') + '">GPS picks</button><button data-ah="0" class="' + (!S.autoHole ? 'on' : '') + '">Manual</button></div></div>' +
  '<div class="ctl"><label>Hidden bunkers</label><div class="seg"><button data-lid="1" class="' + (S.lidarBunkers ? 'on' : '') + '">Detect</button><button data-lid="0" class="' + (!S.lidarBunkers ? 'on' : '') + '">Off</button></div></div>' +
  '<div class="ctl"><button id="btn-tour" class="sec">' + ico('flag') + 'Replay quick tour</button></div>' +
  '<details class="adv"><summary>How Plays-Like is worked out</summary><div class="dim small">Plays like = distance + 1 m per metre of rise + wind (about 0.6% per km/h of headwind, 0.3% per km/h of tailwind) + air (about 0.18% per °C vs 20°C, small pressure term) + lie (rough 7%, or 10% when wet; fairway bunker 10%) + wet approach 2%. Crosswind drift is about 0.4% of distance per km/h, plus about 0.1% per km/h carry loss; gusts add 20% of the excess. Not field-verified.</div></details>'; }
function renderWxSum() { const el = $('wxsum'); if (!el) return; const w = windNow(), a = airNow(), r = rain48(), auto = S.windMode !== 'manual' && S.tempMode !== 'manual' && (S.cond === 'auto' || !S.cond);
  el.innerHTML = '<div class="row"><span>Mode</span><b class="' + (auto ? 'gold' : '') + '">' + (auto ? 'Automatic' : 'Manual override') + '</b></div>' +
    '<div class="row"><span>Wind</span><b>' + (w.src === 'none' ? '–' : fmt(wU(w.ms)) + ' ' + wUnit() + ' from ' + compass(w.from).split(' ')[0]) + '</b></div>' +
    '<div class="row"><span>Air temperature</span><b>' + (a.known ? Math.round(a.c) + '°C' : '–') + '</b></div>' +
    '<div class="row"><span>Greens</span><b>' + greenPace().label + '</b></div>' +
    '<div class="row"><span>Course</span><b>' + cap(condNow()) + (r.mm != null ? ' <span class="dim">· ' + fmt(r.mm, r.mm < 10 ? 1 : 0) + ' mm / 48 h</span>' : '') + '</b></div>' +
    (auto ? '' : '<div class="ctl"><button id="btn-wxauto" class="primary2">Back to automatic</button></div>'); }
function renderSetup() { renderWxSum(); renderCond(); renderWind(); renderBag(); renderOpts(); }

/* ---------- green view (smooth zoom: the old frame is scaled/translated toward the new view, then the sharp render replaces it) ---------- */
function setGreenView(on) { on = !!on; if (on === !!st.greenView || st.anim || !st.calc || !W) return; const sg_ = st.greenView; computeView(); const o = Object.assign({}, view);
  const snap = document.createElement('canvas'); snap.width = cv.width; snap.height = cv.height; snap.getContext('2d').drawImage(cv, 0, 0); if (ov) { snap.getContext('2d').drawImage(ov, 0, 0); ov.classList.add('anim'); }
  st.greenView = on; st.gvKey = CID + ':' + S.hole; $('mapwrap').classList.toggle('gv', on); if (on) { st.hvUV = st.uv ? Object.assign({}, st.uv) : { z: 1, du: 0, dv: 0 }; st.hvKey = CID + ':' + S.hole; resetUV(); } else { st.uv = st.hvUV && st.hvKey === CID + ':' + S.hole ? Object.assign({}, st.hvUV) : { z: 1, du: 0, dv: 0 }; st.hvUV = null; } if (typeof renderResetBtn === 'function') renderResetBtn(); computeView(); const n = Object.assign({}, view); st.anim = true; const t0 = performance.now(), D = 340;
  const done = () => { st.anim = false; st.bgKey = ''; update(); };
  const step = now => { let t = Math.min(1, (now - t0) / D); const e = t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2, sc = o.sc * Math.pow(n.sc / o.sc, e), cu = o.cu + (n.cu - o.cu) * e, cvv = o.cv + (n.cv - o.cv) * e, yc = o.yc + (n.yc - o.yc) * e, k = sc / o.sc;
    ctx.setTransform(MAP_DPR, 0, 0, MAP_DPR, 0, 0); ctx.fillStyle = '#0f1419'; ctx.fillRect(0, 0, W, H); ctx.save(); ctx.setTransform(MAP_DPR * k, 0, 0, MAP_DPR * k, MAP_DPR * (W / 2 - k * W / 2 + (o.cu - cu) * sc), MAP_DPR * (yc - k * o.yc - (o.cv - cvv) * sc)); ctx.drawImage(snap, 0, 0, W, H); ctx.restore();
    if (t < 1) requestAnimationFrame(step); else done(); };
  try { requestAnimationFrame(step); } catch (e) { done(); } }
const h_ok = () => !!(C && HOLES.length && st.calc);
const gvToggle = () => setGreenView(!st.greenView);

/* ---------- events ---------- */
function curFromGps() { return st.gpsValid && st.gps && !st.test ? { x: st.gps.x, y: st.gps.y, src: 'gps', acc: st.gps.acc } : null; }
function setHole(n) { coLeave(); if (st.pin) { st.pin = null; cv.style.touchAction = ''; renderPinbar(); } const NH = HOLES.length || 18; S.hole = ((n - 1 + NH) % NH) + 1; saveS(); resetUV(); st.lie = 'fairway'; st.lieMan = null; st.target = null; st.club = null; st.bgKey = ''; st.test = false;
  st.ball = lieOf(S.hole); st.cur = curFromGps(); update(); preloadHoleDetail(); }
function useGps(p) {
  lastLL = [p.coords.latitude, p.coords.longitude];
  if (!userSwitched && COURSES.length > 1) { const n = nearestCourse(p.coords.latitude, p.coords.longitude); if (n && n.d < 2000 && n.c.id !== CID) { switchCourse(n.c.id, false).then(() => useGps(p)); return; } }
  const [x, y] = ll2xy(p.coords.latitude, p.coords.longitude); st.gps = { x, y, acc: p.coords.accuracy };
  let best = null; HOLES.forEach(h => { const d = project(h.line, h.cum, x, y).d; if (!best || d < best.d) best = { h, d }; });
  st.gpsValid = best.d < 120; let moved = false;
  /* v56: high-confidence only. Advance needs GPS accuracy <= 15 m AND (standing on a verified tee, or the current hole is finished and you are close to the next tee). Never jumps to a wrong / unverified tee. */
  if (st.gpsValid && S.autoHole && !st.test && st.gps.acc <= 15) { const o = hdOf(S.hole), nx = nextTeeOk(x, y);
    const tgt = !o.shots.length && !o.done ? teeNearGps(x, y) : o.done ? nx : null;
    if (tgt && tgt.ref !== S.hole) { S.hole = tgt.ref; saveS(); st.target = null; st.club = null; st.ball = lieOf(S.hole); moved = true; } }
  if (!st.test) st.cur = curFromGps();
  autoLie(); update(); }
const GPS_OK = 15;
const teeVerified = h => !!h && h.tee && (h.teeSrc === 'gps' || h.teeSrc === 'pin' || (h.tee0 && h.tee0.length === 2));
function teeNearGps(x, y) { let b = null; for (const h of HOLES) { if (!teeVerified(h)) continue; const d = hyp(x - h.tee[0], y - h.tee[1]); if (d <= 35 && (!b || d < b.d)) b = { h, d }; } return b ? b.h : null; }   // standing on a mapped tee
function nextTeeOk(x, y) { const n = HOLES[S.hole % HOLES.length]; return n && n.ref !== S.hole && teeVerified(n) && hyp(x - n.tee[0], y - n.tee[1]) <= 70 ? n : null; }   // hole finished + close to the next tee
const gpsSure = () => !!(st.gps && st.gpsValid && st.gps.acc <= GPS_OK);
let watchId = null;
function startGps() { if (!navigator.geolocation || watchId != null) return; watchId = navigator.geolocation.watchPosition(useGps, e => { st.gps = null; st.gpsValid = false; update(); }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 }); }
function stopGps() { if (watchId != null) navigator.geolocation.clearWatch(watchId); watchId = null; st.gpsValid = false; }
function open3D() {
  if (!window.Kaddify3D || !DEM || !st.calc || !curHole()) return;
  coLeave();
  if (st.greenView) setGreenView(false);
  if (st.pin) { st.pin = null; cv.style.touchAction = ''; renderPinbar(); }
  const h = curHole(), c = st.calc;
  mosEnsure(); mosPaint();
  const clubName = (st.club || (c.rec && c.rec.n) || '');
  const tj = c.dist >= 20 ? trajectory(clubName, c.dist) : null;
  window.Kaddify3D.open({ detailZ: DETAIL_Z, getTile, hole: h, calc: c, DEM, C, MOS, mosPaint, trees: TREES ? treesFor(h) : [], allTrees: TREES ? TREES.zones : [], getZ, inZone, frame: frame(h), xy2ll, mercXY, ballH: tj ? (s => ballH(tj, s)) : null, apex: tj ? tj.apex : 0, dU, dUnit, fmt, clubName, courseName: curCourse() ? curCourse().name : '' });
}
function showTab(t) { if (t !== 'caddie') hideTeePrompt(); if (t !== 'caddie' && window.Kaddify3D && window.Kaddify3D.isOpen()) window.Kaddify3D.close(); $('toast').hidden = true; if (HOLES.length && st.calc) updateHeader(); document.querySelectorAll('#tabs button').forEach(x => x.classList.toggle('on', x.dataset.tab === t));
  ['caddie', 'score', 'setup', 'admin'].forEach(k => { const v = $('v-' + k); if (v) v.classList.toggle('active', k === t); });
  if (t === 'setup') renderSetup(); else if (t === 'score') renderScore(); else if (t === 'admin') window.dispatchEvent(new Event('kaddify:admin-open')); else { fitCanvas(); update(); } }
function logShot(quiet) { const o = hdOf(S.hole); if (o.done) { toast('This hole is finished. Use ⋯ › Edit score'); return null; }
  if (!st.cur) { toast('Walk to your ball, then tap the map (or wait for GPS)'); return null; }
  const m = hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y); if (m < 3) { toast('Ball has not moved from the last mark'); return null; }
  const w = hdW(), club = st.club || (st.calc.rec ? st.calc.rec.n : '?'), src = st.cur.src;
  const landed = detectLand(st.cur.x, st.cur.y), from = w.shots.length ? (st.lie || 'fairway') : 'tee';
  const tb = st.calc.bear, bx_ = Math.cos(tb * Math.PI / 180), by_ = -Math.sin(tb * Math.PI / 180), lat = m >= 15 ? +((st.cur.x - st.ball.x) * bx_ + (st.cur.y - st.ball.y) * by_).toFixed(1) : undefined; // +right / -left of the intended target line
  w.shots.push({ n: w.shots.length + 1, club, lie: from, landed, fx: st.ball.x, fy: st.ball.y, tx: st.cur.x, ty: st.cur.y, m, tb: +tb.toFixed(1), lat, src, t: Date.now() }); { const rk = st.calc && st.calc.risk, lp = w.shots[w.shots.length - 1]; if (rk && rk.save && (!st.club || (st.calc.rec && st.club === st.calc.rec.n))) lp.sv = +rk.save.toFixed(2); } w.act.push('s'); saveR();
  st.ball = { x: st.cur.x, y: st.cur.y, src: 'mark' }; st.lie = landed === 'green' ? 'fairway' : landed; st.lieMan = null; st.test = false; st.cur = curFromGps(); if (st.cur && hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y) > 3) st.cur = null; st.target = null; st.club = null; update();
  if (!quiet) toast('Shot ' + w.shots.length + ' logged · ' + abbr(club) + ' · ' + fmt(dU(m)) + ' ' + dUnit()); return { club, m }; }
const markBall = () => { logShot(false); };
function quickFinish(putts) { const n = S.hole, o = hdOf(n); if (o.done) return;
  if (st.cur && hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y) >= 3) logShot(true);   // the approach to the green is logged automatically
  const w = hdW(n), par = HOLES[n - 1].par; w.putts = putts; w.strokes = w.shots.length + w.pen + putts; w.done = true; saveR();
  const msg = 'Hole ' + n + ' · ' + w.strokes + ' (' + parName(w.strokes - par) + ')';
  if (n < HOLES.length) { setHole(n + 1); toast(msg); } else { update(); showTab('score'); toast(msg + ' · round complete'); } }
function addPen() { const o = hdOf(S.hole); if (o.done) return toast('This hole is finished. Use ⋯ › Edit score'); const w = hdW(); w.pen++; w.act.push('p'); saveR(); update(); toast('Penalty added'); }
function undo(quiet) { const o = hdOf(S.hole); if (o.done) return toast('This hole is finished. Use ⋯ › Edit score'); const w = hdW(), a = w.act.pop();
  if (!a) return toast('Nothing to undo'); if (a === 's') { w.shots.pop(); st.ball = lieOf(S.hole); st.target = null; st.lie = 'fairway'; st.lieMan = null; if (w.shots.length) { const l = w.shots[w.shots.length - 1].landed; st.lie = l === 'rough' || l === 'bunker' ? l : 'fairway'; } } else w.pen = Math.max(0, w.pen - 1); saveR(); update(); if (!quiet) toast('Undone'); }
let sh = null;
function openSheet(html) { $('spanel').classList.remove('crspanel'); $('spanel').innerHTML = html; $('sheet').hidden = false; }
function closeSheet() { $('sheet').hidden = true; sh = null; $('spanel').classList.remove('crspanel'); }
function openClubs() { sh = { t: 'club' }; const rec = st.calc.rec;
  openSheet('<h2>Club for this shot</h2><div class="grid g3">' + st.calc.clubs.slice().reverse().map(k => '<button data-act="club" data-n="' + k.n + '" class="' + ((st.club || (rec && rec.n)) === k.n ? 'on' : '') + '">' + k.n + '<br><small>' + fmt(dU(k.c / YD)) + ' ' + dUnit() + '</small></button>').join('') + '</div><button class="sec" data-act="club" data-n="" style="width:100%;margin-top:6px">Auto (recommended: ' + (rec ? rec.n : '–') + ')</button>'); }
function openMore() { const o = hdOf(S.hole), s = o.shots[o.shots.length - 1]; sh = { t: 'more' };
  const seg = (act, cur, opts) => '<div class="seg">' + opts.map(([v, t]) => '<button data-act="' + act + '" data-v="' + v + '" class="' + (cur === v ? 'on' : '') + '">' + t + '</button>').join('') + '</div>';
  const sw = (act, on, t, id) => '<button class="swrow" data-act="' + act + '" role="switch" aria-checked="' + on + '"' + (id ? ' id="' + id + '"' : '') + '><span>' + t + '</span><i class="sw' + (on ? ' on' : '') + '"></i></button>';
  openSheet('<h2>Hole ' + S.hole + '</h2>' +
    '<button data-act="fin" class="primary">' + (o.done ? 'Edit score' : 'On green · finish hole') + '</button>' +
    '<div class="grid g2"><button data-act="pen" class="sec">+1 Penalty' + (o.pen ? ' (' + o.pen + ')' : '') + '</button><button data-act="undo" class="sec">Undo</button></div>' +
    '<div class="group">' +
      '<div class="ctl"><label>Map tap sets</label>' + seg('place', st.place, [['ball', 'Ball'], ['target', 'Target']]) + '</div>' +
      '<div class="ctl"><label>Lie</label>' + seg('lie', st.lie || 'fairway', LIES.map(l => [l, cap(l)])) + '</div>' +
      '<div class="ctl"><label>Zoom</label>' + seg('zoom', S.zoom, [['hole', 'Hole'], ['shot', 'Shot']]) + '</div>' +
      '<div class="grid g2"><button data-act="clrc" class="sec">' + ico('loc') + 'Ball to GPS</button><button data-act="clrt" class="sec">' + ico('x') + 'Clear target</button>' +
      '<button data-act="green" class="sec">Green view</button><button data-act="course" class="sec">Course map</button>' + (s ? '<button data-act="bad" class="sec' + (s.bad ? ' on' : '') + '">' + (s.bad ? 'Last shot: bad' : 'Mark last shot bad') + '</button>' : '<button data-act="wind" class="sec">Weather</button>') + '</div>' +
    '</div>' +
    teeCardHtml() + '<details class="adv"><summary>Shot details</summary>' + detailsHTML() + '</details>' + '<button class="sec" data-act="close" style="margin-top:10px">Close</button>'); }
function openHoles() { sh = { t: 'holes' };
  openSheet('<div class="sh-head"><h2>Pick hole</h2><button class="sh-done" data-act="close">Done</button></div><button class="crsrow" data-act="courses" aria-label="Switch course"><span>Course</span><b>' + esc(curCourse().name) + ico('chevR') + '</b></button><div class="grid g6">' + HOLES.map(h => '<button data-act="hole" data-n="' + h.ref + '" class="' + (h.ref === S.hole ? 'on ' : '') + (hdOf(h.ref).done ? 'done' : '') + '">' + h.ref + '<br><small>' + (hdOf(h.ref).done ? hdOf(h.ref).strokes : 'P' + h.par) + '</small></button>').join('') + '</div><button class="sec" data-act="course">Course map</button>'); }
function openFinish(n) { const o = hdOf(n), h = HOLES[n - 1], putts = o.done ? (o.putts || 0) : 2, base = o.done ? o.strokes - (o.putts || 0) : o.shots.length + o.pen;
  sh = { t: 'fin', n, putts, base, edit: o.done }; renderFinish(); }
function renderFinish() { const h = HOLES[sh.n - 1], o = hdOf(sh.n), tot = sh.base + sh.putts;
  openSheet('<h2>Hole ' + sh.n + ' · Par ' + h.par + '</h2><div class="dim">Putts</div><div class="grid g5">' + [0, 1, 2, 3, 4].map(v => '<button class="big ' + ((v === 4 ? sh.putts >= 4 : sh.putts === v) ? 'on' : '') + '" data-act="putts" data-v="' + v + '">' + (v === 4 ? (sh.putts > 4 ? sh.putts : '4+') : v) + '</button>').join('') + '</div>' +
    '<div class="dim">Strokes before putting (' + o.shots.length + ' shot' + (o.shots.length === 1 ? '' : 's') + (o.pen ? ' + ' + o.pen + ' pen' : '') + ' logged)</div><div class="stepper"><button data-act="base" data-d="-1">−</button><b id="fbase">' + sh.base + '</b><button data-act="base" data-d="1">+</button></div>' +
    '<div class="row"><span>Hole score</span><b id="ftot">' + tot + ' (' + relStr(tot - h.par) + ')</b></div>' +
    '<button class="primary" data-act="fsave">' + (sh.edit ? 'Save score' : 'Save & next hole') + '</button>' +
    '<div class="grid ' + (sh.edit ? 'g3' : 'g2') + '"><button data-act="fgo">Go to hole ' + sh.n + '</button>' + (sh.edit ? '<button data-act="fclear">Clear score</button>' : '') + '<button data-act="close">Cancel</button></div>'); }
function sheetClick(e) { const pc = e.target.closest('[data-ccty]'); if (pc) { cCty = pc.dataset.ccty; cReg = 'All'; refreshCourses(); return; }
  const pr = e.target.closest('[data-creg]'); if (pr) { cReg = pr.dataset.creg; refreshCourses(); const on = $('crspills').querySelector('.on'); if (on) on.scrollIntoView({ inline: 'nearest', block: 'nearest' }); return; }
  const cb = e.target.closest('[data-course]'); if (cb) return switchCourse(cb.dataset.course, true);
  const t = e.target.closest('[data-act]'); if (!t) return; const a = t.dataset.act;
  if (a === 'close') closeSheet();
  else if (a === 'courses') openCourses();
  else if (a === 'club') { st.club = t.dataset.n || null; closeSheet(); update(); }
  else if (a === 'hole') { closeSheet(); setHole(+t.dataset.n); }
  else if (a === 'pen') { closeSheet(); addPen(); }
  else if (a === 'undo') { closeSheet(); undo(); }
  else if (a === 'fin') { closeSheet(); openFinish(S.hole); }
  else if (a === 'place') { st.place = t.dataset.v || (st.place === 'ball' ? 'target' : 'ball'); update(); openMore(); }
  else if (a === 'lie') { st.lie = t.dataset.v; st.lieMan = st.cur ? { x: st.cur.x, y: st.cur.y } : { x: st.ball.x, y: st.ball.y }; update(); openMore(); }
  else if (a === 'green') { closeSheet(); setGreenView(true); }
  else if (a === 'course') { closeSheet(); setCourseView(true); }
  else if (a === 'lidar') { S.lidarBunkers = !S.lidarBunkers; saveS(); HOLES.forEach(h => { delete h._adv; delete h._advHD; }); closeSheet(); update(); toast('Hidden bunkers ' + (S.lidarBunkers ? 'on' : 'off')); }
  else if (a === 'trees') { S.treeVis = !S.treeVis; saveS(); closeSheet(); update(); toast('Tree heights ' + (S.treeVis ? 'shown' : 'hidden')); }
  else if (a === 'wind') openWind();
  else if (a === 'wx-refresh') { toast('Refreshing wind…'); fetchWind(true); }
  else if (a === 'wx-mode') { if (t.dataset.m === 'manual') { const w = windNow(); S.manual = { ms: w.ms, dir: w.from }; S.windMode = 'manual'; } else S.windMode = 'auto'; saveS(); update(); openWind(); }
  else if (a === 'wx-dir') { S.manual.dir = +t.dataset.d; S.windMode = 'manual'; saveS(); update(); openWind(); }
  else if (a === 'tee') { S.teeBy[CID] = t.dataset.c || ''; if (t.dataset.c) setTeePref(t.dataset.c); saveS(); applyAllTees(); update(); openMore(); }
  else if (a === 'teec') pickTeeColour(t.dataset.c);
  else if (a === 'teec-set') startPin(t.dataset.c);
  else if (a === 'teec-map') { S.teeBy[CID] = ''; saveS(); applyAllTees(); update(); closeSheet(); toast('Using the mapped tee'); }
  else if (a === 'tee-gps') { closeSheet(); teeFromGps(); }
  else if (a === 'tee-reset') { closeSheet(); resetTee(); }
  else if (a === 'pin-start') { closeSheet(); startPin(); }
  else if (a === 'pin-export') openTeeExport();
  else if (a === 'tee-copy') { const ta = $('teejson'); ta.select(); try { navigator.clipboard.writeText(ta.value).then(() => toast('Tee pins copied'), () => document.execCommand('copy')); } catch (e) { try { document.execCommand('copy'); } catch (_) {} } }
  else if (a === 'tee-dl') { const b = new Blob([$('teejson').value], { type: 'application/json' }), l = document.createElement('a'); l.href = URL.createObjectURL(b); l.download = 'kaddify-tee-pins-' + CID + '.json'; document.body.appendChild(l); l.click(); l.remove(); setTimeout(() => URL.revokeObjectURL(l.href), 4000); }
  else if (a === 'zoom') { S.zoom = t.dataset.v || (S.zoom === 'hole' ? 'shot' : 'hole'); resetUV(); update(); openMore(); }
  else if (a === 'bad') { closeSheet(); const n = hdOf(S.hole).shots.length; if (n) toggleBad(S.hole, n - 1); }
  else if (a === 'clrt') { st.target = null; closeSheet(); update(); }
  else if (a === 'clrc') { st.cur = curFromGps(); st.test = false; closeSheet(); update(); }
  else if (a === 'putts') { const v = +t.dataset.v; sh.putts = v === 4 && sh.putts >= 4 ? sh.putts + 1 : v; renderFinish(); }
  else if (a === 'base') { sh.base = Math.max(0, sh.base + +t.dataset.d); renderFinish(); }
  else if (a === 'fgo') { const n = sh.n; closeSheet(); showTab('caddie'); setHole(n); }
  else if (a === 'fclear') { const w = hdW(sh.n); w.done = false; w.strokes = null; w.putts = null; saveR(); closeSheet(); update(); }
  else if (a === 'fsave') { const n = sh.n, edit = sh.edit, w = hdW(n); w.putts = sh.putts; w.strokes = sh.base + sh.putts; w.done = true; saveR(); closeSheet();
    if (!edit && n < HOLES.length && $('v-caddie').classList.contains('active')) { setHole(n + 1); toast('Hole ' + n + ': ' + w.strokes + ' (' + relStr(w.strokes - HOLES[n - 1].par) + ')'); } else { update(); if (!edit && n === HOLES.length) toast('Round complete'); } }
  else if (a === 'nr-yes') { archiveRound(); closeSheet(); setHole(1); showTab('score'); toast('New round started'); } }

/* ---------- Score tab ---------- */
function archiveRound() { const m = summ(); if (m.thru || Object.values(R.holes).some(o => o.shots.length)) PAST.unshift({ id: R.id, start: R.start, end: new Date().toISOString(), holes: R.holes, sc: m.sc, par: m.par, thru: m.thru, putts: m.putts }); PAST = PAST.slice(0, 50);
  R = newRound(); saveR(); window.__caddie.rounds = PAST; }
function allShots(rounds) { const o = []; rounds.forEach(r => Object.keys(r.holes).forEach(n => r.holes[n].shots.forEach(s => o.push(Object.assign({ hole: +n }, s))))); return o; }
function renderScore() { const el = $('v-score'); if (!el || !HOLES.length) return;
  const rowFor = h => { const o = hdOf(h.ref), d = o.done ? o.strokes - h.par : null, c = d == null ? '' : d < 0 ? 'under' : d > 0 ? 'over' : '';
    return '<tr class="hr' + (h.ref === S.hole ? ' cur' : '') + '" data-hole="' + h.ref + '"><td>' + h.ref + '</td><td>' + h.par + '</td><td><b>' + (o.done ? o.strokes : (o.shots.length || o.pen) ? '<span class="dim">' + (o.shots.length + o.pen) + '…</span>' : '–') + '</b></td><td>' + (o.done ? o.putts : '–') + '</td><td class="' + c + '">' + (d == null ? '–' : relStr(d)) + '</td></tr>'; };
  const sumRow = (lab, m) => '<tr class="sum"><td>' + lab + '</td><td>' + m.ptot + '</td><td>' + (m.thru ? m.sc : '–') + '</td><td>' + (m.thru ? m.putts : '–') + '</td><td>' + (m.thru ? relStr(m.d) : '–') + '</td></tr>';
  const f = HOLES.filter(h => h.ref <= 9).map(rowFor).join(''), b = HOLES.filter(h => h.ref > 9).map(rowFor).join('');
  const ss = []; Object.keys(R.holes).forEach(n => R.holes[n].shots.forEach(x => ss.push(Object.assign({ hole: +n }, x))));
  const tees = ss.filter(x => x.n === 1 && HOLES[x.hole - 1].par >= 4), fir = tees.filter(x => x.landed === 'fairway' || x.landed === 'green').length, pt = summ().putts;
  let html = '<div class="statstrip" id="rstats"><div><b>' + (tees.length ? fir + '/' + tees.length : '–') + '</b><span>Fairways</span></div><div><b>' + ss.filter(x => x.landed === 'rough').length + '</b><span>Rough</span></div><div><b>' + ss.filter(x => x.landed === 'bunker').length + '</b><span>Bunkers</span></div><div><b>' + pt + '</b><span>Putts</span></div></div><h2>Scorecard</h2><div class="card"><table class="sc" id="sctable"><tr><th>Hole</th><th>Par</th><th>Score</th><th>Putts</th><th>+/−</th></tr>' + f + (b ? sumRow('Front 9', summ(1, 9)) + b + sumRow('Back 9', summ(10, 99)) : '') + sumRow('Total', summ()) + '</table><div class="dim" style="font-size:12px;margin-top:4px">Tap a hole to edit its score / putts or jump to it.</div></div>';
  const cur = Object.keys(R.holes).map(Number).sort((a, b) => a - b), rows = [];
  cur.forEach(n => R.holes[n].shots.forEach((s, i) => rows.push('<tr class="' + (s.bad ? 'badrow' : n === S.hole ? 'act' : '') + '"><td>' + n + '</td><td>' + s.n + '</td><td>' + s.club + '</td><td>' + (s.lie ? cap(s.lie) : '–') + '</td><td>' + fmt(dU(s.m)) + ' ' + dUnit() + (typeof s.lat === 'number' && Math.abs(s.lat) >= 1 ? ' <span class="dim">' + fmt(dU(Math.abs(s.lat))) + (s.lat > 0 ? 'R' : 'L') + '</span>' : '') + '</td><td><button class="badbtn' + (s.bad ? ' on' : '') + '" data-bad="' + n + ':' + i + '" aria-pressed="' + !!s.bad + '">' + (s.bad ? 'Bad' : 'Bad shot') + '</button></td></tr>')));
  html += '<h2>Shot log</h2><div class="card" id="shotlog">' + (rows.length ? '<table class="slog"><tr><th>Hole</th><th>Shot</th><th>Club</th><th>Lie</th><th>Dist</th><th></th></tr>' + rows.join('') + '</table><div class="dim" style="font-size:12px;margin-top:4px">Bad shots still count on the scorecard but are left out of club averages.</div>' : '<div class="dim">No shots logged yet. Tap Mark Ball after each shot.</div>') + '</div>';
  const L = learned(), ar = bag.filter(k => L[k.n]).map(k => { const a = L[k.n], g = a.good.length, eff = S.learn && g >= MIN_LEARN;
    return '<tr><td>' + k.n + '</td><td><b>' + (g ? fmt(dU(a.avg)) : '–') + '</b> <span class="dim">' + dUnit() + '</span></td><td class="dim">' + totTxt(a) + '</td><td>' + (eff ? '<span class="lrn">in use</span>' : fmt(dU(k.c / YD))) + '</td></tr>' + ''; });
  { const sv = ss.reduce((t, x) => t + (x.sv || 0), 0), nsv = ss.filter(x => x.sv).length;
    html += '<h2>Round recap</h2><div class="card recap" id="recap">' + (nsv ? '<div class="big">About ' + fmt(sv, 1) + ' strokes saved</div><div class="dim">By playing safe on ' + nsv + (nsv === 1 ? ' hole' : ' holes') + ' (tighter club or aim away from trouble)</div>' : '<div class="dim">Safe-play savings appear here as you log tee shots.</div>') + '</div>'; }
  html += '<h2>Club averages</h2><div class="card" id="clubavg">' + learnCtl() + (ar.length ? '<table class="slog"><tr><th>Club</th><th>Clean</th><th>All shots</th><th>Bag</th></tr>' + ar.join('') + '</table><div class="dim" style="font-size:12px;margin-top:4px">Shots from rough/bunker and bad shots are excluded. Clean is the number the caddie plays to. All shots includes every miss.</div>' : '<div class="dim">Averages appear once shots are logged.</div>') + '</div>';
  html += '<h2>Past rounds</h2><div class="card" id="past">' + (PAST.length ? PAST.map(r => '<div class="row"><span>' + new Date(r.start).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }) + ' · ' + r.thru + (r.thru === 1 ? ' hole' : ' holes') + '</span><b>' + r.sc + ' (' + (r.thru ? relStr(r.sc - r.par) : '–') + ')</b></div>').join('') : '<div class="dim">No past rounds yet.</div>') + '</div>' +
    '<div style="padding:0 8px"><button id="btn-newround" style="width:100%">New round</button></div>';
  el.innerHTML = html; }
function scoreClick(e) { const bb = e.target.closest('[data-bad]'); if (bb) { const [n, i] = bb.dataset.bad.split(':').map(Number); return toggleBad(n, i); }
  const lb = e.target.closest('[data-learn]'); if (lb) { S.learn = lb.dataset.learn === '1'; saveS(); update(); return; }
  const rb = e.target.closest('[data-lrst]'); if (rb) { resetLearned(rb.dataset.lrst); renderScore(); update(); return; }
  if (e.target.closest('#btn-newround')) { sh = { t: 'nr' }; return openSheet('<h2>Start a new round?</h2><div class="dim" style="margin-bottom:8px">The current round is saved to Past rounds.</div><button class="primary" data-act="nr-yes">Archive &amp; start new round</button><button class="sec" data-act="close" style="width:100%;margin-top:6px">Cancel</button>'); }
  const r = e.target.closest('tr[data-hole]'); if (r) openFinish(+r.dataset.hole); }

function wire() {
  $('prev').onclick = () => setHole(S.hole - 1); $('next').onclick = () => setHole(S.hole + 1);
  { const td = $('teedot'), stop = e => e.stopPropagation();
    td.addEventListener('click', e => { e.stopPropagation(); e.preventDefault(); openTeeChooser(); });
    td.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); openTeeChooser(); } });
    td.addEventListener('keyup', e => { if (e.key === ' ') { e.stopPropagation(); e.preventDefault(); } }); ['pointerdown', 'touchstart'].forEach(ev => td.addEventListener(ev, stop, { passive: true })); }
  $('teeprompt').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; hideTeePrompt(); if (b.dataset.tp && b.dataset.tp !== 'x') { pickTeeColour(b.dataset.tp); } });
  $('hpick').onclick = openHoles; $('cpill').onclick = openCourses;
  $('windpill').onclick = openWind; $('teepill').onclick = () => { if (curHole().teeSrc === 'gps') resetTee(); else teeFromGps(); };
  $('pinbar').addEventListener('click', e => { const t = e.target.closest('button'); if (!t || !st.pin) return; const h = curHole();
    if (t.dataset.pc) { st.pin.col = t.dataset.pc; { const cp = colPin(h, t.dataset.pc); st.pin.p = (cp ? cp.p : h.tee0).slice(); } renderPinbar(); draw(); } else if (t.dataset.pa === 'done') endPin(); else if (t.dataset.pa === 'reset') { clearTeePin(S.hole, st.pin.col); { const cp = colPin(h, st.pin.col); st.pin.p = (cp ? cp.p : h.tee0).slice(); } renderPinbar(); update(); toast(teeCol(st.pin.col)[1] + ' pin cleared'); } });
  const pinXY = e => { const r = cv.getBoundingClientRect(); return s2xy(e.clientX - r.left, e.clientY - r.top); };
  cv.addEventListener('pointerdown', e => { if (!st.pin || st.anim) return; st.pin.drag = true; try { cv.setPointerCapture(e.pointerId); } catch (_) {} st.pin.p = pinXY(e); draw(); e.preventDefault(); });
  let pinRaf = 0;
  cv.addEventListener('pointermove', e => { if (st.pin && st.pin.drag) { st.pin.p = pinXY(e); if (!pinRaf) pinRaf = requestAnimationFrame(() => { pinRaf = 0; draw(); }); } });
  const pinUp = () => { if (st.pin && st.pin.drag) { st.pin.drag = false; pinSave(); } }; cv.addEventListener('pointerup', pinUp); cv.addEventListener('pointercancel', pinUp);
  document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
  $('resetview').onclick = resetView;
  if ($('btn-3d')) $('btn-3d').onclick = open3D;
  if ($('btn-course')) $('btn-course').onclick = () => setCourseView(false);
  wireGestures();
  cv.addEventListener('click', e => { if (performance.now() - G.lastTap < 800 || G.pts.size) return; mapTap(e.clientX, e.clientY); });   // synthetic / mouse clicks that did not come through the pointer gesture path
  $('lastshot').onclick = e => { if (e.target.closest('#btn-undo')) undo(); };
  $('puttbar').onclick = e => { const b = e.target.closest('[data-putt]'); if (b) quickFinish(+b.dataset.putt); };
  $('btn-mark').onclick = markBall;
  $('btn-club').onclick = openClubs;
  $('btn-more').onclick = openMore;
  $('sheet').addEventListener('click', sheetClick);
  $('sheet').addEventListener('input', e => { const id = e.target.id;
    if (id === 'wsp2' || id === 'wdir2') { if (id === 'wsp2') { S.manual.ms = isYd() ? e.target.value / MPH : e.target.value / 3.6; $('wsp2v').textContent = e.target.value + ' ' + wUnit(); } else { S.manual.dir = +e.target.value; $('wdir2v').textContent = e.target.value + '°'; } S.windMode = 'manual'; saveS(); update(); return; }
    if (e.target.id === 'crsq') { cq = e.target.value; const l = $('crsl'); if (l) l.innerHTML = crsListHtml(); } });
  $('v-score').addEventListener('click', scoreClick);
  const setup = $('v-setup');
  setup.addEventListener('click', e => { const t = e.target.closest('button'); if (!t) return; const d = t.dataset;
    if (d.act === 'courses') { openCourses(); return; } else if (d.act === 'offline') { saveOffline(); return; }
    if (d.course) { switchCourse(d.course, true); return; } else if (d.cond) { S.cond = d.cond; } else if (d.tm) { S.tempMode = d.tm; } else if (d.wm) { S.windMode = d.wm; } else if (d.hr) { S.hourIdx = d.hr === 'live' ? null : +d.hr; } else if (d.cd) { S.manual.dir = +d.cd; } else if (d.learn) { S.learn = d.learn === '1'; }
    else if (d.shape) { S.shape = d.shape; } else if (d.hand) { S.hand = d.hand; } else if (d.aim) { S.aimBias = d.aim === '1'; } else if (d.lrst) { resetLearned(d.lrst); } else if (d.u) { S.units = d.u; } else if (d.ah) { S.autoHole = d.ah === '1'; } else if (t.id === 'btn-wxr') { fetchWind(true); return; }
    else if (d.lid) { S.lidarBunkers = d.lid === '1'; HOLES.forEach(h => { delete h._adv; delete h._advHD; }); } else if (t.id === 'btn-tour') { openOnboard(0); return; } else if (t.id === 'btn-quickbag') { openOnboard(0, true); return; }
    else if (t.id === 'btn-wxauto') { S.cond = 'auto'; S.windMode = 'auto'; S.tempMode = 'auto'; S.hourIdx = null; }
    else if (t.id === 'btn-bagreset') { bag = JSON.parse(JSON.stringify(DEFAULT_BAG)); saveBag(); } else return;
    saveS(); renderSetup(); update(); });
  setup.addEventListener('input', e => { const t = e.target;
    if (t.id === 'tmp') { S.manualT = +t.value; $('tmpv').textContent = t.value + '°C'; }
    else if (t.id === 'wsp') { S.manual.ms = isYd() ? t.value / MPH : t.value / 3.6; $('wspv').textContent = t.value + ' ' + wUnit(); }
    else if (t.id === 'wdir') { S.manual.dir = +t.value; $('wdirv').textContent = t.value + '°'; }
    else if (t.dataset.c != null) { const v = parseFloat(t.value); if (v > 0) bag[+t.dataset.c].c = isYd() ? v : v * YD; saveBag(); }
    else if (t.dataset.on != null) { bag[+t.dataset.on].on = t.checked; saveBag(); }
    else return; saveS(); update(); });
  setup.addEventListener('change', e => { if (e.target.id === 'wsp' || e.target.id === 'wdir') renderWind(); if (e.target.id === 'tmp') renderCond(); renderWxSum(); });
  $('onboard').addEventListener('click', onboardClick);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { if (!$('onboard').hidden) closeOnboard(false); else if (!$('sheet').hidden) closeSheet(); else if (st.greenView) setGreenView(false); else if (st.courseView) setCourseView(false); else if (!uvIdle()) resetView(); } });   // desktop: Esc backs out
  document.addEventListener('gesturestart', e => e.preventDefault(), { passive: false });   // iOS Safari ignores user-scalable=no: never let a pinch zoom the app chrome
  document.addEventListener('gesturechange', e => e.preventDefault(), { passive: false });
  document.addEventListener('dblclick', e => { if (e.target.closest && e.target.closest('#mapwrap')) e.preventDefault(); }, { passive: false });
  let rt = 0; const refit = () => { cancelAnimationFrame(rt); rt = requestAnimationFrame(() => { if (!$('v-caddie').classList.contains('active')) return; const r = $('mapwrap').getBoundingClientRect(); if (Math.round(r.width) === W && Math.round(r.height) === H) return; fitCanvas(); update(); }); };
  window.addEventListener('resize', refit); if (window.ResizeObserver) new ResizeObserver(refit).observe($('mapwrap'));
  document.addEventListener('visibilitychange', () => { if (!document.hidden && (!st.wx || Date.now() - st.wx.t > WX_TTL)) fetchWind(); });
  setInterval(() => { if (!document.hidden && (!st.wx || Date.now() - st.wx.t > WX_TTL)) fetchWind(); }, 120000);
}

/* ---------- v14b: map taps, pinch-to-zoom / drag-pan (Hole + Green View), swipe up to leave Green View ----------
   The gesture moves the last rendered frame with a GPU CSS transform (smooth at 60 fps); on release the new zoom / pan is committed to st.uv and the map re-renders sharp. */
function mapTap(cx, cy) { if (st.anim || st.pin || !h_ok()) return; if (st.courseView) return coTap(cx, cy); const r = $('mapwrap').getBoundingClientRect(), [x, y] = s2xy(cx - r.left, cy - r.top), h = curHole();
  if (st.greenView) {   // Green View: a tap on the green moves the pin there, a tap off it places the ball
    if (inPoly(x, y, h.gr) || edgeDist(h, x, y) < 1) { st.target = { x, y }; update(); toast('Pin set · ' + fmt(dU(hyp(x - st.ball.x, y - st.ball.y))) + ' ' + dUnit(), 1400); }
    else { st.cur = { x, y, src: 'tap' }; st.test = true; autoLie(); update(); }
    return; }
  if (inPoly(x, y, h.gr) || edgeDist(h, x, y) < 1.5) return setGreenView(true);
  const hb = bunkerAt(h, x, y) || null, hl = !hb && S.lidarBunkers ? lidarAt(h, x, y) : null;
  if (st.place === 'ball') { st.cur = { x, y, src: 'tap' }; st.test = true; } else st.target = { x, y }; autoLie(); update();
  if (hb) toast(bunkerTxt(hb.bi) + (hb.bi.ok ? ' · ' + hb.bi.cls : ''), 3200); else if (hl) toast(lidarTxt(hl), 3200); }
/* v15: smooth pinch / pan. While fingers are down the LAST RENDERED FRAME is moved with a GPU CSS transform (translate3d + scale, rAF-batched):
   no canvas redraw, no tile fetch, no HUD / DOM work per touchmove. An "overscan" layer (#gl, built once at gesture start from already-cached tiles only)
   sits under the frame and extends 75% of a screen beyond every edge, so panning / zooming out never exposes black. When the last finger lifts the transform is
   committed into st.uv, ONE sharp render happens and the transform is removed in the same task (same paint = no flash / snap). */
const G = { pts: new Map(), mode: null, k: 1, tx: 0, ty: 0, k0: 1, f0: [0, 0], d0: 1, lastTap: -1e9, wheelT: 0, settleT: 0, raf: 0, animRaf: 0, on: false, v0: null, gl: null, ox: 0, oy: 0, key: '' };
const uvIdle = () => !st.uv || (Math.abs(st.uv.z - 1) < 0.02 && Math.abs(st.uv.du) < 1 && Math.abs(st.uv.dv) < 1);
const zLim = () => st.courseView ? [1, 7] : st.greenView ? [0.6, 4] : [0.8, 7];
function renderResetBtn() { coSyncBtn(); const b = $('resetview'); const hideR = uvIdle() || !!st.pin || !!st.anim || G.on; if (b) b.hidden = hideR; const b3 = $('btn-3d'); if (b3) { b3.hidden = !!st.greenView || !!st.courseView || !!st.pin || !!st.anim || G.on || !DEM || !st.calc; b3.classList.toggle('below-reset', !hideR); } }
const gxStr = () => G.k === 1 && !G.tx && !G.ty ? '' : 'translate3d(' + G.tx.toFixed(2) + 'px,' + G.ty.toFixed(2) + 'px,0) scale(' + G.k.toFixed(5) + ')';
/* v16: live view for the overlay layer. Screen point s of the gesture-start frame lands at k * s + t, so the view that
   reproduces it is scale sc*k with the centre shifted by the same formula applyUV() uses when the gesture commits. */
function liveView() { const b0 = G.v0; if (!b0 || !view) return false; const k = G.k || 1, sc = b0.sc, yc = YC();
  view = { sc: sc * k, cu: b0.cu - (k * W / 2 + G.tx - W / 2) / (sc * k), cv: b0.cv + (k * yc + G.ty - yc) / (sc * k), f: view.f, yc, base: b0.base }; return true; }
function drawLive() {   // v49: direct GPU mosaic blit on #map + cached vectors/Green View on #ovl — ZERO renderShade/corridorMask/gvSurface rebuilds mid-gesture!
  if (!octx || !G.v0 || !st.calc || !C || st.anim) return; const saved = view;
  try { if (!liveView()) return; st.gxLive = true; const h = curHole(), swY = swipeLive() && G.ty ? G.ty : 0;
    ctx = baseCtx; ctx.setTransform(MAP_DPR, 0, 0, MAP_DPR, 0, 0); ctx.fillStyle = '#18241b'; ctx.fillRect(0, 0, W, H);
    if (!mosDraw(ctx, MAP_DPR, swY ? [0, swY] : null) && bg) ctx.drawImage(bg, 0, swY, W, H);
    ctx = octx; ctx.setTransform(DPR, 0, 0, DPR, 0, 0); ctx.clearRect(0, 0, W, H); ov.classList.remove('anim');
    if (swY) ctx.translate(0, swY);
    if (st.courseView) drawCourseOverview(); else drawVectors(h, st.calc, C.features); G.liveN = (G.liveN || 0) + 1; }
  catch (e) { console.warn('live overlay', e); }
  finally { LQ = null; st.gxLive = false; ctx = baseCtx || ctx; view = saved; } }
const swipeLive = () => G.mode === 'swipe' && !G.on;
function gxSet() { cv.style.transform = ''; if (G.gl) G.gl.style.transform = '';   // v47: no CSS transforms during gestures
  if (G.on || swipeLive()) { if (swipeLive() && !G.v0 && view) G.v0 = { sc: view.sc, cu: view.cu, cv: view.cv, base: view.base }; drawLive(); } }
function gxReq() { if (!G.raf) G.raf = requestAnimationFrame(() => { G.raf = 0; gxSet(); }); }   // batch transform writes: at most one per frame
const gxKey = () => CID + ':' + S.hole + ':' + !!st.greenView + ':' + !!st.courseView;
const gxKMin = () => G.gl ? Math.max(W / (W + 2 * G.ox), H / (H + 2 * G.oy)) : 0.05;
function gxClampPos() { if (!G.gl) return; const k = G.k; G.tx = Math.min(k * G.ox, Math.max(W - k * (W + G.ox), G.tx)); G.ty = Math.min(k * G.oy, Math.max(H - k * (H + G.oy), G.ty)); }   // the viewport always stays inside the overscan layer
function clampK(k) { const v = G.v0 || view; if (v && v.base) { const [lo, hi] = zLim(), z = v.sc * k / v.base.sc; k = z < lo ? lo * v.base.sc / v.sc : z > hi ? hi * v.base.sc / v.sc : k; } return Math.max(gxKMin(), k); }
/* overscan layer: aerial tiles that are ALREADY cached (parent-tile fallback), dimmed like the far corridor; missing tiles are requested async and only appear in the settled render */
function gxBuildLayer() { G.ox = Math.round(W * 0.75); G.oy = Math.round(H * 0.75); G.gl = null; }   // v47: gestures redraw the base canvas directly; no CSS-transformed overscan layer
function gxBegin() { if (G.on) return; G.on = true; st.gx = true; G.key = gxKey(); G.v0 = view ? { sc: view.sc, cu: view.cu, cv: view.cv, base: view.base } : null; G.k = 1; G.tx = G.ty = 0;
  G.ovR = ovRects(); gxBuildLayer(); const b = $('resetview'); if (b) b.hidden = true; }
function gxEnd() {
  clearTimeout(G.settleT); clearTimeout(G.wheelT); cancelAnimationFrame(G.raf); G.raf = 0; if (G.animRaf) { cancelAnimationFrame(G.animRaf); G.animRaf = 0; } if (!G.on) return;
  if (G.key === gxKey() && G.v0 && G.v0.base && (Math.abs(G.k - 1) >= 1e-3 || Math.abs(G.tx) >= 0.5 || Math.abs(G.ty) >= 0.5)) applyUV(G.k, G.tx, G.ty, G.v0);
  const pend = st.gxPend; G.on = false; st.gx = false; st.gxPend = false; st.dragging = false; st.bgKey = ''; G.mode = null; G.ovR = null;
  if (pend) update(); else draw();                       // ONE sharp render (corridor blur / dim included) ...
  G.k = 1; G.tx = G.ty = 0; G.v0 = null; cv.style.transform = ''; cv.style.willChange = '';   // ... and the transform comes off in the same task, so the browser paints both together
  if (ov) ov.style.transform = ''; if (G.gl) { G.gl.remove(); G.gl.width = G.gl.height = 0; G.gl = null; } renderResetBtn(); }
function applyUV(k, tx, ty, baseV) {
  const sc = baseV.sc, yc = YC(), b = baseV.base, cu2 = baseV.cu - (k * W / 2 + tx - W / 2) / (sc * k), cv2 = baseV.cv + (k * yc + ty - yc) / (sc * k);
  const mu = W / b.sc * 1.5, mv = H / b.sc * 1.5;
  st.uv = { z: sc * k / b.sc, du: Math.max(-mu, Math.min(mu, cu2 - b.cu)), dv: Math.max(-mv, Math.min(mv, cv2 - b.cv)) }; if (uvIdle()) resetUV(); }
/* Reset view: glide back with a GPU transform when the target is covered by the overscan layer, otherwise snap */
function resetView() { gxEnd(); if (!view || !view.base || !W || st.anim) { resetUV(); st.bgKey = ''; renderResetBtn(); update(); return; }
  const b = view.base, v = view, k = b.sc / v.sc, yc = YC(), tx = (v.cu - b.cu) * b.sc + W / 2 - k * W / 2, ty = (b.cv - v.cv) * b.sc + yc - k * yc;
  gxBegin(); const ok = k >= gxKMin() && tx - k * G.ox <= 1 && tx + k * (W + G.ox) >= W - 1 && ty - k * G.oy <= 1 && ty + k * (H + G.oy) >= H - 1;
  if (!ok || matchMedia('(prefers-reduced-motion: reduce)').matches) { G.k = k; G.tx = tx; G.ty = ty; gxEnd(); return; }
  const t0 = performance.now(), D = 260, step = now => { const t = Math.min(1, (now - t0) / D), e = 1 - Math.pow(1 - t, 3); G.k = 1 + (k - 1) * e; G.tx = tx * e; G.ty = ty * e; gxSet();
    if (t < 1) G.animRaf = requestAnimationFrame(step); else { G.animRaf = 0; G.k = k; G.tx = tx; G.ty = ty; gxEnd(); } };
  G.animRaf = requestAnimationFrame(step); }
function wireGestures() { const wrap = $('mapwrap'), rel = e => { const r = wrap.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const two = () => { const [a, b] = [...G.pts.values()]; return { d: hyp(a[0] - b[0], a[1] - b[1]) || 1, m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] }; };
  /* (re)base the gesture on whatever is on screen right now: remember which FRAME point sits under the fingers' midpoint, so continuing 1 <-> 2 fingers never jumps */
  const anchor = () => { G.k0 = G.k; if (G.pts.size >= 2) { const q = two(); G.d0 = q.d; G.f0 = [(q.m[0] - G.tx) / G.k, (q.m[1] - G.ty) / G.k]; }
    else if (G.pts.size === 1) { const p = [...G.pts.values()][0]; G.f0 = [(p[0] - G.tx) / G.k, (p[1] - G.ty) / G.k]; } };
  const follow = () => { if (!G.on) return; let m, k = G.k0; if (G.pts.size >= 2) { const q = two(); m = q.m; k = clampK(G.k0 * q.d / G.d0); } else if (G.pts.size === 1) m = [...G.pts.values()][0]; else return;
    G.k = k; G.tx = m[0] - k * G.f0[0]; G.ty = m[1] - k * G.f0[1]; gxClampPos(); gxReq(); };
  G.down = e => { if (st.pin || st.anim || !h_ok()) return; if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (G.animRaf) { cancelAnimationFrame(G.animRaf); G.animRaf = 0; }   // grab the map mid-glide
    clearTimeout(G.settleT); G.pts.set(e.pointerId, rel(e)); try { cv.setPointerCapture(e.pointerId); } catch (_) {}
    if (G.pts.size === 1) { G.mode = 'tap'; G.t0 = performance.now(); G.start = rel(e); if (G.on) anchor(); }
    else if (G.pts.size === 2) { G.mode = 'pinch'; gxBegin(); anchor(); }
    e.preventDefault(); };
  cv.addEventListener('pointerdown', G.down);
  const onMove = e => { if (!G.pts.has(e.pointerId)) return; const p = rel(e); G.pts.set(e.pointerId, p);
    if (G.mode === 'pinch') { follow(); return; }
    const dx = p[0] - G.start[0], dy = p[1] - G.start[1];
    if (G.mode === 'tap' && hyp(dx, dy) > 9) { G.mode = !G.on && st.greenView && uvIdle() && G.k === 1 && dy < 0 && Math.abs(dy) > Math.abs(dx) * 1.2 ? 'swipe' : 'pan'; if (G.mode === 'pan') { gxBegin(); anchor(); if (G.start) G.f0 = [(G.start[0] - G.tx) / G.k, (G.start[1] - G.ty) / G.k]; } }
    if (G.mode === 'pan') follow();
    else if (G.mode === 'swipe') { G.ty = Math.min(0, dy) * 0.35; G.tx = 0; gxReq(); $('mapwrap').classList.toggle('gvgo', dy < -60); } };
  cv.addEventListener('pointermove', onMove);
  const up = e => { if (!G.pts.has(e.pointerId)) return; const p = rel(e); G.pts.delete(e.pointerId);
    if (G.mode === 'pinch') { G.lastTap = performance.now();   // one finger lifted: keep the current transform, re-anchor the remaining finger exactly where the map is
      if (G.pts.size >= 2) anchor(); else if (G.pts.size === 1) { G.mode = 'pan'; G.start = [...G.pts.values()][0]; anchor(); } else { G.mode = null; G.settleT = setTimeout(gxEnd, 90); } return; }
    if (G.pts.size) { if (G.mode === 'pan') anchor(); return; }
    const dx = p[0] - G.start[0], dy = p[1] - G.start[1], dt = performance.now() - G.t0, m = G.mode; G.mode = null;
    if (m !== 'tap') G.lastTap = performance.now();   // a drag / swipe must never also fire the mouse click that follows it
    if (m === 'tap' && e.type !== 'pointercancel') { if (dt < 700) { G.lastTap = performance.now(); gxEnd(); mapTap(e.clientX, e.clientY); } else gxEnd(); return; }
    if (m === 'tap') { gxEnd(); return; }
    if (m === 'swipe') { $('mapwrap').classList.remove('gvgo'); cancelAnimationFrame(G.raf); G.raf = 0; const go = e.type !== 'pointercancel' && (dy < -60 || (dy < -30 && dt < 320)) && Math.abs(dy) > Math.abs(dx);
      G.k = 1; G.tx = G.ty = 0; if (go) { G.ty = 0; setGreenView(false); } else { G.ty = 0; } G.v0 = null; draw(); return; }   // v15: not far enough -> glide back instead of snapping
    if (m === 'pan') { if (e.type === 'pointercancel') gxEnd(); else G.settleT = setTimeout(gxEnd, 90); } };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  G.glOn = gl => { gl.addEventListener('pointermove', onMove); gl.addEventListener('pointerup', up); gl.addEventListener('pointercancel', up); };
  G.wheel = e => { if (st.pin || st.anim || !h_ok() || G.pts.size) return; e.preventDefault(); gxBegin(); const m = rel(e), s0 = [(m[0] - G.tx) / G.k, (m[1] - G.ty) / G.k];   // desktop: wheel / trackpad zoom about the cursor
    G.k = clampK(G.k * Math.exp(-Math.max(-60, Math.min(60, e.deltaY * (e.deltaMode === 1 ? 16 : 1))) * 0.004)); G.tx = m[0] - G.k * s0[0]; G.ty = m[1] - G.k * s0[1]; gxClampPos(); gxReq(); clearTimeout(G.wheelT); G.wheelT = setTimeout(gxEnd, 160); };
  cv.addEventListener('wheel', G.wheel, { passive: false });
}

/* ---------- v14b: 20-second onboarding (first launch / first sign-in): quick bag setup, then a 3-card overview ---------- */
const PRESETS = { short: [180, 115], average: [210, 135], long: [240, 155] };
const OB = { step: 0, hand: 'R', shape: 'slight', preset: null, dr: 235, i7: 155, touched: false, fromSettings: false };
/* whole bag from just Driver + 7-iron carry (metres): clubs between them are spaced like the default bag, shorter clubs scale with the 7-iron */
function bagFrom(drM, i7M) { const D0 = 235, I0 = 155; return DEFAULT_BAG.map(k => { const t = k.c / YD, nt = t >= I0 ? i7M + (t - I0) / (D0 - I0) * (drM - i7M) : t * i7M / I0, r = nt / t, cur = bag.find(b => b.n === k.n);
  return { n: k.n, c: nt * YD, mn: k.mn * r, mx: k.mx * r, on: cur ? cur.on : true }; }); }
const obCarry = n => { const k = bag.find(b => b.n === n); return k ? Math.round(k.c / YD) : null; };
function openOnboard(step, fromSettings) { const el = $('onboard'); if (!el) return; Object.assign(OB, { step: step || 0, hand: S.hand === 'L' ? 'L' : 'R', shape: S.shape === 'fade' ? 'slight' : S.shape, preset: null, touched: false, fromSettings: !!fromSettings, dr: obCarry('Driver') || 235, i7: obCarry('7 Iron') || 155 });
  closeSheet(); el.hidden = false; document.body.classList.add('obopen'); renderOnboard(); }
function closeOnboard(done) { const el = $('onboard'); if (!el) return; el.hidden = true; document.body.classList.remove('obopen'); LS.set('onboarded', 1); if (done) { showTab('caddie'); } }
const OBI = { tee: '<svg viewBox="0 0 64 64" aria-hidden="true"><ellipse cx="32" cy="22" rx="11" ry="15" class="g"/><path d="M32 58V25" class="l"/><circle cx="32" cy="22" r="3.5" class="f"/><circle cx="32" cy="58" r="3" class="w"/></svg>',
  zoom: '<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="10" y="10" width="44" height="44" rx="10" class="o"/><path d="M22 34l-6 6m0 0h6m-6 0v-6M42 30l6-6m0 0h-6m6 0v6" class="l"/><circle cx="32" cy="32" r="3" class="f"/></svg>',
  green: '<svg viewBox="0 0 64 64" aria-hidden="true"><ellipse cx="32" cy="34" rx="22" ry="16" class="o"/><path d="M20 30l8 6m4-12l6 8m4 6l6-6" class="l"/><path d="M32 6v12" class="l"/><path d="M27 52l5-6 5 6" class="w2"/></svg>' };
function renderOnboard() { const el = $('onboard'); if (el.hidden) return; const segB = (k, v, t, cur) => '<button data-ob-' + k + '="' + v + '" class="' + (cur === v ? 'on' : '') + '">' + t + '</button>';
  if (OB.step === 0) { const pv = bagFrom(OB.dr, OB.i7).filter(k => ['Driver', '5 Wood', '5 Iron', '7 Iron', '9 Iron', 'PW'].includes(k.n)).map(k => '<span><b>' + Math.round(dU(k.c / YD)) + '</b>' + abbr(k.n) + '</span>').join('');
    el.innerHTML = '<div class="obwrap"><div class="obtop"><span class="obstep">Step 1 of 2</span><button class="oblink" data-ob="skip">Skip</button></div>' +
      '<h1>Your bag</h1><p class="obsub">Ten seconds. Every club can be fine-tuned later in Settings.</p>' +
      '<div class="obq"><div class="obl">I play</div><div class="seg big">' + segB('hand', 'R', 'Right-handed', OB.hand) + segB('hand', 'L', 'Left-handed', OB.hand) + '</div></div>' +
      '<div class="obq"><div class="obl">My usual shot</div><div class="seg big">' + segB('shape', 'slight', 'Fade', OB.shape) + segB('shape', 'straight', 'Straight', OB.shape) + segB('shape', 'draw', 'Draw', OB.shape) + '</div></div>' +
      '<div class="obq"><div class="obl">How far I hit it</div><div class="seg big">' + segB('preset', 'short', 'Short', OB.preset) + segB('preset', 'average', 'Average', OB.preset) + segB('preset', 'long', 'Long', OB.preset) + '</div>' +
        '<div class="obstp"><span>Driver</span><button data-ob-adj="dr:-5" aria-label="Driver shorter">−</button><b id="ob-dr">' + Math.round(dU(OB.dr)) + '<small>' + dUnit() + '</small></b><button data-ob-adj="dr:5" aria-label="Driver longer">+</button></div>' +
        '<div class="obstp"><span>7-iron</span><button data-ob-adj="i7:-5" aria-label="7-iron shorter">−</button><b id="ob-i7">' + Math.round(dU(OB.i7)) + '<small>' + dUnit() + '</small></b><button data-ob-adj="i7:5" aria-label="7-iron longer">+</button></div>' +
        '<div class="obbag" id="ob-bag">' + pv + '</div></div>' +
      '<button class="primary obgo" data-ob="next">' + (OB.fromSettings ? 'Save bag' : 'Next') + '</button></div>'; return; }
  const card = (i, t, p) => '<div class="obcard">' + OBI[i] + '<div><h3>' + t + '</h3><p>' + p + '</p></div></div>';
  el.innerHTML = '<div class="obwrap"><div class="obtop"><span class="obstep">Step 2 of 2</span><button class="oblink" data-ob="skip">Skip</button></div>' +
    '<h1>How it works</h1><p class="obsub">Three things. That is all.</p>' +
    card('tee', 'Tee to green', 'The big number is your Plays-Like distance and club, already adjusted for slope, wind and weather. Just aim for the gold oval.') +
    card('zoom', 'Tap &amp; zoom', 'Pinch to zoom in. Tap anywhere on the hole to check a lay-up or a hazard.') +
    card('green', 'Read the green', 'Tap the green to read the contours and break. Swipe up to go back to the hole.') +
    '<button class="primary obgo" data-ob="start">Start playing</button><button class="oblink obback" data-ob="back">Back</button></div>'; }
function obApplyBag() { S.hand = OB.hand; S.shape = OB.shape; if (OB.touched) { bag = bagFrom(OB.dr, OB.i7); saveBag(); } saveS(); update(); renderSetupIfOpen(); }
function onboardClick(e) { const t = e.target.closest('button'); if (!t) return; const d = t.dataset;
  if (d.obHand) OB.hand = d.obHand; else if (d.obShape) OB.shape = d.obShape;
  else if (d.obPreset) { OB.preset = d.obPreset; [OB.dr, OB.i7] = PRESETS[d.obPreset]; OB.touched = true; }
  else if (d.obAdj) { const [k, v] = d.obAdj.split(':'); OB[k] = Math.max(k === 'dr' ? 120 : 70, Math.min(k === 'dr' ? 320 : 220, OB[k] + +v)); if (OB.i7 > OB.dr - 30) { if (k === 'dr') OB.i7 = OB.dr - 30; else OB.dr = OB.i7 + 30; } OB.preset = null; OB.touched = true; }
  else if (d.ob === 'skip') return closeOnboard(false);
  else if (d.ob === 'next') { obApplyBag(); if (OB.fromSettings) { closeOnboard(false); toast('Bag saved'); return; } OB.step = 1; }
  else if (d.ob === 'back') OB.step = 0;
  else if (d.ob === 'start') { closeOnboard(true); toast('Enjoy your round'); return; }
  else return;
  renderOnboard(); }
window.addEventListener('kaddify:auth-changed', () => { if (window.KaddifyAuth && window.KaddifyAuth.user && !LS.get('onboarded', null) && booted) openOnboard(0); });   // first sign-in / sign-up on this device

/* ---------- boot ---------- */
/* ---------- course switching ---------- */
const COURSE_CACHE = {}; let booted = false;
/* Course Map Packs: URL resolution. Local base ('data') uses the paths in courses.json as shipped; a remote base (R2) uses <base>/nz/<id>/{course.json,dem.bin}.
   '?v=<rev>' makes each pack individually cache-busted: the service worker keeps one copy per version and only re-downloads a course when its rev/updatedAt changed. */
const MAPS_REMOTE = /^https?:\/\//.test(MAPS_BASE_URL), MAPS_ROOT = MAPS_REMOTE ? MAPS_BASE_URL.replace(/\/$/, '') + '/nz' : MAPS_BASE_URL.replace(/\/$/, '');
const packRev = c => c.rev || c.updatedAt || '';
function packUrl(c, kind) { const file = kind === 'course' ? 'course.json' : 'dem.bin'; let u = /^https?:/.test(c[kind] || '') ? c[kind] : MAPS_REMOTE ? MAPS_ROOT.replace(/\/nz$/, '') + '/' + (ctryOf(c) === 'United States' ? 'us' : 'nz') + '/' + c.id + '/' + file : MAPS_ROOT + '/' + String(c[kind] || (c.id + '/' + file)).replace(/^data\//, '');
  return packRev(c) ? u + '?v=' + encodeURIComponent(packRev(c)) : u; }
let OFF = LS.get('offline', {});   // course id -> rev that is saved on this device for offline play
const offlineStatus = () => { const ids = Object.keys(OFF).filter(id => COURSES.some(c => c.id === id)), stale = ids.filter(id => OFF[id] !== packRev(COURSES.find(c => c.id === id))); return { n: ids.length, stale: stale.length }; };
async function fetchPack(c) { const [cj, buf] = await Promise.all([fetch(packUrl(c, 'course')).then(r => { if (!r.ok) throw new Error(c.id + ' course ' + r.status); return r.json(); }), fetch(packUrl(c, 'dem')).then(r => { if (!r.ok) throw new Error(c.id + ' dem ' + r.status); return r.arrayBuffer(); })]);
  OFF[c.id] = packRev(c); LS.set('offline', OFF); return [cj, buf]; }
async function saveOffline() { const near = lastLL ? COURSES.filter(c => kmTo(c) <= 60) : [], list = near.length ? near : [curCourse()]; let n = 0;
  for (const c of list) { try { toast('Saving ' + c.name + ' (' + (++n) + '/' + list.length + ')…', 4000); await fetchPack(c); } catch (e) { console.warn(e); } }
  toast(list.length + ' course' + (list.length === 1 ? '' : 's') + ' saved for offline play'); renderCourseUI(); }
/* v56: 1-tap offline pack for the active course: course.json, dem.bin, greens_hd.bin, trees.json (kaddify-maps-v1) + overview and green aerial tiles (kaddify-tiles-v1) */
let OFFX = LS.get('offline-full', {}), OFFP = null;
function offBtn() { const c = curCourse(); if (!c) return ''; const busy = OFFP && OFFP.id === c.id, done = !busy && OFFX[c.id] === packRev(c) && OFFX[c.id] !== undefined;
  return '<button class="sec offbtn' + (done ? ' done' : '') + '" data-offl="1"' + (busy ? ' disabled' : '') + '>' + ico(done ? 'check' : 'down') + (busy ? 'Saving ' + OFFP.p + '%' : done ? 'Saved offline' : 'Save offline') + '</button>' + (busy ? '<div class="offprog"><i style="width:' + OFFP.p + '%"></i></div>' : ''); }
function offRefresh() { renderCourseUI(); const e = $('offpick'); if (e) e.innerHTML = offBtn(); }
async function saveOfflinePack() { if (OFFP || !C || !window.caches) { if (!window.caches) toast('Offline saving is not available here'); return; } const c = curCourse(); OFFP = { id: c.id, p: 0 }; offRefresh();
  try { const mc = await caches.open('kaddify-maps-v1'), tc = await caches.open('kaddify-tiles-v1'), abs = u => new URL(u, location.href).href;
    const files = [[packUrl(c, 'course'), true], [packUrl(c, 'dem'), true], [ghdUrl(c), false], [treeUrl(c), false]], tiles = [], seen = new Set();
    const add = t => { const k = t.join('/'); if (!seen.has(k)) { seen.add(k); tiles.push(t); } };
    for (const h of HOLES) { greenDetailTiles(h).forEach(add); } try { const pl = planCourseTiles(); if (pl) pl.list.forEach(add); } catch (e) {}
    const total = files.length + tiles.length; let n = 0; const tick = () => { n++; const p = Math.min(99, Math.round(n * 100 / total)); if (p !== OFFP.p) { OFFP.p = p; offRefresh(); } };
    for (const [u, req] of files) { try { const k = abs(u); if (!(await mc.match(k))) { const r = await fetch(u); if (r.ok) await mc.put(k, r); else if (req) throw new Error('HTTP ' + r.status); } } catch (e) { if (req) throw e; } tick(); }
    await pool(tiles, 6, async ([z, x, y]) => { try { const u = new URL(tileUrl(z, x, y), location.href), key = u.origin + u.pathname + (TILE_US ? u.search : ''); if (!(await tc.match(key))) { const r = await fetch(TILE_US ? key : key + u.search, { mode: 'cors', credentials: 'omit' }); if (r.ok) await tc.put(key, r); } } catch (e) {} tick(); });
    OFFX[c.id] = packRev(c); LS.set('offline-full', OFFX); OFF[c.id] = packRev(c); LS.set('offline', OFF); toast('Saved offline'); }
  catch (e) { console.warn(e); toast('Could not save. Check your signal and try again'); }
  OFFP = null; offRefresh(); }
document.addEventListener('click', e => { if (e.target.closest && e.target.closest('[data-offl]')) saveOfflinePack(); });
const nearestCourse = (lat, lon) => { let b = null; COURSES.forEach(c => { const d = hyp((lon - c.center[1]) * 111320 * Math.cos(c.center[0] * Math.PI / 180), (lat - c.center[0]) * 110574); if (!b || d < b.d) b = { c, d }; }); return b; };
function setImagery(cd) { const us = ctryOf(cd) === 'United States'; if (us !== TILE_US) TILES.clear(); TILE_US = us;
  const mc = $('mapcredit'); if (mc) mc.innerHTML = us ? '<a href="https://www.usgs.gov/centers/eros/science/usgs-eros-archive-aerial-photography-national-agriculture-imagery-program-naip" target="_blank" rel="noopener">USGS NAIP</a> · <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a>' : '<a href="https://www.linz.govt.nz/data/linz-data/linz-basemaps/data-attribution" target="_blank" rel="noopener">© LINZ CC BY 4.0</a> · <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a>'; }
/* ---------- v16: whole-course aerial preload (RAM + Cache API) ----------
   When a course opens, every aerial tile covering the whole course (+80 m margin) is fetched at an overview zoom (z16, plus z15 / z17 while the
   budget allows) and at the sharpest detail zoom that fits, in 6 parallel requests, decoded and kept in the in-memory TILES map. The service worker
   stores the same responses in caches 'kaddify-tiles-v1', so zooming, panning and switching holes draw straight from RAM, and offline too.
   Budget: <= 64 tiles in RAM per course (each decoded 256px tile is 256 KB). Never blocks the hole: it starts after the first render. */
const PRE = { id: '', gen: 0, keys: [], stats: null, indT: 0 };
const PRE_CAP = 64, PRE_MARGIN = 80;
function courseBoundsM(margin) { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  const add = p => { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; };
  const F = C.features || {}; for (const k in F) for (const f of F[k]) for (const r of f.rings) for (const p of r) add(p);
  for (const h of HOLES) { for (const p of h.line) add(p); if (h.gr) for (const r of h.gr) for (const p of r) add(p); }
  if (x0 > x1) return null; return [x0 - margin, y0 - margin, x1 + margin, y1 + margin]; }
function tilesInBounds(b, z) { const n = Math.pow(2, z), ms = [];
  for (const [x, y] of [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]]) { const [la, lo] = xy2ll(x, y); ms.push(mercXY(la, lo)); }
  const tx0 = Math.floor(Math.min(...ms.map(m => m[0])) * n), tx1 = Math.floor(Math.max(...ms.map(m => m[0])) * n);
  const ty0 = Math.floor(Math.min(...ms.map(m => m[1])) * n), ty1 = Math.floor(Math.max(...ms.map(m => m[1])) * n), out = [];
  for (let x = tx0; x <= tx1; x++) for (let y = ty0; y <= ty1; y++) if (x >= 0 && y >= 0 && x < n && y < n) out.push([z, x, y]);
  return out; }
function planCourseTiles() { const M = mosEnsure(); if (!M) return null; const b = courseBoundsM(PRE_MARGIN);
  return { b, list: M.list.slice(), zooms: [M.z], detailZ: null, detailWhole: true, counts: { [M.z]: M.list.length } }; }
function nearestTiles(tiles, n) { const h = curHole(), c = h && h.gc ? xy2ll(h.gc[0], h.gc[1]) : [LAT0, LON0], m = mercXY(c[0], c[1]);
  return tiles.map(t => { const k = Math.pow(2, t[0]); return [t, hyp((t[1] + .5) / k - m[0], (t[2] + .5) / k - m[1])]; }).sort((a, b) => a[1] - b[1]).slice(0, Math.max(0, n)).map(q => q[0]); }
function loadTileP(z, x, y) { return new Promise(res => { const k = z + '/' + x + '/' + y; let t = TILES.get(k);
  if (t && (t.ok || t.bad)) return res(t.ok);
  if (!t) { t = getTile(z, x, y); }
  const img = t.img; if (t.ok) return res(true);
  const done = ok => { img.removeEventListener('load', onL); img.removeEventListener('error', onE); res(ok); }, onL = () => done(true), onE = () => done(false);
  img.addEventListener('load', onL); img.addEventListener('error', onE); setTimeout(() => done(!!t.ok), 15000); }); }   // never let one stalled tile hold the preload open
async function pool(items, n, fn) { let i = 0; const worker = async () => { while (i < items.length) { const it = items[i++]; await fn(it); } }; await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker)); }
function preIndicator(on) { const el = $('tileload'); if (!el) return; clearTimeout(PRE.indT);
  if (on) PRE.indT = setTimeout(() => { el.hidden = false; requestAnimationFrame(() => el.classList.add('on')); }, 350);   // only appears if loading takes a moment
  else { el.classList.remove('on'); PRE.indT = setTimeout(() => { el.hidden = true; }, 260); } }
async function preloadCourse() { if (!C || !HOLES.length) return; const id = CID, gen = ++PRE.gen, t0 = performance.now();
  let plan; try { plan = planCourseTiles(); } catch (e) { console.warn('preload plan', e); return; } if (!plan) return;
  PRE.id = id; const keys = plan.list.map(t => t.join('/')); PRE.keys = keys;
  // keep RAM lean: drop decoded tiles from a previous course that are not part of this plan
  if (TILES.size > PRE_CAP * 2) { const keep = new Set(keys); for (const k of [...TILES.keys()]) if (!keep.has(k)) TILES.delete(k); }
  const stt = PRE.stats = { course: id, planned: plan.list.length, loaded: 0, failed: 0, zooms: plan.zooms, detailZ: plan.detailZ, detailWhole: plan.detailWhole, counts: plan.counts, ms: null, done: false, cacheEntries: null };
  preIndicator(true);
  await pool(plan.list, 6, async ([z, x, y]) => { if (gen !== PRE.gen) return; const ok = await loadTileP(z, x, y); if (ok) stt.loaded++; else stt.failed++; });
  if (gen !== PRE.gen) return;
  // make sure the tiles are persisted for offline use even if the service worker was not controlling this page yet
  try { if (window.caches) { const c = await caches.open('kaddify-tiles-v1'); let n = 0; for (const [z, x, y] of plan.list) { const u = new URL(tileUrl(z, x, y), location.href), key = u.origin + u.pathname + (TILE_US ? u.search : ''); if (await c.match(key)) { n++; continue; }
        try { const res = await fetch(TILE_US ? key : key + u.search, { mode: 'cors', credentials: 'omit' }); if (res.ok) { await c.put(key, res); n++; } } catch (e) {} }
      stt.cacheEntries = n; } } catch (e) {}
  stt.ms = Math.round(performance.now() - t0); stt.done = true; stt.inMemory = keys.filter(k => { const t = TILES.get(k); return t && t.ok; }).length; preIndicator(false);
  st.bgKey = ''; if (!st.gx && !st.anim) update(); }
/* switching holes: spend any spare detail budget on the sharp tiles around the new hole (RAM stays <= PRE_CAP + small slack) */
/* zoom-19 aerial tiles around this green and the next, fetched quietly so Green View opens sharp; shared with the 3D view through open3D() */
const DETAIL_Z = 19;
function greenDetailTiles(h) { if (!h || !h.gc) return []; return tilesInBounds([h.gc[0] - 45, h.gc[1] - 45, h.gc[0] + 45, h.gc[1] + 45], DETAIL_Z); }
function preloadGreenDetail() { if (!HOLES.length || !curHole()) return; try { const n = HOLES[S.hole % HOLES.length], list = greenDetailTiles(curHole()).concat(n && n !== curHole() ? greenDetailTiles(n) : []);
  const want = list.filter(t => { const e = TILES.get(t.join('/')); return !(e && (e.ok || e.bad)); }); if (want.length) pool(want, 4, ([z, x, y]) => loadTileP(z, x, y)); } catch (e) {} }
function preloadHoleDetail() { preloadGreenDetail(); const s = PRE.stats; if (!s || !s.done || s.course !== CID || !s.detailZ || s.detailWhole) return;
  try { const b = courseBoundsM(PRE_MARGIN), all = tilesInBounds(b, s.detailZ).filter(t => { const e = TILES.get(t.join('/')); return !(e && e.ok); });
    const room = Math.max(0, PRE_CAP + 12 - TILES.size); const want = nearestTiles(all, Math.min(12, room)); if (!want.length) return;
    pool(want, 4, ([z, x, y]) => loadTileP(z, x, y)); } catch (e) {} }

/* v47: PWA auto-update. Check for a new sw.js on launch, whenever the app comes back to the foreground and on bfcache resume; a freshly installed worker is told
   to take over at once and the page reloads ONCE onto the new code (never on the very first install, when there was no previous controller). */
function swInit() { const sw = navigator.serviceWorker; let hadCtl = !!sw.controller, reloading = false;
  sw.addEventListener('controllerchange', () => { if (!hadCtl) { hadCtl = true; return; } if (reloading) return; reloading = true; location.reload(); });
  sw.register('sw.js').then(reg => { const skip = w => { if (w && sw.controller) try { w.postMessage({ type: 'SKIP_WAITING' }); } catch (e) {} };
    if (reg.waiting) skip(reg.waiting);
    reg.addEventListener('updatefound', () => { const w = reg.installing; if (!w) return; w.addEventListener('statechange', () => { if (w.state === 'installed') skip(reg.waiting || w); }); });
    const check = () => { try { reg.update().catch(() => {}); } catch (e) {} }; check();
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
    window.addEventListener('pageshow', e => { if (e.persisted) check(); }); }).catch(() => {}); }
async function loadCourse(id) {
  const cd = COURSES.find(c => c.id === id) || COURSES[0]; let k = COURSE_CACHE[cd.id];
  if (!k) { const [cj, buf] = await fetchPack(cd);
    [LAT0, LON0] = cj.meta.origin; DEM = prepDEM(cj.meta.dem, buf); C = cj; prepCourse(cj); k = COURSE_CACHE[cd.id] = { C, DEM, HOLES, o: cj.meta.origin }; }
  if (CID !== cd.id && HOLES.length) { S.holeBy[CID] = S.hole; }                  // remember where we were on the course we're leaving
  C = k.C; DEM = k.DEM; HOLES = k.HOLES; [LAT0, LON0] = k.o; CID = cd.id; setImagery(cd); LS.set('course', CID); TREES = k.trees || null; GHD = k.ghd || null; HOLES.forEach(applyTee); if (st.pin) { st.pin = null; if (cv) cv.style.touchAction = ''; renderPinbar(); }
  R = loadRound(CID); PAST = loadPast(CID); OTHER = [];                             // scores + shot logs: this course only
  COURSES.forEach(c => { if (c.id !== CID) { const r = loadRound(c.id); OTHER.push(r, ...loadPast(c.id)); } }); // learned club averages: all courses (same bag)
  S.hole = Math.min(HOLES.length, Math.max(1, booted ? (S.holeBy[CID] || 1) : S.hole)); S.holeBy[CID] = S.hole; booted = true; saveS();
  st.wx = LS.get(ckey('wx'), null); if (st.wx && !(st.wx.hourly && st.wx.hourly.precipitation)) { st.wx = null; S.hourIdx = null; } st.wxStatus = st.wx ? 'cached' : '';
  st.lie = 'fairway'; st.lieMan = null; st.target = null; st.club = null; st.test = false; st.bgKey = ''; st.shadeKey = ''; st.maskKey = ''; resetUV(); st.ball = lieOf(S.hole); st.cur = curFromGps(); st.calc = null;
  if (cv && W) setTimeout(() => { if (CID === cd.id) preloadCourse(); }, 60);   // v16: whole-course aerial preload, after the hole has rendered
  window.__caddie.course = CID; if (k.trees === undefined) loadTrees(cd, k); if (k.ghd === undefined) { k.ghd = null; loadGreensHD(cd, k); } hideTeePrompt(); tpTries = 0; setTimeout(maybeTeePrompt, 1800); renderCourseUI(); if (cv && W) { update(); renderSetup(); if ($('v-score').classList.contains('active')) renderScore(); fetchWind(); } }
async function switchCourse(id, manual) { if (id === CID) return; coLeave(); if (manual) userSwitched = true; closeSheet();
  try { await loadCourse(id); toast((manual ? 'Course: ' : 'GPS: now at ') + curCourse().name); } catch (e) { console.error(e); toast('Could not load course'); } }
const curCourse = () => COURSES.find(c => c.id === CID) || COURSES[0];
function roundSummary(id) { const r = id === CID ? R : loadRound(id), n = Object.values(r.holes).filter(o => o.done).length; if (!n) return ''; const hs = (id === CID ? HOLES : (COURSE_CACHE[id] || {}).HOLES), sc = Object.values(r.holes).reduce((a, o) => a + (o.done ? o.strokes : 0), 0);
  let par = 0; if (hs) Object.keys(r.holes).forEach(k => { if (r.holes[k].done && hs[k - 1]) par += hs[k - 1].par; }); return ' · round: ' + n + ' hole' + (n === 1 ? '' : 's') + (par ? ' (' + relStr(sc - par) + ')' : ''); }
const REGION_ORDER = ['Northland', 'Auckland', 'Waikato', 'Bay of Plenty', "Gisborne & Hawke's Bay", 'Taranaki & Manawatū', 'Wellington', 'Top of South', 'Canterbury', 'West Coast', 'Otago & Southland'];
const esc = t => String(t).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
let lastLL = null, cq = '', cReg = 'All', cCty = 'All';
const kmTo = c => lastLL ? hyp((lastLL[1] - c.center[1]) * 111320 * Math.cos(c.center[0] * Math.PI / 180), (lastLL[0] - c.center[0]) * 110574) / 1000 : null;
const tag = c => (c.region ? c.region + ' · ' : '') + c.holes + ' holes';
const COUNTRY_ORDER = ['New Zealand', 'United States'];
const countriesPresent = () => { const have = new Set(COURSES.map(ctryOf)); return COUNTRY_ORDER.filter(x => have.has(x)).concat([...have].filter(x => !COUNTRY_ORDER.includes(x)).sort()); };
const crsRow = (c, km) => '<button class="crs ' + (c.id === CID ? 'on' : '') + '" data-course="' + c.id + '"><b>' + esc(c.name) + '</b><small>' + esc(tag(c)) + (c.id === CID ? roundSummary(c.id) : '') + '</small><i>' + (c.id === CID ? ico('check') : km != null ? '<em>' + (km < 10 ? km.toFixed(1) : Math.round(km)) + ' km</em>' : '') + '</i></button>';
const courseBtns = () => COURSES.map(c => crsRow(c, null)).join('');
function regionsPresent() { const have = new Set(COURSES.filter(c => cCty === 'All' || ctryOf(c) === cCty).map(c => c.region).filter(Boolean)); return REGION_ORDER.filter(r => have.has(r)).concat([...have].filter(r => !REGION_ORDER.includes(r)).sort()); }
const ctyPills = () => { const cs = countriesPresent(); return cs.length > 1 ? ['All'].concat(cs).map(r => '<button class="pill ' + (r === cCty ? 'on' : '') + '" data-ccty="' + esc(r) + '">' + esc(r === 'All' ? 'All countries' : r) + '</button>').join('') : ''; };
function crsPills() { const rs = ['All'].concat(lastLL ? ['Nearby'] : [], regionsPresent());
  return rs.map(r => '<button class="pill ' + (r === cReg ? 'on' : '') + '" data-creg="' + esc(r) + '">' + esc(r) + '</button>').join(''); }
function crsListHtml() {
  const q = cq.trim().toLowerCase(); let L = COURSES.filter(c => cCty === 'All' || ctryOf(c) === cCty).map(c => ({ c, km: kmTo(c) }));
  if (cReg === 'Nearby') L = L.filter(x => x.km != null && x.km <= 60); else if (cReg !== 'All') L = L.filter(x => x.c.region === cReg);
  if (q) L = L.filter(x => (x.c.name + ' ' + (x.c.short || '') + ' ' + (x.c.region || '')).toLowerCase().includes(q));
  if (lastLL) L.sort((a, b) => a.km - b.km);
  const cur = L.findIndex(x => x.c.id === CID); if (cur > 0 && !q) L.unshift(L.splice(cur, 1)[0]);
  return L.length ? L.slice(0, 200).map(x => crsRow(x.c, lastLL ? x.km : null)).join('') + (L.length > 200 ? '<div class="dim crsmore">Showing 200 of ' + L.length + ' · refine search</div>' : '') : '<div class="dim crsmore">No courses match</div>'; }
function refreshCourses() { const l = $('crsl'); if (l) l.innerHTML = crsListHtml(); const p = $('crspills'); if (p) p.innerHTML = crsPills(); const k = $('crscty'); if (k) k.innerHTML = ctyPills(); }
function openCourses() { sh = { t: 'course' }; if (cReg === 'Nearby' && !lastLL) cReg = 'All';
  openSheet('<div class="sh-head"><h2>Courses <small class="dim">' + COURSES.length + '</small></h2><button class="sh-done" data-act="close">Done</button></div><input id="crsq" class="crsq" type="search" placeholder="Search courses..." autocomplete="off" autocapitalize="off" spellcheck="false" value="' + esc(cq) + '">' + (countriesPresent().length > 1 ? '<div class="crspills" id="crscty">' + ctyPills() + '</div>' : '') + '<div class="crspills" id="crspills">' + crsPills() + '</div><div class="crslist crsscroll" id="crsl">' + crsListHtml() + '</div><div class="crsfoot"><div class="ctl" id="offpick">' + offBtn() + '</div><details class="helps helps-sheet"><summary>How Kaddify helps</summary><div class="helps-body"><h3 class="helps-title">Your caddie on every shot</h3><p class="helps-intro">Kaddify reads the slopes, greens, trees, and wind on every hole and gives you one clear play.</p><ul class="helps-list"><li><b>Plays-like distance.</b> <span>Accounts for uphill and downhill slopes, live wind, and tree shelter.</span></li><li><b>Club and aim line.</b> <span>Uses your club distances and shot shape to pick the right club, target, and safe miss.</span></li><li><b>Green reads.</b> <span>Shows how the green breaks and where to land your approach for an uphill putt.</span></li><li><b>Adapts to your game.</b> <span>Learns how far and how straight you hit each club. On tight holes it clubs you down or shifts your aim to keep big misses out of trouble, then shows where you saved or lost strokes after the round.</span></li></ul><p class="helps-close"><i>One distance, one club, one target.</i></p></div></details></div>');
  $('spanel').classList.add('crspanel'); }
function renderCourseUI() { const cp = $('cpill'); if (cp && COURSES.length) cp.innerHTML = esc(curCourse().name) + (COURSES.length > 1 ? ico('chevD', 'chev') : ''); const cc = $('coursecard'); if (cc) { const o = offlineStatus();
  cc.innerHTML = '<button class="crsrow" data-act="courses" aria-label="Switch course"><span>' + COURSES.length + ' courses</span><b>' + esc(curCourse().name) + ico('chevR') + '</b></button>' +
    '<div class="ctl">' + offBtn() + '</div><div class="dim" style="font-size:12px">' + o.n + ' saved on this device' + (o.stale ? ' · ' + o.stale + ' updated since (refreshes next time you open them online)' : '') + '</div>'; } }

/* ---------- hooks for auth.js (Supabase cloud sync + admin).  Nothing here talks to a server. ---------- */
function exportData() { const L = learned(), rounds = [];
  const clubs = bag.map(k => { const l = L[k.n]; return { club_name: k.n, carry_m: +(k.c / YD).toFixed(1), spread_m: l && l.latSd != null ? +l.latSd.toFixed(1) : null, lateral_bias_m: l && l.latAvg != null ? +l.latAvg.toFixed(1) : null }; });
  COURSES.forEach(c => { const cur = c.id === CID ? R : loadRound(c.id), past = c.id === CID ? PAST : loadPast(c.id);
    [cur].concat(past).forEach(r => { if (!r || !r.holes || !Object.keys(r.holes).length) return; const done = Object.values(r.holes).filter(o => o.done);
      rounds.push({ course_id: c.id, id: r.id, start: r.start, total: r.sc != null ? r.sc : done.reduce((a, o) => a + o.strokes, 0), data: { holes: r.holes, sc: r.sc, par: r.par, thru: r.thru != null ? r.thru : done.length, putts: r.putts, end: r.end } }); }); });
  return { clubs, shape: S.shape, rounds }; }
function importRounds(courseId, list) { let add = 0; const have = courseId === CID ? PAST : loadPast(courseId), ids = new Set(have.map(r => r.id).concat(courseId === CID ? [R.id] : [loadRound(courseId).id]));
  list.forEach(r => { if (ids.has(r.id)) return; ids.add(r.id); have.unshift(Object.assign({ id: r.id, start: r.start }, r.data)); add++; });
  if (add) { if (courseId === CID) { PAST = have.slice(0, 50); saveR(); } else LS.set(ckey('rounds2', courseId), have.slice(0, 50)); renderScore(); } return add; }
function applyClubs(rows) { rows.forEach(r => { const k = bag.find(b => b.n === r.club_name); if (k && r.carry_m > 0) k.c = r.carry_m * YD; }); saveBag(); update(); renderSetupIfOpen(); }
const bagIsDefault = () => JSON.stringify(bag) === JSON.stringify(DEFAULT_BAG);
window.addEventListener('kaddify:auth-changed', () => { if (sh && sh.t === 'more') openMore(); });
window.KADDIFY_APP = { exportData, importRounds, applyClubs, bagIsDefault, toast, S, saveS, version: 'v14b', teeExport };

async function boot() {
  cv = $('map'); ctx = cv.getContext('2d'); baseCtx = ctx; ov = $('ovl'); octx = ov ? ov.getContext('2d') : null;
  try { COURSES = (await fetch(MAPS_ROOT + '/courses.json', { cache: 'no-cache' }).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })).courses || []; LS.set('courses-index', COURSES); }
  catch (e) { console.warn('courses.json unavailable, using cached/built-in list', e); COURSES = LS.get('courses-index', []); }
  if (!COURSES.length) COURSES = [{ id: 'maungakiekie', name: 'Maungakiekie', short: 'Maungakiekie', holes: 18, course: 'data/course.json', dem: 'data/dem.bin', center: [-36.92311, 174.72635], region: 'Auckland' }];
  if (!COURSES.some(c => c.id === CID)) CID = COURSES[0].id;
  wire(); fitCanvas(); await loadCourse(CID);
  update(); renderSetup(); fetchWind(); startGps();
  if ('serviceWorker' in navigator) swInit();
  if (!LS.get('onboarded', null)) { if (HAD_SETTINGS) LS.set('onboarded', 1); else openOnboard(0); }   // v14b: quick tour once, on first launch only (returning golfers are never nagged)
  window.__caddie.ready = true;
}
Object.defineProperties(window.__caddie, { greensHD: { get: () => ({ loaded: !!GHD, n: GHD ? GHD.n : 0, slug: GHD ? GHD.slug : '', course: CID }) }, trees: { get: () => TREES }, HOLES: { get: () => HOLES }, mos: { get: () => MOS.cv ? { z: MOS.z, w: MOS.cv.width, h: MOS.cv.height, n: MOS.n, total: MOS.list.length, ramMB: +((MOS.cv.width * MOS.cv.height * 4) / 1048576).toFixed(2), blurRamMB: MOS.blur ? +((MOS.blur.width * MOS.blur.height * 4) / 1048576).toFixed(2) : 0 } : null } }); Object.assign(window.__caddie, { setHole, setGreenView, open3D, preload: PRE, tiles: TILES, G, bagFrom, openOnboard, resetView, G, lieSlope, greenFeatures, expCost, sampleCost, esFair, esGreen, gfText, airFrac, autoCond, condNow, rain48, airNow, rollFor, setSteep: v => { STEEP = !!v; compute(); update(); }, dispersion, steepInfo, ownership, onOwnFairway, otherHolePen, neighbours, teeExport, treeCheck, trajectory, windNow, isAdmin, applyAllTees, dispLen });
boot().catch(e => { document.body.insertAdjacentHTML('afterbegin', '<pre style="color:#f88;padding:12px">Load error: ' + e.message + '</pre>'); console.error(e); });
