'use strict';
/* Maungakiekie Caddie. Static PWA, no backend.
   Map data © OpenStreetMap contributors, ODbL. Elevation: LINZ CC BY 4.0. Wind: Open-Meteo. */
const YD = 1.09361, MPH = 2.23694, LAT0 = -36.92294, LON0 = 174.72663;
const $ = id => document.getElementById(id);
const LS = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
             set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} } };

/* ---------- defaults / settings ---------- */
// Default bag: [name, typical, min, max] in metres; stored internally in yards.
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
const S = Object.assign({ units: 'm', shape: 'fade', windMode: 'auto', manual: { ms: 3, dir: 225 }, hourIdx: null, autoHole: true, gpsOn: false, hole: 1, learn: false, cond: 'auto', tempMode: 'auto', manualT: 18, mapMode: 'sat' },
  LS.get('settings2', {}));
S.gpsOn = true; // GPS is always on (no toggle)
let bag = LS.get('bag2', null); if (!Array.isArray(bag) || !bag.length) bag = JSON.parse(JSON.stringify(DEFAULT_BAG));
const saveS = () => LS.set('settings2', S), saveBag = () => LS.set('bag2', bag);

const st = { ball: null, cur: null, club: null, target: null, test: false, place: 'ball', zoom: 'hole', gps: null, gpsValid: false, wx: LS.get('wx', null), wxStatus: '', calc: null, bgKey: '', lie: 'fairway', arrows: 0 };
let C = null, DEM = null, HOLES = [], cv, ctx, W = 0, H = 0, DPR = 1, bg = null, view = null;
window.__caddie = { learned, xy2s: (x, y) => xy2s(x, y), S, st, get round() { return R; }, get calc() { return st.calc; }, get bag() { return bag; } };

/* ---------- round / scorecard ---------- */
const newRound = () => ({ id: Date.now(), start: new Date().toISOString(), holes: {} });
let R = LS.get('round2', null); if (!R || !R.holes) R = newRound();
let PAST = LS.get('rounds2', []); if (!Array.isArray(PAST)) PAST = [];
const saveR = () => { LS.set('round2', R); LS.set('rounds2', PAST); };
const EMPTY = { shots: [], pen: 0, act: [], putts: null, strokes: null, done: false };
const hdOf = n => R.holes[n] || EMPTY;
function hdW(n = S.hole) { return R.holes[n] || (R.holes[n] = { shots: [], pen: 0, act: [], putts: null, strokes: null, done: false }); }
const strokesNow = n => { const o = hdOf(n); return o.done ? o.strokes : o.shots.length + o.pen; };
function summ(from = 1, to = 18) { let sc = 0, par = 0, putts = 0, thru = 0, ptot = 0;
  for (const h of HOLES) { if (h.ref < from || h.ref > to) continue; ptot += h.par; const o = R.holes[h.ref]; if (o && o.done) { sc += o.strokes; par += h.par; putts += o.putts || 0; thru++; } }
  return { sc, par, putts, thru, d: sc - par, ptot }; }
const relStr = d => d === 0 ? 'E' : (d > 0 ? '+' : '−') + Math.abs(d);
function lieOf(n) { const o = hdOf(n), h = HOLES[n - 1]; if (o.shots.length) { const l = o.shots[o.shots.length - 1]; return { x: l.tx, y: l.ty, src: 'mark' }; } return { x: h.tee[0], y: h.tee[1], src: 'tee' }; }
let toastT = null;
function toast(t) { const e = $('toast'); e.textContent = t; e.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { e.hidden = true; }, 2200); }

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
  // light 3x3 smoothing for gradient (hillshade) only
  const sm = new Float32Array(n), gx = new Float32Array(n), gy = new Float32Array(n);
  for (let j = 0; j < m.ny; j++) for (let i = 0; i < m.nx; i++) { let s = 0, c = 0; for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) { const ii = i + di, jj = j + dj;
    if (ii >= 0 && jj >= 0 && ii < m.nx && jj < m.ny) { s += z[jj * m.nx + ii]; c++; } } sm[j * m.nx + i] = s / c; }
  for (let j = 1; j < m.ny - 1; j++) for (let i = 1; i < m.nx - 1; i++) { const k = j * m.nx + i; gx[k] = (sm[k + 1] - sm[k - 1]) / (2 * m.cs); gy[k] = (sm[k + m.nx] - sm[k - m.nx]) / (2 * m.cs); }
  return Object.assign({}, m, { z, gx, gy }); }

/* ---------- course ---------- */
function prepCourse(c) {
  const F = c.features; for (const k in F) F[k] = F[k].map(p => ({ rings: p, dens: densify(p[0], 3) }));
  HOLES = c.holes.map(h => { const line = h.line, cum = [0]; for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + hyp(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
    const gr = F.green[h.green].rings, gc = centroid(gr[0]), tee = line[0], ang = Math.atan2(gc[0] - tee[0], gc[1] - tee[1]);
    const o = Object.assign({}, h, { line, cum, len: cum[cum.length - 1], gr, gc, tee, ang, ca: Math.cos(ang), sa: Math.sin(ang) });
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
const WX_URL = 'https://api.open-meteo.com/v1/forecast?latitude=' + LAT0 + '&longitude=' + LON0 +
  '&current=wind_speed_10m,wind_direction_10m,wind_gusts_10m,temperature_2m,relative_humidity_2m,surface_pressure,precipitation' +
  '&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m,temperature_2m,relative_humidity_2m,surface_pressure,precipitation&wind_speed_unit=ms&past_days=2&forecast_days=2&timezone=Pacific%2FAuckland';
async function fetchWind() {
  try { st.wxStatus = 'Updating…'; const r = await fetch(WX_URL, { cache: 'no-store' }); if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json(); if (!j.current || !j.hourly || !j.hourly.precipitation) throw new Error('bad payload');
    st.wx = { t: Date.now(), current: j.current, hourly: j.hourly }; LS.set('wx', st.wx); st.wxStatus = 'live'; }
  catch (e) { st.wxStatus = st.wx ? 'offline (cached)' : 'offline (no data)'; }
  renderWind(); renderCond(); update(); }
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
const CONDS = ['wet', 'normal', 'firm'], cap = w => w[0].toUpperCase() + w.slice(1);
// distance fraction: warmer/thinner air = ball flies further (plays shorter). ~0.18 %/°C vs 20 °C; ~0.05 %/hPa vs 1013 hPa
function airFrac(a) { return -0.0018 * (a.c - 20) + (a.p ? 0.00053 * (a.p - 1013.25) : 0); }
const rollFor = (carryM, cond) => cond === 'firm' ? (carryM >= 190 ? 15 : carryM >= 140 ? 8 : 3) : cond === 'wet' ? (carryM >= 190 ? -6 : carryM >= 140 ? -3 : -1) : 0;
function windNow() { // -> {ms, from, src, gust}
  if (S.windMode === 'manual') return { ms: S.manual.ms, from: S.manual.dir, src: 'manual' };
  const w = st.wx; if (!w) return { ms: 0, from: 0, src: 'none' };
  if (S.hourIdx != null && w.hourly && w.hourly.time[S.hourIdx] != null) { const k = S.hourIdx; return { ms: w.hourly.wind_speed_10m[k], from: w.hourly.wind_direction_10m[k], gust: w.hourly.wind_gusts_10m[k], src: 'hour ' + w.hourly.time[k].slice(11, 16) }; }
  return { ms: w.current.wind_speed_10m, from: w.current.wind_direction_10m, gust: w.current.wind_gusts_10m, src: st.wxStatus === 'live' ? 'live' : 'cached ' + Math.round((Date.now() - w.t) / 60000) + ' min old' };
}

/* ---------- physics ---------- */
/* learned club distances: average measured distance of GOOD shots only (bad/mishit shots excluded); needs >= 3 good shots */
const MIN_LEARN = 3;
function learned() { const A = {}; allShots([R].concat(PAST)).forEach(s => { if (!s.club || s.club === '?') return; const a = A[s.club] || (A[s.club] = { good: [], bad: 0 }); if (s.bad) a.bad++; else a.good.push(s.m); });
  for (const k in A) { const g = A[k].good; A[k].avg = g.length ? g.reduce((x, y) => x + y, 0) / g.length : null; } return A; }
function bagClubs() { const L = S.learn ? learned() : {};
  return bag.filter(c => c.on && c.c > 0).map(c => { const l = L[c.n]; return l && l.good.length >= MIN_LEARN ? Object.assign({}, c, { c: l.avg * YD, learned: true }) : c; }).sort((a, b) => a.c - b.c); }
function pinPoints(h, B) { // green edges along ball -> green centre line (only used to frame the 'Shot' zoom); target is always the green centre
  const gc = h.gc, dx = gc[0] - B[0], dy = gc[1] - B[1], L = hyp(dx, dy) || 1, d = [dx / L, dy / L], ring = h.gr[0], ts = [];
  for (let i = 0; i < ring.length - 1; i++) { const t = segInter(B, d, ring[i], ring[i + 1]); if (t != null) ts.push(t); }
  ts.sort((a, b) => a - b); let tf = L - 12, tb = L + 12; if (ts.length >= 2) { tf = ts[0]; tb = ts[ts.length - 1]; }
  const P = t => [B[0] + d[0] * t, B[1] + d[1] * t];
  return { front: P(tf), mid: gc, back: P(tb) };
}
function hazPenalty(h, x, y, r) { // dispersion circle penalty at landing point
  let p = 0; const probes = [[0, 0]]; for (let k = 0; k < 8; k++) probes.push([Math.cos(k * Math.PI / 4) * r, Math.sin(k * Math.PI / 4) * r]);
  for (const z of h.haz) { for (const [a, b] of probes) if (inPoly(x + a, y + b, z.f.rings)) p += (a === 0 && b === 0 ? 4 : 1) * (z.kind === 'water' ? 50 : 7); }
  return p; }
function onFairway(h, x, y) { for (const i of h.n_fairway) if (inPoly(x, y, C.features.fairway[i].rings)) return true; return inPoly(x, y, h.gr); }

function pr0(h, B) { let m = 1e9; for (const p of h.gr[0]) m = Math.min(m, hyp(p[0] - B[0], p[1] - B[1])); return inPoly(B[0], B[1], h.gr) ? 0 : m; }
/* ---------- green slope from lidar ---------- */
function greenSlope(h) { const ring = h.gr[0]; let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; for (const p of ring) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
  const pts = []; for (let x = x0; x <= x1; x += 1.5) for (let y = y0; y <= y1; y += 1.5) if (inPoly(x, y, h.gr)) pts.push([x, y, getZ(x, y)]);
  if (pts.length < 6) return null; const n = pts.length; let mx = 0, my = 0, mz = 0; for (const p of pts) { mx += p[0]; my += p[1]; mz += p[2]; } mx /= n; my /= n; mz /= n;
  let sxx = 0, sxy = 0, syy = 0, sxz = 0, syz = 0; for (const p of pts) { const a = p[0] - mx, b = p[1] - my, c = p[2] - mz; sxx += a * a; sxy += a * b; syy += b * b; sxz += a * c; syz += b * c; }
  const det = sxx * syy - sxy * sxy; if (Math.abs(det) < 1e-6) return null; const gx = (sxz * syy - syz * sxy) / det, gy = (syz * sxx - sxz * sxy) / det, g = hyp(gx, gy);
  return { gx, gy, pct: g * 100, fall: g > 1e-6 ? [-gx / g, -gy / g] : [0, 1], c: [mx, my], n }; }
function greenTip(h, d) { const g = h.slope; if (!g) return null; if (g.pct < 0.5) return { text: 'Green is fairly flat (' + g.pct.toFixed(1) + '%) · Best miss: pin high', pct: g.pct, best: 'pin high' };
  // g.fall = unit vector pointing DOWNHILL. d = unit vector player -> green. Best miss = the LOW side of the green (leaves an uphill putt).
  const a = g.fall[0] * d[0] + g.fall[1] * d[1], l = g.fall[0] * d[1] - g.fall[1] * d[0]; // a>0: low side is beyond the green (high at front); l>0: low side is the player's right
  const aw = Math.abs(a), lw = Math.abs(l), dom = aw >= lw ? 'a' : 'l', both = Math.min(aw, lw) / Math.max(aw, lw) > 0.6;
  const name = a > 0 ? 'front-to-back' : 'back-to-front', lname = l > 0 ? 'left-to-right' : 'right-to-left';
  const miss = a > 0 ? 'long' : 'short', lmiss = l > 0 ? 'right' : 'left';
  const slope = both ? name + ' + ' + lname : dom === 'a' ? name : lname, best = both ? miss + '-' + lmiss : dom === 'a' ? miss : lmiss;
  return { text: 'Green ' + slope + ' (' + g.pct.toFixed(1) + '%) · Best miss: ' + best + ' (low side, uphill putt)', pct: g.pct, best, slope, low: g.fall }; }

function compute() {
  const h = curHole(), B = [st.ball.x, st.ball.y], wind = windNow();
  const toVec = (wind.from + 180) * Math.PI / 180, wv = [Math.sin(toVec) * wind.ms, Math.cos(toVec) * wind.ms]; // wind blows toward
  const pp = pinPoints(h, B), pinPt = pp.mid;
  const cond = condNow(), air = airNow(), lie = st.lie || 'fairway', allClubs = bagClubs(), offTee = hdOf(S.hole).shots.length > 0 || lie !== 'fairway', clubs = offTee ? allClubs.filter(c => c.n !== 'Driver') : allClubs, maxC = clubs.length ? clubs[clubs.length - 1].c : 0, zB = getZ(B[0], B[1]);
  const pr = project(h.line, h.cum, B[0], B[1]), remRoute = h.len - pr.s + pr.d * 0.5, direct = hyp(pinPt[0] - B[0], pinPt[1] - B[1]);
  const shapeK = S.shape === 'draw' ? -0.04 : S.shape === 'fade' ? 0.04 : 0;
  const driftOf = (d, Dm) => { // lateral drift (m, +right) for aim direction d over distance Dm
    const r = [d[1], -d[0]], lat = (wv[0] * r[0] + wv[1] * r[1]) * MPH; return lat * (Dm * YD) * 0.006 / YD + shapeK * Dm; };
  let mode, L, notes = [];
  if (st.target) { mode = 'target'; L = [st.target.x, st.target.y]; }
  else if (direct * YD <= maxC * 1.02 && direct <= remRoute * 1.08 + 5) { mode = 'approach'; L = pinPt; }
  else { mode = 'tee';
    let D = maxC / YD; const remYd = remRoute * YD; if (remYd - maxC < 60 && remYd > 120) D = Math.min(D, Math.max(60, remYd - 100) / YD - rollFor(D, cond));
    D = Math.min(D, remRoute);
    const base = atS(h.line, h.cum, pr.s + D), baseB = Math.atan2(base[0] - B[0], base[1] - B[1]); let best = null;
    for (let a = -22; a <= 22; a += 2) { const th = baseB + a * Math.PI / 180, x = B[0] + Math.sin(th) * D, y = B[1] + Math.cos(th) * D, q = project(h.line, h.cum, x, y, pr.s, pr.s + D * 1.25);
      const sc = q.s - q.d * 0.6 - hazPenalty(h, x, y, 0.07 * D + 2) + (onFairway(h, x, y) ? 15 : 0) - Math.abs(a) * 0.05;
      const rl = rollFor(D, cond), sc2 = rl > 0 ? sc - hazPenalty(h, x + Math.sin(th) * rl, y + Math.cos(th) * rl, 3) * 0.7 : sc; // keep firm rollout out of hazards
      if (!best || sc2 > best.sc) best = { sc: sc2, x, y }; }
    L = [best.x, best.y]; }
  // aim point compensating crosswind + shot shape
  let dist = hyp(L[0] - B[0], L[1] - B[1]) || 1, d = [(L[0] - B[0]) / dist, (L[1] - B[1]) / dist];
  if (mode === 'approach') { // bias landing spot away from greenside hazards if the pin is tucked
    const r = 0.06 * dist + 2; let best = { sc: -hyp(0, 0) - hazPenalty(h, L[0], L[1], r) + (inPoly(L[0], L[1], h.gr) ? 0 : -8), x: L[0], y: L[1] };
    const win = cond === 'wet' ? 6 : 12; // wet: ball stops, aim closer to the pin
    for (let a = -win; a <= win; a += 2) for (let b = -win; b <= win; b += 2) { const x = pinPt[0] + a, y = pinPt[1] + b; if (!inPoly(x, y, h.gr)) continue;
      const sc = -hyp(a, b) * 1.2 - hazPenalty(h, x, y, r) * 1.0; if (sc > best.sc) best = { sc, x, y }; }
    if (hyp(best.x - pinPt[0], best.y - pinPt[1]) > 0.5) notes.push('Aim shifted away from greenside hazard');
    L = [best.x, best.y];
    if (cond === 'firm') { const k = 4, dd0 = hyp(L[0] - B[0], L[1] - B[1]) || 1, bd = [(B[0] - L[0]) / dd0, (B[1] - L[1]) / dd0], Ls = [L[0] + bd[0] * k, L[1] + bd[1] * k]; if (inPoly(Ls[0], Ls[1], h.gr)) { L = Ls; notes.push('Firm: land ' + fmt(dU(k)) + ' ' + dUnit() + ' short, releases to pin'); } }
    else if (cond === 'wet') notes.push('Wet: carry to the flag, little release');
    dist = hyp(L[0] - B[0], L[1] - B[1]) || 1; d = [(L[0] - B[0]) / dist, (L[1] - B[1]) / dist]; }
  const drift = driftOf(d, dist), rv = [d[1], -d[0]], A = [L[0] - rv[0] * drift, L[1] - rv[1] * drift];
  const bear = bearing(B, L);
  const head = -(wv[0] * d[0] + wv[1] * d[1]) * MPH, cross = (wv[0] * rv[0] + wv[1] * rv[1]) * MPH; // mph; head>0 = into wind; cross>0 = blowing to the right
  const distYd = dist * YD, dz = getZ(L[0], L[1]) - zB, slopeAdj = dz, windAdj = distYd * (head >= 0 ? 0.01 : 0.005) * head;
  const greenside = pr0(h, B) < 45;
  const lieF = lie === 'rough' ? (cond === 'wet' ? 0.10 : 0.07) : lie === 'bunker' && !greenside ? 0.10 : 0, wetF = cond === 'wet' && mode !== 'tee' ? 0.02 : 0, airF = airFrac(air);
  const tempAdj = distYd * airF, lieAdj = distYd * lieF, condAdj = distYd * wetF;
  if (lie === 'rough') notes.push('Rough: ~1 club extra / watch flyer'); else if (lie === 'bunker') notes.push(greenside ? 'Greenside bunker: splash, commit through the sand' : 'Fairway bunker: +10%, clean strike, extra club');
  const plays = distYd + slopeAdj + windAdj + tempAdj + lieAdj + condAdj;
  let roll = 0, rollWarn = ''; if (mode === 'tee') { roll = rollFor(dist, cond); if (roll > 0) { const e = [L[0] + d[0] * roll, L[1] + d[1] * roll], q = project(h.line, h.cum, e[0], e[1]);
    if (hazPenalty(h, e[0], e[1], 3) > 0) rollWarn = 'Firm: rollout (+' + fmt(dU(roll)) + ' ' + dUnit() + ') reaches a hazard'; else if (q.d > 32) rollWarn = 'Firm: rollout may run through the dogleg corner'; }
    notes.push(roll ? (roll > 0 ? 'Firm: +' : 'Wet: −') + fmt(Math.abs(dU(roll))) + ' ' + dUnit() + ' rollout' : ''); if (rollWarn) notes.push(rollWarn); }
  let rec = clubs.find(c => c.c >= plays - 2); let short = false; if (!rec && clubs.length) { rec = clubs[clubs.length - 1]; short = true; }
  // v4c: never call a club whose minimum is above the shot (e.g. 52° min 95 m for a 69 m shot). Drop to the next shorter club if the shot is inside its range, or nearer its max than this club's min (gap between ranges)
  if (rec && !short) { const i = clubs.indexOf(rec), sh = i > 0 ? clubs[i - 1] : null; if (sh && plays < rec.mn && plays <= sh.mx + (rec.mn - sh.mx) / 2) rec = sh; }
  // hazards near the shot line (carry / clear measured from ball)
  const hz = [], tgtEnd = [L[0] + d[0] * 20, L[1] + d[1] * 20];
  for (const z of h.haz) { const pts = z.f.dens; let near = 1e9, far = 0, lat = 1e9;
    for (const p of pts) { const dd = hyp(p[0] - B[0], p[1] - B[1]); near = Math.min(near, dd); far = Math.max(far, dd); lat = Math.min(lat, segDist(p[0], p[1], B, tgtEnd)[0]); }
    if (lat > 28 || far < 4) continue; const c = centroid(z.f.rings[0]); const side = ((c[0] - B[0]) * d[1] - (c[1] - B[1]) * d[0]) > 0 ? 'R' : 'L';
    hz.push({ kind: z.kind, near, far, lat, side, inline: lat < 3 }); }
  hz.sort((a, b) => a.near - b.near);
  const tip = mode === 'approach' ? greenTip(h, d) : null;
  st.calc = { mode, B, L, A, d, dist, distYd, dz, head, cross, windAdj, slopeAdj, tempAdj, lieAdj, condAdj, cond, lie, air, roll, rollWarn, greenside, tip, plays, rec, short, bear, drift, driftYd: drift * YD, pp, pinPt, hz, wind, notes: notes.filter(Boolean), zB, remRoute, clubs: allClubs };
}

/* ---------- map rendering ---------- */
function fitCanvas() { const r = $('mapwrap').getBoundingClientRect(); DPR = Math.min(window.devicePixelRatio || 1, 2); W = Math.round(r.width); H = Math.round(r.height);
  cv.width = W * DPR; cv.height = H * DPR; ctx.setTransform(DPR, 0, 0, DPR, 0, 0); st.bgKey = ''; }
function computeView() {
  const h = curHole(), f = frame(h); let pts = [];
  if (S.zoom === 'shot' && st.calc) { const c = st.calc; pts = [c.B, c.L, c.A, c.pp.front, c.pp.back].map(p => f.toUV(p[0], p[1])); }
  else { for (const p of h.line) pts.push(f.toUV(p[0], p[1])); for (const p of h.gr[0]) pts.push(f.toUV(p[0], p[1]));
    for (const z of h.haz) { if (z.weak) continue; for (const p of z.f.rings[0]) if (project(h.line, h.cum, p[0], p[1]).d < 55) pts.push(f.toUV(p[0], p[1])); } }
  let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9; for (const [u, v] of pts) { u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
  const pad = S.zoom === 'shot' ? 22 : 24; u0 -= pad; u1 += pad; v0 -= pad; v1 += pad + 6;
  const minSpan = S.zoom === 'shot' ? 90 : 150; if (v1 - v0 < minSpan) { const m = (v0 + v1) / 2; v0 = m - minSpan / 2; v1 = m + minSpan / 2; }
  const w = u1 - u0, hh = v1 - v0, sc = Math.min(W / w, (H - TOPPAD - BOTPAD) / hh);
  view = { sc, cu: (u0 + u1) / 2, cv: (v0 + v1) / 2, f }; }
const TOPPAD = 128; let BOTPAD = 26, NB = 0; const YC = () => TOPPAD + (H - TOPPAD - BOTPAD) / 2;
const uv2s = (u, v) => [W / 2 + (u - view.cu) * view.sc, YC() - (v - view.cv) * view.sc];
const xy2s = (x, y) => { const [u, v] = view.f.toUV(x, y); return uv2s(u, v); };
function s2xy(px, py) { return view.f.toXY(view.cu + (px - W / 2) / view.sc, view.cv - (py - YC()) / view.sc); }

/* ---- aerial imagery (Esri World Imagery, no key) with terrain fallback ---- */
const TILE_URL = (z, x, y) => 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/' + z + '/' + y + '/' + x;
const tiles = new Map(); let tileRaf = 0, tileCache = null;
const tileOK = () => S.mapMode !== 'terrain';
const xy2ll = (x, y) => [LAT0 + y / 110574, LON0 + x / (111320 * Math.cos(LAT0 * Math.PI / 180))];
const ll2tile = (lat, lon, z) => { const n = 2 ** z, r = lat * Math.PI / 180; return [(lon + 180) / 360 * n, (1 - Math.asinh(Math.tan(r)) / Math.PI) / 2 * n]; };
const tile2ll = (tx, ty, z) => { const n = 2 ** z; return [Math.atan(Math.sinh(Math.PI * (1 - 2 * ty / n))) * 180 / Math.PI, tx / n * 360 - 180]; };
function tileKick() { if (tileRaf) return; tileRaf = requestAnimationFrame(() => { tileRaf = 0; if (st.calc) draw(); }); }
async function loadTile(k, z, x, y) { const url = TILE_URL(z, x, y), t = { img: null, err: false }; tiles.set(k, t);
  try { if (tileCache === null) tileCache = ('caches' in window) ? await caches.open('caddie-tiles') : false;
    let res = tileCache ? await tileCache.match(url) : null;
    if (!res) { res = await fetch(url, { mode: 'cors' }); if (!res.ok) throw new Error('tile'); if (tileCache) tileCache.put(url, res.clone()).catch(() => {}); }
    t.img = await createImageBitmap(await res.blob()); } catch (e) { t.err = true; setTimeout(() => { if (t.err) tiles.delete(k); }, 15000); }
  tileKick(); }
function drawTiles() {
  const cs = [[0, 0], [W, 0], [0, H], [W, H]].map(([px, py]) => { const [x, y] = s2xy(px, py); return xy2ll(x, y); });
  const z = Math.max(16, Math.min(19, Math.ceil(Math.log2(156543.03 * Math.cos(LAT0 * Math.PI / 180) * view.sc * DPR / 1.15))));
  const tc = cs.map(([a, o]) => ll2tile(a, o, z)), x0 = Math.floor(Math.min(...tc.map(p => p[0]))), x1 = Math.floor(Math.max(...tc.map(p => p[0])));
  const y0 = Math.floor(Math.min(...tc.map(p => p[1]))), y1 = Math.floor(Math.max(...tc.map(p => p[1])));
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > 100) return false; let all = true;
  for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) { const k = z + '/' + tx + '/' + ty; let t = tiles.get(k);
    const P = (a, b) => { const [la, lo] = tile2ll(a, b, z), [x, y] = ll2xy(la, lo); return xy2s(x, y); };
    const A = P(tx, ty), B = P(tx + 1, ty), D = P(tx, ty + 1), E = P(tx + 1, ty + 1), xs = [A[0], B[0], D[0], E[0]], ys = [A[1], B[1], D[1], E[1]];
    if (Math.max(...xs) < 0 || Math.min(...xs) > W || Math.max(...ys) < 0 || Math.min(...ys) > H) continue;
    if (!t) { loadTile(k, z, tx, ty); all = false; continue; } if (!t.img) { all = false; continue; } const s = t.img.width;
    ctx.save(); ctx.setTransform(DPR * (B[0] - A[0]) / s, DPR * (B[1] - A[1]) / s, DPR * (D[0] - A[0]) / s, DPR * (D[1] - A[1]) / s, DPR * A[0], DPR * A[1]);
    ctx.drawImage(t.img, 0, 0, s + .7, s + .7); ctx.restore(); }
  return all; }

/* ---- smoothed hillshade (terrain mode / offline fallback) ---- */
function renderBg() {
  const key = [S.hole, W, H, view.sc.toFixed(2), view.cu.toFixed(0), view.cv.toFixed(0)].join('|'); if (key === st.bgKey && bg) return; st.bgKey = key;
  const RS = .5, bw = Math.max(8, Math.round(W * RS)), bh = Math.max(8, Math.round(H * RS)); if (!bg) bg = document.createElement('canvas'); bg.width = bw; bg.height = bh;
  const g = bg.getContext('2d'), img = g.createImageData(bw, bh), px = img.data, zb = new Float32Array(bw * bh), hsb = new Float32Array(bw * bh), f = view.f, h = curHole();
  const al = h.ang - Math.PI / 4, alt = 45 * Math.PI / 180, L = [Math.sin(al) * Math.cos(alt), Math.cos(al) * Math.cos(alt), Math.sin(alt)], EX = 2;
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) { const u = view.cu + ((i + .5) / RS - W / 2) / view.sc, v = view.cv - ((j + .5) / RS - YC()) / view.sc, [x, y] = f.toXY(u, v), k = j * bw + i;
    zb[k] = getZ(x, y); const gx = sampleG(DEM.gx, x, y) * EX, gy = sampleG(DEM.gy, x, y) * EX, n = 1 / Math.sqrt(gx * gx + gy * gy + 1); hsb[k] = Math.max(0, (-gx * L[0] - gy * L[1] + L[2]) * n); }
  // blur the shading so lidar roofs/roads/stripes read as soft terrain, not pixel blocks
  const bl = new Float32Array(bw * bh); for (let pass = 0; pass < 2; pass++) { for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) { let s = 0, c = 0;
    for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++) { const ii = i + di, jj = j + dj; if (ii >= 0 && jj >= 0 && ii < bw && jj < bh) { s += hsb[jj * bw + ii]; c++; } } bl[j * bw + i] = s / c; } hsb.set(bl); }
  const samp = []; for (let k = 0; k < zb.length; k += 5) samp.push(zb[k]); samp.sort((a, b) => a - b);
  const zlo = samp[Math.floor(samp.length * .05)], zhi = Math.max(samp[Math.floor(samp.length * .95)], zlo + 4), lo = [40, 104, 58], hi = [122, 150, 78];
  for (let k = 0; k < zb.length; k++) { const t = Math.max(0, Math.min(1, (zb[k] - zlo) / (zhi - zlo))), sh = .55 + .6 * hsb[k], o = k * 4;
    for (let q = 0; q < 3; q++) px[o + q] = Math.min(255, (lo[q] + (hi[q] - lo[q]) * t) * sh); px[o + 3] = 255; }
  g.putImageData(img, 0, 0); }

function polyPath(c, rings) { c.beginPath(); for (const r of rings) { r.forEach((p, i) => { const [x, y] = xy2s(p[0], p[1]); i ? c.lineTo(x, y) : c.moveTo(x, y); }); c.closePath(); } }
function label(c, txt, x, y, o = {}) { c.font = (o.w || '700') + ' ' + (o.sz || 13) + 'px -apple-system,Helvetica,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
  const w = c.measureText(txt).width + 12, hh = o.h || 20; c.fillStyle = o.bg || 'rgba(0,0,0,.72)'; c.beginPath(); c.roundRect ? c.roundRect(x - w / 2, y - hh / 2, w, hh, hh / 2) : c.rect(x - w / 2, y - hh / 2, w, hh); c.fill();
  c.strokeStyle = 'rgba(255,255,255,.18)'; c.lineWidth = 1; c.stroke(); c.fillStyle = o.fg || '#fff'; c.fillText(txt, x, y + 1); }
function draw() {
  if (!C || !DEM || !st.ball || !st.calc || !W) return; const nt = $('notes'); NB = nt && nt.offsetParent ? nt.offsetHeight : 0; BOTPAD = 26 + NB; $('badge').style.bottom = (NB + 10) + 'px'; computeView(); renderBg();
  const h = curHole(), c = st.calc, F = C.features, sat = tileOK(); ctx.setTransform(DPR, 0, 0, DPR, 0, 0); ctx.clearRect(0, 0, W, H);
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.drawImage(bg, 0, 0, W, H);
  let aerial = false; if (sat) { try { drawTiles(); aerial = tiles.size > 0 && [...tiles.values()].some(t => t.img); } catch (e) { aerial = false; } }
  if (aerial) { ctx.fillStyle = 'rgba(0,0,0,.10)'; ctx.fillRect(0, 0, W, H); }
  const tg = ctx.createLinearGradient(0, 0, 0, 120); tg.addColorStop(0, 'rgba(0,0,0,.45)'); tg.addColorStop(1, 'rgba(0,0,0,0)'); ctx.fillStyle = tg; ctx.fillRect(0, 0, W, 120);
  const fill = (rings, col, stroke, lw) => { polyPath(ctx, rings); if (col) { ctx.fillStyle = col; ctx.fill('evenodd'); } if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 1; ctx.lineJoin = 'round'; ctx.stroke(); } };
  if (aerial) { // clean accents: outlines only so the real grass stays visible
    for (const i of h.n_fairway) fill(F.fairway[i].rings, 'rgba(255,255,255,.03)', 'rgba(255,255,255,.32)', 1);
    for (const i of h.n_tee) fill(F.tee[i].rings, null, 'rgba(255,255,255,.45)', 1);
    for (const i of h.n_water) fill(F.water[i].rings, 'rgba(70,150,240,.22)', 'rgba(170,215,255,.95)', 1.5);
    for (const i of h.n_bunker) fill(F.bunker[i].rings, 'rgba(255,240,190,.10)', 'rgba(255,236,170,.95)', 1.5);
    for (const i of h.n_green) { const m = i === h.green; fill(F.green[i].rings, m ? 'rgba(120,255,140,.10)' : null, null); polyPath(ctx, F.green[i].rings); ctx.strokeStyle = 'rgba(0,0,0,.35)'; ctx.lineWidth = m ? 4 : 3; ctx.stroke(); ctx.strokeStyle = m ? '#fff' : 'rgba(255,255,255,.7)'; ctx.lineWidth = m ? 2 : 1.5; ctx.stroke(); }
  } else {
    for (const i of h.n_fairway) fill(F.fairway[i].rings, 'rgba(140,235,120,.22)');
    for (const i of h.n_tee) fill(F.tee[i].rings, 'rgba(40,160,70,.7)', '#0c4a1b', 1);
    for (const i of h.n_water) fill(F.water[i].rings, 'rgba(60,140,235,.82)', '#bfe0ff', 1.5);
    for (const i of h.n_green) fill(F.green[i].rings, i === h.green ? 'rgba(90,235,110,.85)' : 'rgba(90,235,110,.45)', '#0d6a22', 1.5);
    for (const i of h.n_bunker) fill(F.bunker[i].rings, 'rgba(245,226,150,.95)', '#9b8532', 1);
  }
  // lidar green slope arrows (point downhill / fall line)
  st.arrows = 0; const gs = h.slope; if (gs && gs.pct >= 0.3) { const ring = h.gr[0]; let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; for (const p of ring) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
    const step = Math.max(5, 17 / view.sc), len = Math.max(7, Math.min(16, step * view.sc * 0.62)), [fx, fy] = (() => { const a = xy2s(0, 0), b = xy2s(gs.fall[0], gs.fall[1]); const l = hyp(b[0] - a[0], b[1] - a[1]) || 1; return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; })();
    const pts = []; for (let x = x0 + step / 2; x < x1; x += step) for (let y = y0 + step / 2; y < y1; y += step) if (inPoly(x, y, h.gr) && inPoly(x + gs.fall[0] * step * .3, y + gs.fall[1] * step * .3, h.gr)) pts.push([x, y]);
    if (!pts.length) pts.push(gs.c);
    const lw = Math.min(2.2, 1 + gs.pct * 0.15), al = Math.min(.95, .6 + gs.pct * .06); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const [x, y] of pts) { const [sx, sy] = xy2s(x, y), x1_ = sx - fx * len / 2, y1_ = sy - fy * len / 2, x2 = sx + fx * len / 2, y2 = sy + fy * len / 2, hx = len * .38, a1 = Math.atan2(fy, fx);
      for (const pass of [0, 1]) { ctx.strokeStyle = pass ? 'rgba(255,255,255,' + al + ')' : 'rgba(6,40,14,.75)'; ctx.lineWidth = pass ? lw : lw + 1.8;
        ctx.beginPath(); ctx.moveTo(x1_, y1_); ctx.lineTo(x2, y2); ctx.moveTo(x2 - hx * Math.cos(a1 - .6), y2 - hx * Math.sin(a1 - .6)); ctx.lineTo(x2, y2); ctx.lineTo(x2 - hx * Math.cos(a1 + .6), y2 - hx * Math.sin(a1 + .6)); ctx.stroke(); }
      st.arrows++; } ctx.lineCap = 'butt'; }
  const [px0, py0] = xy2s(c.pinPt[0], c.pinPt[1]), [bx, by] = xy2s(c.B[0], c.B[1]), [ax, ay] = xy2s(c.A[0], c.A[1]), [lx, ly] = xy2s(c.L[0], c.L[1]), [tx, ty] = xy2s(h.tee[0], h.tee[1]);
  const hr = R.holes[S.hole], shadow = (b = 4) => { ctx.shadowColor = 'rgba(0,0,0,.65)'; ctx.shadowBlur = b; }, noShadow = () => { ctx.shadowBlur = 0; };
  // ---- label placement: nothing may sit on the ball, target, shot lines or another label ----
  const obst = [[bx, by, 20], [lx, ly, 24], [ax, ay, 12], [px0, py0 - 12, 26], [tx, ty, 14]], taken = [], labels = [];
  const seg = (x1, y1, x2, y2, r) => { const n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 10)); for (let i = 0; i <= n; i++) obst.push([x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n, r]); };
  seg(bx, by, ax, ay, 12); seg(ax, ay, lx, ly, 12); if (st.cur && hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y) > 3) { const [cx, cy] = xy2s(st.cur.x, st.cur.y); seg(bx, by, cx, cy, 12); obst.push([cx, cy, 20]); }
  if (hr) hr.shots.forEach(sh => { const [x1, y1] = xy2s(sh.fx, sh.fy), [x2, y2] = xy2s(sh.tx, sh.ty); seg(x1, y1, x2, y2, 12); obst.push([x2, y2, 16]); });
  const fits = (x, y, w) => { const hw = w / 2 + 3, hh = 12; if (x - hw < 8 || x + hw > W - 8 || y - hh < 100 || y + hh > H - NB - 8) return false; if (y + hh > H - NB - 8) return false; if (x + hw > W - 64 && y > H - NB - 112) return false;
    for (const [ox, oy, r] of obst) if (ox > x - hw - r && ox < x + hw + r && oy > y - hh - r && oy < y + hh + r) return false;
    for (const t of taken) if (Math.abs(t[0] - x) < hw + t[2] && Math.abs(t[1] - y) < hh + 14) return false; return true; };
  const place = (txt, cands, o = {}) => { ctx.font = '700 ' + (o.sz || 12) + 'px -apple-system,Helvetica,sans-serif'; const w = ctx.measureText(txt).width + 12;
    for (const [x, y] of cands) if (fits(x, y, w)) { taken.push([x, y, w / 2 + 3]); labels.push([txt, x, y, o]); return true; } return false; };
  // ---- distance arcs: short subtle arcs at key distances from the pin, labelled at the side ----
  const keyD = isYd() ? [100, 150, 200] : [100, 150, 200], cl = hyp(...[c.B[0] - c.pinPt[0], c.B[1] - c.pinPt[1]]);
  for (const d of keyD) { const rm = isYd() ? d / YD : d, rs = rm * view.sc; if (rm > cl - 18 || rm < 35) continue;
    let lp = null; for (let i = 0; i < h.line.length - 1 && !lp; i++) { const a = h.line[i], b = h.line[i + 1], da = hyp(a[0] - c.pinPt[0], a[1] - c.pinPt[1]) - rm, db = hyp(b[0] - c.pinPt[0], b[1] - c.pinPt[1]) - rm;
      if (da * db <= 0 && da !== db) { const t = da / (da - db); lp = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; } } if (!lp) continue;
    const [qx, qy] = xy2s(lp[0], lp[1]), th = Math.atan2(qy - py0, qx - px0), span = Math.min(.9, 46 / rm), gap = Math.min(.25, 9 / rm);
    ctx.lineCap = 'round'; ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.lineWidth = 1.8; ctx.setLineDash([1, 5]); shadow(2);
    for (const sgn of [-1, 1]) { ctx.beginPath(); ctx.arc(px0, py0, rs, th + sgn * gap, th + sgn * span, sgn < 0); ctx.stroke(); }
    ctx.setLineDash([]); noShadow(); ctx.lineCap = 'butt';
    const ends = [-1, 1].map(sgn => [px0 + Math.cos(th + sgn * span) * rs, py0 + Math.sin(th + sgn * span) * rs, Math.cos(th + sgn * span), Math.sin(th + sgn * span)]);
    place(String(d), ends.flatMap(([ex, ey, nx, ny]) => [[ex + nx * 14, ey + ny * 14], [ex, ey], [ex - nx * 14, ey - ny * 14]]), { sz: 11, bg: 'rgba(0,0,0,.5)', fg: 'rgba(255,255,255,.95)', h: 18 }); }
  // ---- flag + tee ----
  ctx.beginPath(); ctx.arc(tx, ty, 5, 0, 7); ctx.fillStyle = '#fff'; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.stroke();
  ctx.beginPath(); ctx.arc(px0, py0, 5, 0, 7); ctx.fillStyle = '#111'; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke(); shadow(3);
  ctx.beginPath(); ctx.moveTo(px0, py0); ctx.lineTo(px0, py0 - 26); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.8; ctx.stroke();
  ctx.beginPath(); ctx.moveTo(px0, py0 - 26); ctx.lineTo(px0 + 15, py0 - 21); ctx.lineTo(px0, py0 - 16); ctx.closePath(); ctx.fillStyle = '#ff3b30'; ctx.fill(); noShadow();
  // ---- aim line: ball -> aim (solid), aim -> landing (dotted); sleek reticle at the landing target ----
  shadow(4); ctx.lineCap = 'round'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2.6; ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(ax, ay); ctx.stroke();
  if (Math.hypot(ax - lx, ay - ly) > 5) { ctx.setLineDash([1, 6]); ctx.strokeStyle = '#ffd400'; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(lx, ly); ctx.stroke(); ctx.setLineDash([]); }
  ctx.beginPath(); ctx.arc(ax, ay, 3.2, 0, 7); ctx.fillStyle = '#fff'; ctx.fill(); noShadow();
  shadow(3); ctx.strokeStyle = '#ffd400'; ctx.lineWidth = 2.4; ctx.beginPath(); ctx.arc(lx, ly, 11, 0, 7); ctx.stroke();
  [[-18, 0, -14, 0], [14, 0, 18, 0], [0, -18, 0, -14], [0, 14, 0, 18]].forEach(([a, b, cc, d]) => { ctx.beginPath(); ctx.moveTo(lx + a, ly + b); ctx.lineTo(lx + cc, ly + d); ctx.stroke(); });
  ctx.beginPath(); ctx.arc(lx, ly, 2.6, 0, 7); ctx.fillStyle = '#ffd400'; ctx.fill(); noShadow(); ctx.lineCap = 'butt';
  // ---- logged shot trail ----
  if (hr) hr.shots.forEach((sh, i) => { const [x1, y1] = xy2s(sh.fx, sh.fy), [x2, y2] = xy2s(sh.tx, sh.ty), last = i === hr.shots.length - 1;
    ctx.lineWidth = 2.6; ctx.strokeStyle = '#fff'; ctx.lineCap = 'round'; ctx.setLineDash(last ? [] : [1, 6]); shadow(3); ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); ctx.setLineDash([]); noShadow(); ctx.lineCap = 'butt'; });
  if (hr) hr.shots.forEach((sh, i) => { const [x2, y2] = xy2s(sh.tx, sh.ty); ctx.beginPath(); ctx.arc(x2, y2, 9, 0, 7); ctx.fillStyle = '#e8412f'; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.font = '800 11px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(i + 1), x2, y2 + 1); });
  // pending ball position (GPS / tapped) before it is marked
  let curLbl = null;
  if (st.cur && hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y) > 3) { const [cx, cy] = xy2s(st.cur.x, st.cur.y), gps = st.cur.src === 'gps';
    ctx.setLineDash([1, 6]); ctx.lineCap = 'round'; ctx.lineWidth = 3; ctx.strokeStyle = '#6bd0ff'; shadow(3); ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(cx, cy); ctx.stroke(); ctx.setLineDash([]); ctx.lineCap = 'butt'; noShadow();
    if (st.cur.acc && gps) { ctx.beginPath(); ctx.arc(cx, cy, Math.max(8, st.cur.acc * view.sc), 0, 7); ctx.fillStyle = 'rgba(80,160,255,.22)'; ctx.fill(); }
    ctx.beginPath(); ctx.arc(cx, cy, 8, 0, 7); ctx.fillStyle = gps ? '#2f8cff' : '#fff'; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = gps ? '#fff' : '#2f8cff'; ctx.stroke();
    curLbl = [fmt(dU(hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y))) + dUnit(), (bx + cx) / 2, (by + cy) / 2, '#6bd0ff']; }
  // current lie
  if (hr && hr.shots.length) { ctx.beginPath(); ctx.arc(bx, by, 13, 0, 7); ctx.lineWidth = 3; ctx.strokeStyle = '#ffd400'; shadow(3); ctx.stroke(); noShadow(); } else { ctx.beginPath(); ctx.arc(bx, by, 6.5, 0, 7); ctx.fillStyle = '#fff'; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = '#ffd400'; ctx.stroke(); }
  // ---- floating distance pills, offset to the side of the line midpoint ----
  const side = (x1, y1, x2, y2, t = .5) => { const mx = x1 + (x2 - x1) * t, my = y1 + (y2 - y1) * t, L_ = Math.hypot(x2 - x1, y2 - y1) || 1, nx = -(y2 - y1) / L_, ny = (x2 - x1) / L_, o = [];
    for (const k of [34, 46, 60]) for (const s of [1, -1]) o.push([mx + nx * k * s, my + ny * k * s]); return o; };
  const pill = (txt, cands, fg) => { if (!place(txt, cands, { sz: 14, fg, bg: 'rgba(8,16,10,.78)', h: 22 })) { const [x, y] = cands[0]; labels.push([txt, x, y, { sz: 14, fg, bg: 'rgba(8,16,10,.78)', h: 22 }]); } };
  pill(fmt(dU(c.dist)) + dUnit(), side(bx, by, lx, ly), '#ffd400');
  if (curLbl) pill(curLbl[0], side(bx, by, ...[xy2s(st.cur.x, st.cur.y)].flat()), curLbl[3]);
  if (hr) hr.shots.forEach(sh => { const [x1, y1] = xy2s(sh.fx, sh.fy), [x2, y2] = xy2s(sh.tx, sh.ty); pill(fmt(dU(sh.m)) + dUnit(), side(x1, y1, x2, y2), '#fff'); });
  for (const [txt, x, y, o] of labels) label(ctx, txt, x, y, { sz: o.sz, fg: o.fg, bg: o.bg, h: o.h });
  // north arrow (map is rotated)
  const na = -h.ang; ctx.save(); ctx.translate(W - 30, H - NB - 78); ctx.rotate(na); ctx.beginPath(); ctx.moveTo(0, -16); ctx.lineTo(7, 6); ctx.lineTo(0, 1); ctx.lineTo(-7, 6); ctx.closePath(); ctx.fillStyle = '#fff'; ctx.fill(); ctx.restore();
  ctx.fillStyle = '#fff'; ctx.font = '700 11px sans-serif'; ctx.textAlign = 'center'; ctx.fillText('N', W - 30 + Math.sin(na) * 24, H - NB - 78 - Math.cos(na) * 24 + 4);
  // scale bar
  const sbm = view.sc * 50 > 40 ? 50 : 100; ctx.fillStyle = '#fff'; ctx.shadowColor = 'rgba(0,0,0,.7)'; ctx.shadowBlur = 3; ctx.fillRect(W - 10 - sbm * view.sc, H - NB - 12, sbm * view.sc, 3); ctx.font = '700 11px sans-serif'; ctx.textAlign = 'right'; ctx.textBaseline = 'alphabetic'; ctx.fillText(sbm + ' m', W - 10, H - NB - 17); ctx.shadowBlur = 0;
  // wind arrow on map
  const wd = c.wind, toB = (wd.from + 180) % 360, sa = (toB - h.ang * 180 / Math.PI) * Math.PI / 180;
  ctx.save(); ctx.translate(W - 40, 92); ctx.rotate(sa); ctx.strokeStyle = '#6bd0ff'; ctx.fillStyle = '#6bd0ff'; ctx.lineWidth = 4; ctx.beginPath(); ctx.moveTo(0, 18); ctx.lineTo(0, -12); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(0, -22); ctx.lineTo(9, -8); ctx.lineTo(-9, -8); ctx.fill(); ctx.restore(); }

/* ---------- UI render ---------- */
function updateHeader() { const h = curHole(); $('hno').textContent = h.ref; $('hsub').textContent = 'Par ' + h.par + ' · ' + fmt(dU(h.len_m)) + ' ' + dUnit();
  document.querySelectorAll('#holes button').forEach(b => { b.classList.toggle('on', +b.dataset.h === S.hole); b.classList.toggle('done', !!hdOf(+b.dataset.h).done); });
  const m = summ(); $('scorechip').innerHTML = m.thru ? relStr(m.d) + ' thru ' + m.thru : 'Score –'; }
function breakdown(c) { const u = v => sg(dU(v / YD)), parts = [u(c.slopeAdj) + ' slope', u(c.windAdj) + ' wind'], r = v => Math.round(dU(v / YD)) !== 0;
  if (r(c.tempAdj)) parts.push(u(c.tempAdj) + (c.air.c >= 21 ? ' warm' : c.air.c <= 19 ? ' cold' : ' air')); if (r(c.lieAdj)) parts.push(u(c.lieAdj) + ' ' + c.lie); if (r(c.condAdj)) parts.push(u(c.condAdj) + ' ' + c.cond);
  return parts.join(' '); }
function cls(v) { return v > 0.5 ? 'up' : v < -0.5 ? 'down' : ''; }
function detailsHTML() {
  const c = st.calc;
  const aimOff = -(c.drift), aimSide = aimOff >= 0 ? 'right' : 'left';
  let html = '<div class="card" style="margin:0 0 8px"><div class="row"><span>Distance to ' + (c.mode === 'target' ? 'target' : c.mode === 'tee' ? 'landing spot' : 'green centre') + '</span><b>' + fmt(dU(c.dist)) + ' ' + dUnit() + '</b></div>' +
    '<div class="row"><span>Elevation ' + (c.dz >= 0 ? 'rise' : 'drop') + '</span><b class="' + cls(c.dz) + '">' + sg(c.dz, 1) + ' m → ' + sg(dU(c.slopeAdj / YD)) + ' ' + dUnit() + '</b></div>' +
    '<div class="row"><span>Wind · air · course adj.</span><b class="' + cls(c.windAdj + c.tempAdj + c.lieAdj + c.condAdj) + '">' + sg(dU((c.windAdj + c.tempAdj + c.lieAdj + c.condAdj) / YD)) + ' ' + dUnit() + '</b></div>' +
    '<div class="row"><span>Aim ' + (S.shape !== 'straight' ? '(' + S.shape + ') ' : '') + '</span><b>' + (Math.abs(aimOff) < 1 ? 'at target' : fmt(Math.abs(dU(aimOff))) + ' ' + dUnit() + ' ' + aimSide) + '</b></div>' +
    '<div class="row"><span>Bearing</span><b>' + fmt(c.bear) + '°</b></div>' +
    '<div class="row"><span>Ball ' + fmt(c.zB, 1) + ' m → target ' + fmt(c.zB + c.dz, 1) + ' m</span><b class="dim">' + (st.ball.src === 'mark' ? 'last mark' : 'tee') + '</b></div>' +
    (c.notes.length ? '<div class="row"><span class="dim">' + c.notes.join('; ') + '</span></div>' : '') + '</div>';
  html += '<div class="card" style="margin:0"><h3>HAZARDS · carry / clear (' + dUnit() + ' from ball)</h3>';
  html += c.hz.length ? c.hz.map(z => '<div class="haz"><span class="' + (z.kind === 'water' ? 'w' : 'b') + '">' + (z.kind === 'water' ? 'Water' : 'Bunker') + ' ' + (z.inline ? 'on line' : z.side === 'L' ? 'left' : 'right') + '</span><b>' + fmt(dU(z.near)) + ' / ' + fmt(dU(z.far)) + '</b></div>').join('') : '<div class="dim">None mapped near the shot line</div>';
  return html + '</div>'; }
function updatePanel() {
  const c = st.calc, h = curHole(), wd = c.wind, ho = hdOf(S.hole);
  $('hud').innerHTML = '<div class="pl">' + (c.mode === 'tee' ? 'LAYUP / TEE' : c.mode === 'target' ? 'TO TARGET' : 'TO GREEN') + ' · PLAYS LIKE</div><div class="num">' + fmt(dU(c.plays / YD)) + '<small> ' + dUnit() + '</small></div>' +
    '<div class="club">' + (c.rec ? c.rec.n : '–') + (c.short ? ' (max)' : '') + '</div><div class="brk">' + fmt(dU(c.dist)) + ' ' + breakdown(c) + '</div>';
  const cc = $('condchip'); cc.className = 'condchip ' + c.cond; cc.textContent = cap(c.cond);
  document.querySelectorAll('#seg-lie button').forEach(x => x.classList.toggle('on', x.dataset.lie === c.lie));
  const lines = []; if (c.tip) lines.push('<div class="tip">' + c.tip.text + '</div>');
  const ln = c.notes.find(x => /^(Rough|Greenside|Fairway bunker)/.test(x)); if (ln) lines.push('<div class="nt lie">' + ln + '</div>');
  if (c.mode === 'tee') { if (c.roll) lines.push('<div class="' + (c.rollWarn ? 'warn' : 'nt') + '">' + (c.roll > 0 ? 'Firm: +' : 'Wet: −') + fmt(Math.abs(dU(c.roll))) + ' ' + dUnit() + ' rollout' + (c.rollWarn ? ' · ' + c.rollWarn.replace(/^Firm: /, '').replace(/^rollout /, '') : '') + '</div>'); }
  else { const a = c.notes.find(x => /^(Firm: land|Wet:)/.test(x)); if (a) lines.push('<div class="nt">' + a + '</div>'); }
  const nb = $('notes'); nb.innerHTML = lines.slice(0, 2).join(''); nb.style.display = lines.length ? 'block' : 'none';
  const b = $('badge'), cu = st.cur; const msg = st.test ? 'TEST MODE · tap map to move ball' : cu && cu.src === 'gps' ? 'GPS ±' + Math.round(cu.acc || 0) + ' m' : (st.gpsErr ? 'No GPS · tap map to place ball' : st.gps ? 'GPS off course · tap map' : 'Waiting for GPS…');
  b.style.display = msg ? 'block' : 'none'; b.style.bottom = $('notes').style.display === 'none' ? '8px' : '48px'; b.textContent = msg + (st.test && st.gps && st.gpsValid ? ' · tap here for GPS' : '');
  // action bar
  const club = st.club || (c.rec ? c.rec.n : '–'); $('clubname').textContent = club + (!st.club && c.short ? ' (max)' : '');
  const n = ho.shots.length + 1, mv = st.cur ? hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y) : 0;
  $('marktxt').textContent = 'Mark Ball (Shot ' + n + ')'; $('marksub').textContent = ho.done ? 'Hole finished · ' + ho.strokes + ' strokes' : (mv > 3 ? 'ball is ' + fmt(dU(mv)) + ' ' + dUnit() + ' away' : 'Strokes ' + (ho.shots.length + ho.pen) + (ho.pen ? ' (' + ho.pen + ' pen)' : ''));
  $('btn-pen').textContent = '+1 Pen' + (ho.pen ? ' (' + ho.pen + ')' : '');
  $('btn-finish').textContent = ho.done ? 'Edit Score' : 'On Green / Finish';
  renderLast();
  document.querySelectorAll('#seg-place button').forEach(x => x.classList.toggle('on', x.dataset.v === st.place)); }
const compass = d => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(d / 45) % 8] + ' ' + Math.round(d) + '°';
function renderLast() { const el = $('lastshot'), o = hdOf(S.hole), s = o.shots[o.shots.length - 1];
  if (!s) { el.hidden = true; return; } el.hidden = false;
  el.innerHTML = '<span class="ls">Shot ' + s.n + ' · <b>' + s.club + '</b> · ' + fmt(dU(s.m)) + ' ' + dUnit() + (s.bad ? ' · <em>not counted in avg</em>' : '') + '</span><button id="btn-bad" class="bad' + (s.bad ? ' on' : '') + '" aria-pressed="' + !!s.bad + '">' + (s.bad ? '✓ Bad shot' : 'Bad shot') + '</button>'; }
function toggleBad(n, i) { const w = R.holes[n], s = w && w.shots[i]; if (!s) return; s.bad = !s.bad; if (!s.bad) delete s.bad; saveR(); update(); renderSetupIfOpen(); }
const renderSetupIfOpen = () => { if ($('v-setup').classList.contains('active')) renderSetup(); };
function update() { if (!C || !DEM || !st.ball) return; compute(); updateHeader(); updatePanel(); draw(); if ($('v-score').classList.contains('active')) renderScore(); }
S.zoom = 'hole'; S.hourIdx = null; S.tempMode = 'auto'; delete S.pin;

/* ---------- Wind / bag / options views ---------- */
function renderWind() { renderCond(); }
function renderCond() { const el = $('condcard'); if (!el) return; const cn = condNow(), auto = S.cond === 'auto' || !S.cond, man = S.windMode === 'manual', spMax = isYd() ? 40 : 60;
  const live = st.wx ? (st.wxStatus === 'live' ? 'live' : 'cached') : 'unavailable';
  el.innerHTML = '<div class="ctl"><label>Course</label><div class="seg" id="seg-cond">' + CONDS.map(k => '<button data-cond="' + k + '" class="' + (!auto && S.cond === k ? 'on' : '') + (auto && cn === k ? ' auto' : '') + '">' + cap(k) + '</button>').join('') + '<button data-cond="auto" class="' + (auto ? 'on' : '') + '">Auto</button></div></div>' +
    '<div class="dim sm">Auto uses the last 48 h of rain (' + (st.wx ? 'Open-Meteo' : 'no data') + '). Currently <b>' + cap(cn) + '</b>.</div>' +
    '<div class="ctl"><label>Wind</label><div class="seg"><button data-wm="auto" class="' + (!man ? 'on' : '') + '">Live</button><button data-wm="manual" class="' + (man ? 'on' : '') + '">Manual</button></div></div>' +
    '<div class="dim sm">Weather feed: ' + live + ' · used silently in Plays Like and aim.</div>' +
    (man ? '<div class="ctl"><label>Speed</label><input type="range" id="wsp" min="0" max="' + spMax + '" step="1" value="' + Math.round(wU(S.manual.ms)) + '"><span class="val" id="wspv">' + fmt(wU(S.manual.ms)) + ' ' + wUnit() + '</span></div>' +
      '<div class="ctl"><label>From</label><input type="range" id="wdir" min="0" max="359" step="5" value="' + S.manual.dir + '"><span class="val" id="wdirv">' + compass(S.manual.dir).split(' ')[0] + '</span></div>' : ''); }
function renderBag() { const rc = st.calc && st.calc.rec;
  const L = learned();
  $('bagcard').innerHTML = learnToggleHTML() + '<div class="dim sm">Averages come from good shots only (≥ ' + MIN_LEARN + ' needed per club); bad shots are excluded.</div><div class="ctl"><label>Shot shape</label><div class="seg">' + ['straight', 'draw', 'fade'].map(s => '<button data-shape="' + s + '" class="' + (S.shape === s ? 'on' : '') + '">' + s[0].toUpperCase() + s.slice(1) + '</button>').join('') + '</div></div>' +
    '<div class="dim sm">Carry distance (' + dUnit() + ') · tick = in bag' + (S.learn ? ' · <span class="lrn">learned</span> = in use' : '') + '</div>' +
    bag.map((k, i) => '<div class="bagrow' + (rc === k ? ' rec' : '') + '" data-i="' + i + '"><input type="checkbox" data-on="' + i + '"' + (k.on ? ' checked' : '') + '><span class="n">' + k.n + '<small class="rng">' + (S.learn && L[k.n] && L[k.n].good.length >= MIN_LEARN ? '<span class="lrn">learned ' + Math.round(dU(L[k.n].avg)) + '</span> · ' : '') + Math.round(cU(k.mn)) + '–' + Math.round(cU(k.mx)) + '</small></span><input type="number" inputmode="decimal" data-c="' + i + '" value="' + Math.round(cU(k.c)) + '"></div>').join('') +
    '<div class="ctl"><button id="btn-bagreset">Reset default bag</button></div>'; }
function learnToggleHTML() { return '<button id="btn-learn" class="learn' + (S.learn ? ' on' : '') + '" aria-pressed="' + !!S.learn + '"><span>Use learned averages</span><b>' + (S.learn ? 'ON' : 'OFF') + '</b></button>'; }
function renderOpts() { $('optcard').innerHTML = '<div class="ctl"><label>Units</label><div class="seg"><button data-u="yd" class="' + (isYd() ? 'on' : '') + '">Yards</button><button data-u="m" class="' + (!isYd() ? 'on' : '') + '">Metres</button></div></div>' +
  '<div class="ctl"><label>Map</label><div class="seg"><button data-mm="sat" class="' + (S.mapMode !== 'terrain' ? 'on' : '') + '">Satellite</button><button data-mm="terrain" class="' + (S.mapMode === 'terrain' ? 'on' : '') + '">Terrain</button></div></div>' +
  '<div class="ctl"><label>Auto hole</label><div class="seg"><button data-ah="1" class="' + (S.autoHole ? 'on' : '') + '">GPS picks hole</button><button data-ah="0" class="' + (!S.autoHole ? 'on' : '') + '">Manual</button></div></div>' +
  '<div class="dim sm">Plays like = distance to the green centre (or tapped target) + elevation + wind + air temperature + lie + course condition. Guidance only, not field-verified.</div>'; }
function renderSetup() { renderCond(); renderWind(); renderBag(); renderOpts(); }

/* ---------- events ---------- */
function curFromGps() { return st.gpsValid && st.gps && !st.test ? { x: st.gps.x, y: st.gps.y, src: 'gps', acc: st.gps.acc } : null; }
function setHole(n) { S.hole = ((n - 1 + 18) % 18) + 1; saveS(); st.lie = 'fairway'; st.target = null; st.club = null; st.bgKey = ''; st.test = false;
  st.ball = lieOf(S.hole); st.cur = curFromGps(); update(); }
function useGps(p) { const [x, y] = ll2xy(p.coords.latitude, p.coords.longitude); st.gps = { x, y, acc: p.coords.accuracy };
  let best = null; HOLES.forEach(h => { const d = project(h.line, h.cum, x, y).d; if (!best || d < best.d) best = { h, d }; });
  st.gpsValid = best.d < 120; let moved = false;
  if (st.gpsValid && S.autoHole && !st.test && !hdOf(S.hole).shots.length && !hdOf(S.hole).done) { const cd = project(curHole().line, curHole().cum, x, y).d; if (best.h.ref !== S.hole && (cd > 45 || best.d < cd - 20)) { S.hole = best.h.ref; saveS(); st.target = null; st.club = null; st.ball = lieOf(S.hole); moved = true; } }
  if (!st.test) st.cur = curFromGps();
  update(); }
let watchId = null;
function startGps() { if (!navigator.geolocation || watchId != null) return; watchId = navigator.geolocation.watchPosition(p => { st.gpsErr = false; useGps(p); }, e => { st.gps = null; st.gpsValid = false; st.gpsErr = true; if (!st.test) st.cur = null; update(); }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 }); }
function stopGps() { if (watchId != null) navigator.geolocation.clearWatch(watchId); watchId = null; st.gpsValid = false; }
function showTab(t) { $('toast').hidden = true; document.querySelectorAll('#tabs button').forEach(x => x.classList.toggle('on', x.dataset.tab === t));
  ['caddie', 'score', 'setup'].forEach(k => $('v-' + k).classList.toggle('active', k === t));
  if (t === 'setup') renderSetup(); else if (t === 'score') renderScore(); else { fitCanvas(); update(); } }
function markBall() { const o = hdOf(S.hole); if (o.done) return toast('Hole finished – tap Edit Score to change it');
  if (!st.cur) return toast('Walk to your ball, then tap the map or turn GPS on');
  const m = hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y); if (m < 3) return toast('Ball has not moved from the last mark');
  const w = hdW(), club = st.club || (st.calc.rec ? st.calc.rec.n : '?'), src = st.cur.src;
  w.shots.push({ n: w.shots.length + 1, club, bad: false, fx: st.ball.x, fy: st.ball.y, tx: st.cur.x, ty: st.cur.y, m, src, t: Date.now() }); w.act.push('s'); saveR();
  st.ball = { x: st.cur.x, y: st.cur.y, src: 'mark' }; st.lie = 'fairway'; st.test = false; st.cur = curFromGps(); if (st.cur && hyp(st.cur.x - st.ball.x, st.cur.y - st.ball.y) > 3) st.cur = null; st.target = null; st.club = null; update();
  toast('Shot ' + w.shots.length + ' logged · ' + club + ' · ' + fmt(dU(m)) + ' ' + dUnit()); }
function addPen() { const o = hdOf(S.hole); if (o.done) return toast('Hole finished – tap Edit Score'); const w = hdW(); w.pen++; w.act.push('p'); saveR(); update(); toast('Penalty added'); }
function undo() { const o = hdOf(S.hole); if (o.done) return toast('Hole finished – tap Edit Score'); const w = hdW(), a = w.act.pop();
  if (!a) return toast('Nothing to undo'); if (a === 's') { w.shots.pop(); st.ball = lieOf(S.hole); st.target = null; st.lie = 'fairway'; } else w.pen = Math.max(0, w.pen - 1); saveR(); update(); toast('Undone'); }
const toggleLearn = () => { S.learn = !S.learn; saveS(); update(); if ($('v-score').classList.contains('active')) renderScore(); renderSetupIfOpen(); };
let sh = null;
function openSheet(html) { $('spanel').innerHTML = html; $('sheet').hidden = false; }
function closeSheet() { $('sheet').hidden = true; sh = null; }
function openClubs() { sh = { t: 'club' }; const rec = st.calc.rec;
  openSheet('<h2>Club for this shot</h2><div class="grid g3">' + st.calc.clubs.slice().reverse().map(k => '<button data-act="club" data-n="' + k.n + '" class="' + ((st.club || (rec && rec.n)) === k.n ? 'on' : '') + '">' + k.n + '<br><small>' + fmt(dU(k.c / YD)) + ' ' + dUnit() + '</small></button>').join('') + '</div><button class="sec" data-act="club" data-n="" style="width:100%;margin-top:6px">Auto (recommended: ' + (rec ? rec.n : '–') + ')</button>'); }
function openFinish(n) { const o = hdOf(n), h = HOLES[n - 1], putts = o.done ? (o.putts || 0) : 2, base = o.done ? o.strokes - (o.putts || 0) : o.shots.length + o.pen;
  sh = { t: 'fin', n, putts, base, edit: o.done }; renderFinish(); }
function renderFinish() { const h = HOLES[sh.n - 1], o = hdOf(sh.n), tot = sh.base + sh.putts;
  openSheet('<h2>Hole ' + sh.n + ' · Par ' + h.par + '</h2><div class="dim">Putts</div><div class="grid g5">' + [0, 1, 2, 3, 4].map(v => '<button class="big ' + ((v === 4 ? sh.putts >= 4 : sh.putts === v) ? 'on' : '') + '" data-act="putts" data-v="' + v + '">' + (v === 4 ? (sh.putts > 4 ? sh.putts : '4+') : v) + '</button>').join('') + '</div>' +
    '<div class="dim">Strokes before putting (' + o.shots.length + ' shot' + (o.shots.length === 1 ? '' : 's') + (o.pen ? ' + ' + o.pen + ' pen' : '') + ' logged)</div><div class="stepper"><button data-act="base" data-d="-1">−</button><b id="fbase">' + sh.base + '</b><button data-act="base" data-d="1">+</button></div>' +
    '<div class="row"><span>Hole score</span><b id="ftot">' + tot + ' (' + relStr(tot - h.par) + ')</b></div>' +
    '<button class="primary" data-act="fsave">' + (sh.edit ? 'Save score' : 'Save & next hole') + '</button>' +
    '<div class="grid ' + (sh.edit ? 'g3' : 'g2') + '"><button data-act="fgo">Go to hole ' + sh.n + '</button>' + (sh.edit ? '<button data-act="fclear">Clear score</button>' : '') + '<button data-act="close">Cancel</button></div>'); }
function sheetClick(e) { const t = e.target.closest('[data-act]'); if (!t) return; const a = t.dataset.act;
  if (a === 'close') closeSheet();
  else if (a === 'club') { st.club = t.dataset.n || null; closeSheet(); update(); }
  else if (a === 'zoom') { S.zoom = S.zoom === 'hole' ? 'shot' : 'hole'; closeSheet(); update(); }
  else if (a === 'clrt') { st.target = null; closeSheet(); update(); }
  else if (a === 'clrc') { st.cur = curFromGps(); st.test = false; closeSheet(); update(); }
  else if (a === 'putts') { const v = +t.dataset.v; sh.putts = v === 4 && sh.putts >= 4 ? sh.putts + 1 : v; renderFinish(); }
  else if (a === 'base') { sh.base = Math.max(0, sh.base + +t.dataset.d); renderFinish(); }
  else if (a === 'fgo') { const n = sh.n; closeSheet(); showTab('caddie'); setHole(n); }
  else if (a === 'fclear') { const w = hdW(sh.n); w.done = false; w.strokes = null; w.putts = null; saveR(); closeSheet(); update(); }
  else if (a === 'fsave') { const n = sh.n, edit = sh.edit, w = hdW(n); w.putts = sh.putts; w.strokes = sh.base + sh.putts; w.done = true; saveR(); closeSheet();
    if (!edit && n < 18 && $('v-caddie').classList.contains('active')) { setHole(n + 1); toast('Hole ' + n + ': ' + w.strokes + ' (' + relStr(w.strokes - HOLES[n - 1].par) + ')'); } else { update(); if (!edit && n === 18) toast('Round complete'); } }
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
  let html = '<h2>Scorecard</h2><div class="card"><table class="sc" id="sctable"><tr><th>Hole</th><th>Par</th><th>Score</th><th>Putts</th><th>+/−</th></tr>' + f + sumRow('Front 9', summ(1, 9)) + b + sumRow('Back 9', summ(10, 18)) + sumRow('Total', summ()) + '</table><div class="dim" style="font-size:12px;margin-top:4px">Tap a hole to edit its score / putts or jump to it.</div></div>';
  const cur = Object.keys(R.holes).map(Number).sort((a, b) => a - b), rows = [];
  cur.forEach(n => R.holes[n].shots.forEach((s, i) => rows.push('<tr class="' + (n === S.hole ? 'act ' : '') + (s.bad ? 'isbad' : '') + '"><td>' + n + '</td><td>' + s.n + '</td><td>' + s.club + '</td><td>' + fmt(dU(s.m)) + ' ' + dUnit() + '</td><td><button class="bad sm' + (s.bad ? ' on' : '') + '" data-bad="' + n + ':' + i + '" aria-pressed="' + !!s.bad + '">' + (s.bad ? '✓ Bad' : 'Bad shot') + '</button></td></tr>')));
  html += '<h2>Shot log</h2><div class="card" id="shotlog">' + (rows.length ? '<table class="slog"><tr><th>Hole</th><th>Shot</th><th>Club</th><th>Dist</th><th>Flag</th></tr>' + rows.join('') + '</table><div class="dim sm">Bad shots still count on the scorecard but are left out of club averages.</div>' : '<div class="dim">No shots logged yet. Tap Mark Ball after each shot.</div>') + '</div>';
  const L = learned(), ar = bag.filter(k => L[k.n]).map(k => { const l = L[k.n], g = l.good.length, used = S.learn && g >= MIN_LEARN;
    return '<div class="avg' + (used ? ' used' : '') + '"><span class="ad"><b class="an">' + k.n + '</b>: ' + (l.avg == null ? '<b class="av">–</b> no good shots yet' : '<b class="av">' + fmt(dU(l.avg)) + ' ' + dUnit() + '</b> avg from ' + g + ' good shot' + (g === 1 ? '' : 's')) + (l.bad ? ', ' + l.bad + ' bad excluded' : '') + '</span>' + (used ? '<span class="tag">in use</span>' : g < MIN_LEARN ? '<span class="tag off">needs ' + MIN_LEARN + '</span>' : '') + '</div>'; });
  html += '<h2>Club averages</h2><div class="card" id="clubavg">' + learnToggleHTML() + (ar.length ? ar.join('') : '<div class="dim sm">Averages appear once shots are logged.</div>') + '</div>';
  html += '<h2>Past rounds</h2><div class="card" id="past">' + (PAST.length ? PAST.map(r => '<div class="row"><span>' + new Date(r.start).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }) + ' · ' + r.thru + (r.thru === 1 ? ' hole' : ' holes') + '</span><b>' + r.sc + ' (' + (r.thru ? relStr(r.sc - r.par) : '–') + ')</b></div>').join('') : '<div class="dim">No past rounds yet.</div>') + '</div>' +
    '<div style="padding:0 8px"><button id="btn-newround" style="width:100%">New Round</button></div>';
  el.innerHTML = html; }
function scoreClick(e) { const bb = e.target.closest('[data-bad]'); if (bb) { const [n, i] = bb.dataset.bad.split(':'); return toggleBad(+n, +i); }
  if (e.target.closest('#btn-learn')) return toggleLearn();
  if (e.target.closest('#btn-newround')) { sh = { t: 'nr' }; return openSheet('<h2>Start a new round?</h2><div class="dim" style="margin-bottom:8px">The current round is saved to Past rounds.</div><button class="primary" data-act="nr-yes">Archive &amp; start new round</button><button class="sec" data-act="close" style="width:100%;margin-top:6px">Cancel</button>'); }
  const r = e.target.closest('tr[data-hole]'); if (r) openFinish(+r.dataset.hole); }

function wire() {
  $('prev').onclick = () => setHole(S.hole - 1); $('next').onclick = () => setHole(S.hole + 1);
  $('holes').innerHTML = Array.from({ length: 18 }, (_, i) => '<button data-h="' + (i + 1) + '">' + (i + 1) + '</button>').join('');
  $('holes').onclick = e => { const b = e.target.closest('button'); if (b) setHole(+b.dataset.h); };
  document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
  cv.addEventListener('click', e => { const r = cv.getBoundingClientRect(), [x, y] = s2xy(e.clientX - r.left, e.clientY - r.top);
    if (st.place === 'ball') { st.cur = { x, y, src: 'tap' }; st.test = true; } else st.target = { x, y }; update(); });
  $('seg-place').onclick = e => { const b = e.target.closest('button'); if (b) { st.place = b.dataset.v; update(); } };
  $('lastshot').onclick = e => { if (e.target.closest('#btn-bad')) { const o = hdOf(S.hole); toggleBad(S.hole, o.shots.length - 1); } };
  $('badge').onclick = () => { if (st.test) { st.test = false; st.cur = curFromGps(); update(); } };
  $('btn-mark').onclick = markBall; $('btn-pen').onclick = addPen; $('btn-undo').onclick = undo; $('btn-finish').onclick = () => openFinish(S.hole);
  $('btn-club').onclick = openClubs;
  $('seg-lie').onclick = e => { const b = e.target.closest('button'); if (b) { st.lie = b.dataset.lie; update(); } };
  $('btn-more').onclick = () => openSheet('<h2>Shot details</h2>' + detailsHTML() + '<div class="grid g2"><button data-act="clrt">✕ Clear target</button><button data-act="clrc">↺ Reset ball pos</button></div><button data-act="zoom" style="width:100%;margin-bottom:6px">Map zoom: ' + (S.zoom === 'shot' ? 'Shot → Hole' : 'Hole → Shot') + '</button><button class="sec" data-act="close" style="width:100%">Close</button>');
  $('sheet').addEventListener('click', sheetClick);
  $('v-score').addEventListener('click', scoreClick);
  const setup = $('v-setup');
  setup.addEventListener('click', e => { const t = e.target.closest('button'); if (!t) return; const d = t.dataset;
    if (d.cond) { S.cond = d.cond; } else if (d.wm) { S.windMode = d.wm; } else if (t.id === 'btn-learn' || t.closest('#btn-learn')) { return toggleLearn(); }
    else if (d.shape) { S.shape = d.shape; } else if (d.u) { S.units = d.u; } else if (d.mm) { S.mapMode = d.mm; } else if (d.ah) { S.autoHole = d.ah === '1'; } else if (t.id === 'btn-bagreset') { bag = JSON.parse(JSON.stringify(DEFAULT_BAG)); saveBag(); } else return;
    saveS(); renderSetup(); update(); });
  setup.addEventListener('input', e => { const t = e.target;
    if (t.id === 'wsp') { S.manual.ms = isYd() ? t.value / MPH : t.value / 3.6; $('wspv').textContent = t.value + ' ' + wUnit(); }
    else if (t.id === 'wdir') { S.manual.dir = +t.value; $('wdirv').textContent = compass(+t.value).split(' ')[0]; }
    else if (t.dataset.c != null) { const v = parseFloat(t.value); if (v > 0) bag[+t.dataset.c].c = isYd() ? v : v * YD; saveBag(); }
    else if (t.dataset.on != null) { bag[+t.dataset.on].on = t.checked; saveBag(); }
    else return; saveS(); update(); });
  setup.addEventListener('change', e => { });
  window.addEventListener('resize', () => { fitCanvas(); update(); });
  if (window.ResizeObserver) { let ro = 0; new ResizeObserver(() => { if (!$('v-caddie').classList.contains('active')) return; const r = $('mapwrap').getBoundingClientRect(); if (Math.round(r.width) === W && Math.round(r.height) === H) return; cancelAnimationFrame(ro); ro = requestAnimationFrame(() => { fitCanvas(); update(); }); }).observe($('mapwrap')); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && (!st.wx || Date.now() - st.wx.t > 600000)) fetchWind(); });
  setInterval(() => { if (!document.hidden && (!st.wx || Date.now() - st.wx.t > 600000)) fetchWind(); }, 120000);
}

/* ---------- boot ---------- */
async function boot() {
  cv = $('map'); ctx = cv.getContext('2d');
  const [cj, buf] = await Promise.all([fetch('data/course.json').then(r => r.json()), fetch('data/dem.bin').then(r => r.arrayBuffer())]);
  C = cj; DEM = prepDEM(C.meta.dem, buf); prepCourse(C); if (S.hole < 1 || S.hole > 18) S.hole = 1;
  wire(); fitCanvas(); const h = curHole(); st.ball = lieOf(S.hole); if (st.wx && !(st.wx.hourly && st.wx.hourly.precipitation)) { st.wx = null; S.hourIdx = null; } st.wxStatus = st.wx ? 'cached' : '';
  update(); renderSetup(); fetchWind(); startGps();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  window.__caddie.ready = true;
}
boot().catch(e => { document.body.insertAdjacentHTML('afterbegin', '<pre style="color:#f88;padding:12px">Load error: ' + e.message + '</pre>'); console.error(e); });
