'use strict';
/* Kaddify auth + cloud sync + admin (Supabase).  OPTIONAL and NON-BLOCKING.
   With the two constants below empty this file does nothing at all: the app runs 100% locally from localStorage, offline.
   Fill them in (Supabase dashboard > Project Settings > API) and Sign In, Cloud Sync and (for role = 'admin') the Admin tab light up by themselves.
   The anon key is safe to ship: access is enforced by the Row Level Security policies in supabase/schema.sql. NEVER put the service_role key here. */
const SUPABASE_URL = window.KADDIFY_SUPABASE_URL || '';
const SUPABASE_ANON_KEY = window.KADDIFY_SUPABASE_ANON_KEY || '';
const SUPABASE_JS = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js'; // vendor this file into site/ for Capacitor / offline-first builds

(function () {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return;                    // not configured: stay completely out of the way
  const $ = id => document.getElementById(id), app = () => window.KADDIFY_APP, esc = t => String(t == null ? '' : t).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  const SHAPE_TO_DB = { slight: 'slight_fade' }, SHAPE_FROM_DB = { slight_fade: 'slight' };
  let sb = null, user = null, profile = null, busy = '', msg = '';

  const loadLib = () => new Promise((ok, no) => { if (window.supabase) return ok(); const s = document.createElement('script'); s.src = SUPABASE_JS; s.onload = ok; s.onerror = () => no(new Error('supabase-js failed to load (offline?)')); document.head.appendChild(s); });

  async function loadProfile() {
    if (!user) { profile = null; return; }
    const { data } = await sb.from('profiles').select('*').eq('id', user.id).maybeSingle();
    profile = data || { id: user.id, email: user.email, role: 'user', plan: 'free' };
  }
  const isAdmin = () => !!profile && profile.role === 'admin';

  /* ---------- Settings: account card ---------- */
  function renderCard() {
    const card = $('acctcard'), h = $('acct-h'); if (!card) return; card.hidden = h.hidden = false;
    if (!user) {
      card.innerHTML = '<div class="dim" style="font-size:13px;margin-bottom:4px">Sign in to back up your rounds and bag and use them on another device. The app works fine without an account.</div>' +
        '<input id="au-email" type="email" inputmode="email" autocomplete="email" placeholder="you@example.com"><button id="au-send" class="primary" style="width:100%">Email me a sign-in link</button>' +
        (msg ? '<div class="dim" style="margin-top:6px">' + esc(msg) + '</div>' : '');
    } else {
      card.innerHTML = '<div class="row"><span>' + esc(user.email) + '<span class="pillrole ' + (isAdmin() ? 'admin' : '') + '">' + (isAdmin() ? 'ADMIN' : esc((profile && profile.plan) || 'free').toUpperCase()) + '</span></span></div>' +
        '<div class="ctl"><button id="au-sync" style="flex:1">' + (busy === 'sync' ? 'Syncing…' : '☁ Sync now') + '</button><button id="au-out" class="sec">Sign out</button></div>' +
        (msg ? '<div class="dim" style="font-size:13px">' + esc(msg) + '</div>' : '');
    }
  }
  function renderAdminTab() { const t = $('tab-admin'); if (t) t.hidden = !isAdmin(); }
  const refresh = () => { renderCard(); renderAdminTab(); window.dispatchEvent(new Event('kaddify:auth-changed')); };

  /* ---------- Cloud sync: push bag + rounds + shots, pull rounds from other devices (idempotent: keyed by client_id) ---------- */
  async function syncNow() {
    if (!user || busy) return; busy = 'sync'; msg = ''; renderCard();
    try {
      const d = app().exportData(), uid = user.id;
      if (d.clubs.length) { const { error } = await sb.from('user_clubs').upsert(d.clubs.map(c => Object.assign({ user_id: uid }, c)), { onConflict: 'user_id,club_name' }); if (error) throw error; }
      await sb.from('profiles').update({ shot_shape: SHAPE_TO_DB[d.shape] || d.shape }).eq('id', uid);
      let pushed = 0;
      for (const r of d.rounds) {
        const cid = r.course_id + ':' + r.id, { data: row, error } = await sb.from('user_rounds').upsert({ user_id: uid, client_id: cid, course_id: r.course_id, played_at: r.start, total_score: r.total, holes_json: r.data }, { onConflict: 'user_id,client_id' }).select('id').single();
        if (error) throw error; pushed++;
        const shots = []; Object.keys(r.data.holes).forEach(hn => (r.data.holes[hn].shots || []).forEach(s => shots.push({ user_id: uid, round_id: row.id, client_id: cid + ':' + hn + ':' + s.n, course_id: r.course_id, hole_no: +hn, club: s.club, carry_m: +(+s.m).toFixed(1), lateral_miss_m: typeof s.lat === 'number' ? s.lat : null, intended_bearing: s.tb == null ? null : s.tb, clean: !s.bad && s.lie !== 'rough' && s.lie !== 'bunker' })));
        if (shots.length) { const e2 = (await sb.from('user_shots').upsert(shots, { onConflict: 'user_id,client_id' })).error; if (e2) throw e2; }
      }
      const { data: cloud } = await sb.from('user_rounds').select('course_id,client_id,played_at,holes_json').order('played_at', { ascending: false }).limit(200);
      const by = {}; (cloud || []).forEach(r => { const id = +String(r.client_id || '').split(':').pop(); if (!id) return; (by[r.course_id] = by[r.course_id] || []).push({ id, start: r.played_at, data: r.holes_json }); });
      let pulled = 0; Object.keys(by).forEach(c => { pulled += app().importRounds(c, by[c]); });
      if (app().bagIsDefault()) { const { data: cl } = await sb.from('user_clubs').select('club_name,carry_m'); if (cl && cl.length) app().applyClubs(cl); }
      msg = 'Synced ' + new Date().toLocaleTimeString('en-NZ', { hour: '2-digit', minute: '2-digit' }) + ' · ' + pushed + ' round(s) up' + (pulled ? ', ' + pulled + ' down' : '');
    } catch (e) { console.warn('sync', e); msg = 'Sync failed: ' + (e.message || e); }
    busy = ''; renderCard();
  }

  /* ---------- Admin tab: dashboard stats, course fix queue, plan grants (all enforced server-side by RLS) ---------- */
  async function renderAdmin() {
    const el = $('v-admin'); if (!el || !isAdmin()) return; el.innerHTML = '<h2>Admin</h2><div class="card dim">Loading…</div>';
    const [st, fx] = await Promise.all([sb.from('admin_dashboard_stats').select('*').maybeSingle(), sb.from('course_fixes').select('*').eq('status', 'pending').order('created_at', { ascending: true }).limit(50)]);
    const s = st.data || {}, top = (s.top_courses || []).map(t => '<div class="row"><span>' + esc(t.course_id) + '</span><b>' + esc(t.rounds) + '</b></div>').join('') || '<div class="dim">No rounds yet</div>';
    el.innerHTML = '<h2>Admin</h2><div class="card"><div class="row"><span>Users</span><b>' + esc(s.total_users) + '</b></div><div class="row"><span>Pro / comped</span><b>' + esc(s.pro_users) + ' / ' + esc(s.comped_users) + '</b></div><div class="row"><span>Rounds (7 days)</span><b>' + esc(s.rounds_7d) + '</b></div><div class="row"><span>Rounds (all)</span><b>' + esc(s.total_rounds) + '</b></div><div class="row"><span>Pending fixes</span><b>' + esc(s.pending_fixes) + '</b></div></div>' +
      '<h2>Top courses</h2><div class="card">' + top + '</div><h2>Course fix queue</h2><div class="card">' +
      ((fx.data || []).map(f => '<div class="row"><span>' + esc(f.course_id) + ' · hole ' + esc(f.hole_no || '–') + ' · ' + esc(f.issue_type) + '<br><small class="dim">' + esc(JSON.stringify(f.payload)).slice(0, 140) + '</small></span><span><button data-fix="' + f.id + '" data-v="approved">✓</button> <button data-fix="' + f.id + '" data-v="rejected" class="sec">✕</button></span></div>').join('') || '<div class="dim">Nothing pending</div>') +
      '</div><h2>Grant plan</h2><div class="card"><input id="ad-email" type="email" placeholder="tester or club pro email"><select id="ad-plan"><option value="comped">comped (free Pro)</option><option value="pro">pro</option><option value="free">free</option></select><button id="ad-grant" class="primary" style="width:100%">Apply</button><div id="ad-msg" class="dim" style="margin-top:6px"></div></div>';
  }
  document.addEventListener('click', async e => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.id === 'au-send') { const em = ($('au-email').value || '').trim(); if (!em) return; msg = 'Sending…'; renderCard();
      const { error } = await sb.auth.signInWithOtp({ email: em, options: { emailRedirectTo: location.origin + location.pathname } }); msg = error ? error.message : 'Check your email for the sign-in link.'; renderCard(); }
    else if (t.id === 'au-sync') syncNow();
    else if (t.id === 'au-out') { await sb.auth.signOut(); }
    else if (t.dataset.fix) { const { error } = await sb.from('course_fixes').update({ status: t.dataset.v }).eq('id', t.dataset.fix); if (error) app().toast(error.message); renderAdmin(); }
    else if (t.id === 'ad-grant') { const em = ($('ad-email').value || '').trim().toLowerCase(), plan = $('ad-plan').value; if (!em) return;
      const { data, error } = await sb.from('profiles').update({ plan }).eq('email', em).select('email'); $('ad-msg').textContent = error ? error.message : data && data.length ? em + ' → ' + plan : 'No user with that email (they must sign in once first)'; }
  });
  window.addEventListener('kaddify:admin-open', renderAdmin);
  /* v13 admin tee-pin hook: the app saves a pin locally (localStorage, instantly, works without Supabase); for a signed-in admin the pin is ALSO queued as a 'tee' course fix so it can be reviewed and merged into course.json */
  window.addEventListener('kaddify:tee-override', async e => {
    const d = e.detail; if (!sb || !user || !isAdmin() || !d || d.type !== 'pin') return;
    try { const { error } = await sb.from('course_fixes').insert({ submitted_by: user.id, course_id: d.course, hole_no: d.hole, issue_type: 'tee', payload: { colour: d.colour, x: d.x, y: d.y, lat: d.lat, lon: d.lon } }); if (error) throw error; app().toast('Tee pin queued for review'); }
    catch (err) { console.warn('[auth] tee pin sync failed (kept locally):', err.message || err); }
  });

  /* ---------- boot ---------- */
  loadLib().then(() => {
    sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
    sb.auth.onAuthStateChange(async (_ev, session) => { user = session ? session.user : null; await loadProfile(); msg = ''; refresh(); });
    sb.auth.getSession().then(async ({ data }) => { user = data.session ? data.session.user : null; await loadProfile(); refresh(); });
    window.KaddifyAuth = { syncNow, get user() { return user; }, get profile() { return profile; } };
  }).catch(e => console.warn('[auth] disabled:', e.message));
})();
