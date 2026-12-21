// Interface : carte, recherche de parcours, résultats, mode « je cours ».
(function () {
  'use strict';
  const E = window.Engine;
  const $ = id => document.getElementById(id);
  const COLORS = ['#ff4d2e', '#2f6bff', '#9b3dff', '#00a3a3', '#d18f00'];
  const BROUTER = 'https://brouter.de/brouter';
  const TERRAIN_TILES = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
  const PROFILES = { mixed: ['hiking-mountain', 'trekking'], trail: ['hiking-mountain'], road: ['trekking'] };
  const PROFILE_LABEL = { 'hiking-mountain': 'plutôt chemins', trekking: 'plutôt routes' };
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem('bc_' + k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem('bc_' + k, JSON.stringify(v)); } catch (e) { /* stockage indisponible */ } },
  };
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const km = m => (m / 1000).toFixed(1).replace('.', ',');

  // ---------- carte ----------
  const map = L.map('map', { zoomControl: true }).setView([46.6, 2.4], 6);
  const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17, attribution: '© OpenStreetMap, SRTM | OpenTopoMap' }).addTo(map);
  const plan = L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', { maxZoom: 19, attribution: '© OpenStreetMap, © CARTO' });
  L.control.layers({ 'Relief': topo, 'Plan': plan }).addTo(map);
  const climbLayer = L.layerGroup().addTo(map), pinLayer = L.layerGroup().addTo(map);
  let routeLayers = [];

  const st = { start: null, marker: null, dem: null, demKey: '', climbs: [], pickedClimb: null, pins: [], pinMode: false, results: [], sel: 0, seed: 0, params: null, busy: false };
  if (location.search.includes('debug')) window.__bc = st;
  const mode = () => document.querySelector('input[name=mode]:checked').value;
  const status = t => { $('status').textContent = t; };
  const prog = f => { $('prog').style.width = Math.round(Math.min(1, f) * 100) + '%'; };

  function setStart(ll, label) {
    st.start = { lat: ll.lat, lng: ll.lng };
    const icon = L.divIcon({ className: '', html: '<div class="pin"></div>', iconSize: [18, 18], iconAnchor: [9, 9] });
    if (st.marker) st.marker.setLatLng(ll); else st.marker = L.marker(ll, { icon, keyboard: false }).addTo(map);
    if (label) $('addr').value = label;
    store.set('start', { ...st.start, label: $('addr').value });
    st.pickedClimb = null;
    status('Départ placé. Recherche des montées autour…');
    loadTerrain().catch(e => { console.warn('relief', e); status('Relief indisponible pour le moment : la recherche marchera quand même, sans repérage des montées.'); });
  }

  map.on('click', e => {
    if (st.running) return;
    if (st.pinMode) { addPin(e.latlng); return; }
    setStart(e.latlng, `${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`);
  });

  function addPin(ll) {
    st.pins.push({ lat: ll.lat, lng: ll.lng });
    store.set('pins', st.pins);
    drawPins();
  }
  function drawPins() {
    pinLayer.clearLayers();
    st.pins.forEach((p, i) => L.marker(p, { icon: L.divIcon({ className: '', html: '<div class="wp"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }), title: 'Passage épinglé ' + (i + 1) }).addTo(pinLayer));
    $('pinClear').disabled = !st.pins.length;
  }
  $('pinBtn').onclick = () => {
    st.pinMode = !st.pinMode;
    $('pinBtn').setAttribute('aria-pressed', st.pinMode);
    $('pinBtn').textContent = st.pinMode ? 'Touche la carte pour épingler (terminer)' : 'Épingler un passage';
  };
  $('pinClear').onclick = () => { st.pins = []; store.set('pins', []); drawPins(); };

  async function geocode(q) {
    const m = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (m) return { lat: +m[1], lng: +m[2] };
    const r = await fetch('https://photon.komoot.io/api/?limit=1&lang=fr&q=' + encodeURIComponent(q));
    const f = (await r.json()).features?.[0];
    if (!f) throw new Error('Adresse introuvable. Essaie avec la ville, ou touche la carte.');
    return { lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] };
  }
  $('geo').onclick = () => {
    if (!navigator.geolocation) { status('Géolocalisation indisponible : tape une adresse ou touche la carte.'); return; }
    status('Recherche de ta position…');
    navigator.geolocation.getCurrentPosition(p => {
      const ll = L.latLng(p.coords.latitude, p.coords.longitude);
      map.setView(ll, 14); setStart(ll, 'Ma position');
    }, () => status('Position refusée ou indisponible : tape une adresse ou touche la carte.'), { enableHighAccuracy: true, timeout: 12000 });
  };
  $('addr').addEventListener('change', async () => {
    const q = $('addr').value.trim();
    if (!q || q === 'Ma position') return;
    try { const ll = await geocode(q); map.setView([ll.lat, ll.lng], 14); setStart(L.latLng(ll.lat, ll.lng)); } catch (e) { status(e.message); }
  });

  // ---------- relief & montées ----------
  async function loadTerrain() {
    const D = +$('dist').value * 1000 || 10000;
    const radius = Math.min(7000, Math.max(2500, D * 0.4));
    const key = `${st.start.lat.toFixed(4)},${st.start.lng.toFixed(4)},${radius}`;
    if (key === st.demKey) return;
    const z = 13, t = E.tilesFor(z, st.start, radius + 1700);
    const w = t.cols * 256, h = t.rows * 256, data = new Float32Array(w * h);
    const cv = document.createElement('canvas'); cv.width = cv.height = 256;
    const cx = cv.getContext('2d', { willReadFrequently: true });
    await Promise.all(t.list.map(async ({ tx, ty }) => {
      let r = null;
      for (let a = 0; a < 3 && !(r && r.ok); a++) {
        try { r = await fetch(`${TERRAIN_TILES}/${z}/${tx}/${ty}.png`); } catch (e) { r = null; await new Promise(s => setTimeout(s, 600)); }
      }
      if (!r || !r.ok) throw new Error('tuile de relief');
      const bmp = await createImageBitmap(await r.blob());
      return { tx, ty, bmp };
    })).then(list => {
      for (const { tx, ty, bmp } of list) {
        cx.drawImage(bmp, 0, 0);
        const px = cx.getImageData(0, 0, 256, 256).data;
        const ox = (tx - t.tx0) * 256, oy = (ty - t.ty0) * 256;
        for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
          const i = (y * 256 + x) * 4;
          data[(oy + y) * w + ox + x] = px[i] * 256 + px[i + 1] + px[i + 2] / 256 - 32768;
        }
      }
    });
    st.dem = { z, ox: t.tx0 * 256, oy: t.ty0 * 256, w, h, data };
    st.demKey = key;
    st.climbs = E.findClimbs(st.dem, st.start, radius);
    drawClimbs();
    status(st.climbs.length
      ? `${st.climbs.length} montées repérées autour (en orange). Règle ta séance, puis Générer.`
      : 'Pas de vraie montée repérée autour : terrain plutôt plat. Tu peux quand même générer.');
  }
  function drawClimbs() {
    climbLayer.clearLayers();
    st.climbs.forEach(c => {
      const on = st.pickedClimb === c;
      const line = L.polyline([c.b, c.t], { color: '#ff7a00', weight: on ? 9 : (c.gain >= E.CLIMB_MIN_GAIN ? 6 : 4), opacity: on ? 1 : .7, dashArray: on ? null : '2 8', lineCap: 'round' })
        .bindTooltip(`Montée ~${Math.round(c.gain)} m, ${Math.round(c.grade * 100)} % en ligne droite`)
        .on('click', ev => {
          L.DomEvent.stopPropagation(ev);
          if (mode() !== 'hills') { setMode('hills'); }
          st.pickedClimb = on ? null : c; drawClimbs();
          status(st.pickedClimb ? `Montée choisie (~${Math.round(c.gain)} m). Générer pour calculer les répétitions.` : 'Montée désélectionnée : l\'app choisira la meilleure.');
        });
      line.addTo(climbLayer);
      L.circleMarker(c.t, { radius: on ? 6 : 4, color: '#ff7a00', fillColor: '#fff', fillOpacity: 1, weight: 3 }).addTo(climbLayer);
    });
  }

  // ---------- routage ----------
  const cache = new Map();
  async function route(wps, profile) {
    const ll = wps.map(q => q.lng.toFixed(5) + ',' + q.lat.toFixed(5)).join('|');
    const url = `${BROUTER}?lonlats=${ll}&profile=${profile}&alternativeidx=0&format=geojson`;
    if (cache.has(url)) return cache.get(url);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch(url);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const ft = (await r.json()).features[0];
        const res = E.analyse(ft.geometry.coordinates, +ft.properties['track-length'], +ft.properties['filtered ascend']);
        res.profile = profile; res.wps = wps;
        cache.set(url, res);
        return res;
      } catch (e) { if (attempt) return null; await new Promise(s => setTimeout(s, 900)); }
    }
  }
  async function pool(tasks, n, tick) {
    const out = []; let i = 0;
    async function worker() { while (i < tasks.length) { const k = i++; out[k] = await tasks[k](); tick(); } }
    await Promise.all(Array.from({ length: n }, worker));
    return out.filter(Boolean);
  }

  // ---------- recherche : boucle ----------
  function loopWaypoints(c, R, prio) {
    const S = st.start;
    const C = E.offset(S, R * Math.cos(c.theta), R * Math.sin(c.theta));
    const angS = E.bearing(C, S);
    const ang = p => { let a = E.bearing(C, p) - angS; while (a <= 0) a += 2 * Math.PI; return a; };
    const sense = c.cw ? -1 : 1;
    const items = E.loopPoints(S, R, c.theta, c.aspect, c.n).map(p => ({ p, a: ang(p) * sense, loop: true }));
    st.pins.forEach(p => items.push({ p, a: ang(p) * sense }));
    items.forEach(it => { if (it.a < 0) it.a += 2 * Math.PI; });
    items.sort((x, y) => x.a - y.a);
    const snapR = prio > 0 ? 300 + 1200 * prio : 0, used = new Set(), out = [];
    for (const it of items) {
      let best = null, bd = snapR;
      if (it.loop && snapR) for (const cl of st.climbs) { if (used.has(cl)) continue; const d = E.hav(it.p, cl.mid); if (d < bd) { bd = d; best = cl; } }
      if (best) { used.add(best); out.push(best.b, best.t); } else out.push(it.p);
    }
    return out;
  }
  async function searchLoop(P, tick) {
    const profs = PROFILES[P.terrain], DETOUR = 1.3, off = (st.seed * 0.37) % (Math.PI / 4);
    const cands = [];
    let k = 0;
    for (let d = 0; d < 8; d++) for (const aspect of [1, 0.55]) {
      const c = { theta: off + d * Math.PI / 4, aspect, n: aspect < 1 ? 4 : 3, cw: (d + st.seed) % 2 === 1, profile: profs[k++ % profs.length] };
      c.R = P.D / DETOUR / E.ellipsePerim(1, aspect);
      cands.push(c);
    }
    const run = c => async () => { const r = await route([st.start, ...loopWaypoints(c, c.R, P.prio), st.start], c.profile); return r && Object.assign(r, { cand: c }); };
    status('Exploration de 16 directions autour du départ…');
    let res = await pool(cands.map(run), 3, tick);
    if (!res.length) throw new Error('Aucun itinéraire trouvé. Essaie un autre départ ou une distance plus courte.');
    for (let pass = 0; pass < 2; pass++) {
      res.sort((a, b) => E.score(a, P.D, P.H, P.prio, P.tol) - E.score(b, P.D, P.H, P.prio, P.tol));
      status(`Ajustement des meilleures boucles (${pass + 1}/2)…`);
      const ref = res.slice(0, 4).map(r => ({ ...r.cand, R: r.cand.R * Math.pow(P.D / r.len, 0.9) }));
      res.push(...await pool(ref.map(run), 3, tick));
    }
    if (P.block && P.H > 0 && st.climbs.length) res.push(...await addEffortBlocks(res, P, tick, run));
    return res;
  }

  // ---------- bloc d'effort : répétitions d'une montée insérées dans la boucle ----------
  function nearestIdx(coords, p, step = 1) {
    let best = 0, bd = Infinity;
    for (let k = 0; k < coords.length; k += step) { const d = E.hav(p, { lat: coords[k][1], lng: coords[k][0] }); if (d < bd) { bd = d; best = k; } }
    return { i: best, d: bd };
  }
  function withBlock(cand, R, prio, climb, n, coords) {
    const inner = loopWaypoints(cand, R, prio).filter(p => p !== climb.b && p !== climb.t);
    // insérer le bloc à l'endroit où la boucle passe le plus près du pied de la montée
    const jb = nearestIdx(coords, climb.b, 2).i;
    let at = 0;
    inner.forEach((p, k) => { if (nearestIdx(coords, p, 3).i <= jb) at = k + 1; });
    const block = [];
    for (let k = 0; k < n; k++) block.push(climb.b, climb.t);
    return [st.start, ...inner.slice(0, at), ...block, ...inner.slice(at), st.start];
  }
  async function addEffortBlocks(res, P, tick, run) {
    res.sort((a, b) => E.score(a, P.D, P.H, P.prio, P.tol) - E.score(b, P.D, P.H, P.prio, P.tol));
    const bases = [];
    for (const r of res) {
      if (r.useful >= P.H * 0.85 || !r.cand) continue;
      if (bases.some(b => b.cand.theta === r.cand.theta && b.cand.aspect === r.cand.aspect)) continue;
      // la montée la plus intéressante à moins de 700 m du parcours
      let pick = null;
      for (const c of st.climbs) {
        const d = nearestIdx(r.coords, c.b, 2).d;
        if (d > 700) continue;
        const v = Math.min(c.grade, 0.14) * Math.min(c.gain, 120) / (1 + d / 300);
        if (!pick || v > pick.v) pick = { c, v };
      }
      if (pick) bases.push({ r, cand: r.cand, climb: pick.c });
      if (bases.length === 6) break;
    }
    if (!bases.length) return [];
    status('Ajout d\'un bloc de répétitions pour compléter le D+…');
    const runBlock = (b, n, R) => async () => {
      const x = await route(withBlock(b.cand, R, P.prio, b.climb, n, b.r.coords), b.cand.profile);
      return x && Object.assign(x, { cand: { ...b.cand, R }, hyb: { ...b, n, R } });
    };
    const first = bases.map(b => {
      const g = b.climb.gain * 0.8, cl = b.climb.len * 1.3;
      const n = Math.max(2, Math.min(20, Math.round((P.H - b.r.useful) / g) + 1));
      const R = b.cand.R * Math.max(0.25, Math.min(1, (P.D - n * 2 * cl) / b.r.len));
      return runBlock(b, n, R);
    });
    let out = await pool(first, 3, tick);
    // une correction : nombre de répétitions et taille de la boucle d'après le bloc réellement mesuré
    out.sort((a, b) => E.score(a, P.D, P.H, P.prio, P.tol) - E.score(b, P.D, P.H, P.prio, P.tol));
    const fixes = out.slice(0, 4).filter(x => x.block).map(x => {
      const h = x.hyb, g = x.block.gain;
      const reps = x.climbs.filter(c => c.repeat), cl = reps.length ? reps.reduce((s, c) => s + c.len, 0) / reps.length : h.climb.len * 1.3;
      const n = Math.max(2, Math.min(25, h.n + Math.round((P.H - x.useful) / g)));
      const loopLen = Math.max(500, x.len - h.n * 2 * cl);
      const R = h.R * Math.max(0.25, Math.min(1.6, (P.D - n * 2 * cl) / loopLen));
      return runBlock(h, n, R);
    });
    if (fixes.length) out.push(...await pool(fixes, 3, tick));
    return out;
  }

  // ---------- recherche : côtes ----------
  async function searchHills(P, tick) {
    const profs = PROFILES[P.terrain];
    let climbs = st.pickedClimb ? [st.pickedClimb] : st.climbs.filter(c => c.fromStart <= Math.max(2000, P.D * 0.33));
    if (!climbs.length) throw new Error(st.climbs.length ? 'Les montées repérées sont trop loin pour cette distance. Augmente la distance ou choisis une montée sur la carte.' : 'Aucune vraie montée repérée autour du départ : le mode côtes a besoin d\'une montée. Essaie le mode boucle.');
    climbs = climbs.slice().sort((a, b) => b.gain * Math.min(b.grade, 0.12) - a.gain * Math.min(a.grade, 0.12)).slice(0, st.pickedClimb ? 1 : 4);
    const jobs = [];
    climbs.forEach((c, i) => (st.pickedClimb ? profs : [profs[i % profs.length]]).forEach(profile => jobs.push({ c, profile })));
    status(`Test de ${jobs.length} montée${jobs.length > 1 ? 's' : ''} pour les répétitions…`);
    const probes = await pool(jobs.map(j => async () => { const r = await route([st.start, j.c.b, j.c.t, st.start], j.profile); return r && Object.assign(r, { job: j }); }), 3, tick);
    const plans = probes.map(r => {
      const main = r.climbs.slice().sort((a, b) => b.gain - a.gain)[0];
      const g = main ? main.gain : r.job.c.gain * 0.8, cl = main ? main.len : r.job.c.len * 1.25;
      let best = null;
      for (let n = 1; n <= 25; n++) {
        const est = { len: r.len + (n - 1) * 2 * cl, asc: r.asc + (n - 1) * g, useful: r.useful + (n - 1) * g };
        const s = E.score(est, P.D, P.H, P.prio, P.tol);
        if (!best || s < best.s) best = { n, s };
      }
      return { r, n: best.n, g, cl };
    });
    status('Calcul des séances de répétitions…');
    const build = (p, n) => { const w = [st.start]; for (let i = 0; i < n; i++) w.push(p.r.job.c.b, p.r.job.c.t); w.push(st.start); return w; };
    let res = await pool(plans.map(p => async () => { const r = await route(build(p, p.n), p.r.profile); return r && Object.assign(r, { reps: p.n, job: p.r.job, plan: p }); }), 3, tick);
    // une correction d'une répétition si la distance dépasse la tolérance
    const fix = res.filter(r => Math.abs(r.len - P.D) > P.tol * 1000 && r.reps > 1).map(r => {
      const n = r.len > P.D ? r.reps - 1 : r.reps + 1;
      return async () => { const x = await route(build(r.plan, n), r.profile); return x && Object.assign(x, { reps: n, job: r.job, plan: r.plan }); };
    });
    if (fix.length) res.push(...await pool(fix, 3, tick));
    return res;
  }

  // ---------- lancer ----------
  async function generate(more) {
    if (st.busy) return;
    const P = { D: +$('dist').value * 1000, H: +$('dplus').value || 0, terrain: $('terrain').value, tol: +$('tol').value, prio: +$('prio').value / 100, mode: mode(), block: $('block').checked };
    if (!(P.D >= 1000)) { status('Indique une distance d\'au moins 1 km.'); return; }
    if (!st.start) {
      const q = $('addr').value.trim();
      if (!q) { status('Indique un départ : adresse, position, ou touche la carte.'); return; }
      try { const ll = await geocode(q); map.setView([ll.lat, ll.lng], 14); setStart(L.latLng(ll.lat, ll.lng)); } catch (e) { status(e.message); return; }
    }
    store.set('opts', { dist: $('dist').value, dplus: $('dplus').value, terrain: P.terrain, tol: $('tol').value, prio: $('prio').value, mode: P.mode, block: P.block });
    st.busy = true; $('go').disabled = $('more').disabled = true;
    st.seed = more ? st.seed + 1 : Math.floor(Math.random() * 1000);
    clearRoutes(); prog(0.02);
    const t0 = performance.now();
    try {
      try { await loadTerrain(); } catch (e) { /* relief indisponible : on continue */ }
      let done = 0;
      const total = P.mode === 'loop' ? 16 + 8 + (P.block ? 10 : 0) : 12;
      const tick = () => prog(++done / total);
      const res = P.mode === 'loop' ? await searchLoop(P, tick) : await searchHills(P, tick);
      if (!res.length) throw new Error('Le service d\'itinéraires ne répond pas. Réessaie dans un instant.');
      // d'abord les parcours qui respectent la distance et le D+ demandés, puis les plus proches
      const ok = r => { const v = E.verdict(r, P.D, P.H, P.tol); return (v.dOk ? 0 : 1) + (v.hOk ? 0 : 1); };
      res.sort((a, b) => ok(a) - ok(b) || E.score(a, P.D, P.H, P.prio, P.tol) - E.score(b, P.D, P.H, P.prio, P.tol));
      const picked = [];
      for (const r of res) {
        const sig = r.coords.length + ':' + Math.round(r.len / 50);
        const dup = picked.some(p => p.sig === sig || (r.cand && p.cand && Math.abs(Math.atan2(Math.sin(p.cand.theta - r.cand.theta), Math.cos(p.cand.theta - r.cand.theta))) < 0.4 && p.cand.aspect === r.cand.aspect && !!p.block === !!r.block));
        if (!dup) { r.sig = sig; picked.push(r); }
        if (picked.length === 3) break;
      }
      st.results = picked; st.sel = 0; st.params = P;
      const best = picked[0], v = E.verdict(best, P.D, P.H, P.tol), secs = Math.round((performance.now() - t0) / 1000);
      let msg = `${res.length} parcours testés en ${secs} s. `;
      if (v.dOk && v.hOk) msg += 'Voici les plus proches de ta demande.';
      else {
        const maxU = Math.max(...res.map(r => r.useful));
        msg += `Ta demande n'est pas atteignable exactement ici : le meilleur fait ${km(best.len)} km et ${Math.round(best.useful)} m de D+ en vraies montées.`;
        if (P.mode === 'loop' && !P.block && P.H > 0 && maxU < P.H * 0.85 && st.climbs.length) msg += ' Pour plus de D+ utile, active le bloc d\'effort ou essaie le mode Côtes.';
      }
      status(msg);
      render();
    } catch (e) { status(e.message); }
    prog(1); st.busy = false; $('go').disabled = false; $('more').disabled = !st.results.length;
  }
  $('f').addEventListener('submit', e => { e.preventDefault(); generate(false); });
  $('more').onclick = () => generate(true);

  // ---------- résultats ----------
  function clearRoutes() { routeLayers.forEach(l => map.removeLayer(l)); routeLayers = []; st.results = []; $('list').innerHTML = ''; }
  function profileSvg(r, color) {
    const w = 340, h = 76, p = r.prof, L0 = p[p.length - 1][0] || 1;
    const es = p.map(q => q[1]), lo = Math.min(...es), hi = Math.max(...es), span = Math.max(hi - lo, 20);
    const step = Math.max(1, Math.floor(p.length / 300));
    const X = d => (d / L0 * w).toFixed(1), Y = e => (h - 4 - (e - lo) / span * (h - 16)).toFixed(1);
    const pts = p.filter((_, i) => i % step === 0 || i === p.length - 1).map(q => X(q[0]) + ',' + Y(q[1])).join(' ');
    const bands = r.climbs.map(c => `<rect x="${X(c.from)}" y="0" width="${Math.max(1, X(c.to) - X(c.from))}" height="${h}" fill="#ff7a00" opacity=".16"/>`).join('');
    return `<svg class="prof" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Profil de ${Math.round(lo)} à ${Math.round(hi)} m, montées surlignées">${bands}<polygon points="0,${h} ${pts} ${w},${h}" fill="${color}" opacity=".16"/><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke"/><text x="4" y="12" font-size="11" fill="currentColor">${Math.round(hi)} m</text><text x="4" y="${h - 6}" font-size="11" fill="currentColor">${Math.round(lo)} m</text></svg>`;
  }
  function render() {
    const P = st.params;
    $('list').innerHTML = st.results.map((r, i) => {
      const v = E.verdict(r, P.D, P.H, P.tol), c = COLORS[i];
      const sub = (r.block ? `bloc d'effort : ${r.block.reps} × ${Math.round(r.block.gain)} m de montée, `
        : r.reps ? `${r.reps} × la montée de ~${Math.round(r.plan.g)} m, ` : '') + PROFILE_LABEL[r.profile];
      return `<article class="res${i === st.sel ? ' on' : ''}" style="--c:${c}" data-i="${i}" tabindex="0">
        <h3>Parcours ${i + 1}</h3><p class="sub">${esc(sub)}</p>
        <div class="kpi">
          <span><b class="${v.dOk ? 'ok' : 'off'}">${km(r.len)}</b>km</span>
          <span><b class="${v.hOk ? 'ok' : 'off'}">${Math.round(r.useful)}</b>m D+ utile</span>
          <span><b>${Math.round(r.asc)}</b>m D+ total</span>
          <span><b>${r.climbs.length}</b>montée${r.climbs.length > 1 ? 's' : ''}</span>
        </div>
        ${profileSvg(r, c)}
        <div class="acts"><button type="button" data-a="gpx">GPX</button><button type="button" class="run" data-a="run">Je cours</button></div>
      </article>`;
    }).join('');
    routeLayers.forEach(l => map.removeLayer(l));
    routeLayers = st.results.map((r, i) => L.polyline(r.coords.map(c => [c[1], c[0]]), { color: COLORS[i], weight: i === st.sel ? 6 : 3, opacity: i === st.sel ? 0.95 : 0.4 }).addTo(map).on('click', () => pick(i)));
    if (routeLayers[st.sel]) { routeLayers[st.sel].bringToFront(); map.fitBounds(routeLayers[st.sel].getBounds(), { padding: [24, 24] }); }
    document.querySelectorAll('.res').forEach(el => {
      const i = +el.dataset.i;
      el.onclick = e => { const a = e.target.closest('button')?.dataset.a; if (a === 'gpx') return gpx(i); if (a === 'run') return startRun(i); pick(i); };
      el.onkeydown = e => { if (e.key === 'Enter' && e.target === el) pick(i); };
    });
  }
  function pick(i) { st.sel = i; render(); }
  function gpx(i) {
    const r = st.results[i], name = `Course ${km(r.len)} km ${Math.round(r.asc)} m D+`;
    const pts = r.coords.map(c => `<trkpt lat="${c[1].toFixed(6)}" lon="${c[0].toFixed(6)}"><ele>${(c[2] ?? 0).toFixed(1)}</ele></trkpt>`).join('\n');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Boucles de course" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>${esc(name)}</name></metadata>\n<trk><name>${esc(name)}</name><trkseg>\n${pts}\n</trkseg></trk></gpx>`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([xml], { type: 'application/gpx+xml' }));
    a.download = name.replace(/[^\w+ -]/g, '').replace(/\s+/g, '_') + '.gpx';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // ---------- mode « je cours » ----------
  let watchId = null, wakeLock = null, me = null;
  async function keepAwake() { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch (e) { wakeLock = null; } }
  document.addEventListener('visibilitychange', () => { if (st.running && document.visibilityState === 'visible') keepAwake(); });
  function startRun(i) {
    if (!navigator.geolocation) { status('La géolocalisation n\'est pas disponible sur cet appareil.'); return; }
    st.sel = i; render();
    const r = st.results[i];
    // cumul de distance et de D+ le long du tracé
    const cum = [0], up = [0];
    for (let k = 1; k < r.coords.length; k++) {
      const a = r.coords[k - 1], b = r.coords[k];
      cum.push(cum[k - 1] + E.hav({ lat: a[1], lng: a[0] }, { lat: b[1], lng: b[0] }));
      up.push(up[k - 1] + Math.max(0, (b[2] ?? 0) - (a[2] ?? 0)));
    }
    const scale = up[up.length - 1] ? r.asc / up[up.length - 1] : 1;
    st.running = { r, cum, up, scale, idx: 0, off: 0 };
    document.body.classList.add('running'); $('run').hidden = false; $('runAlert').hidden = true;
    $('runMsg').textContent = 'Recherche du GPS…';
    setTimeout(() => map.invalidateSize(), 50);
    keepAwake();
    watchId = navigator.geolocation.watchPosition(onPos, err => { $('runMsg').textContent = 'GPS indisponible : ' + (err.code === 1 ? 'autorise la localisation pour ce site.' : 'signal perdu, on réessaie.'); }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
  }
  function onPos(pos) {
    const R = st.running; if (!R) return;
    const here = { lat: pos.coords.latitude, lng: pos.coords.longitude }, c = R.r.coords;
    if (!me) me = L.marker(here, { icon: L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [20, 20], iconAnchor: [10, 10] }), keyboard: false }).addTo(map);
    me.setLatLng(here);
    map.setView(here, Math.max(map.getZoom(), 16), { animate: false });
    // recherche du point le plus proche, vers l'avant, pour gérer les passages répétés
    // on prend le premier passage proche vers l'avant (pas un passage ultérieur au même endroit,
    // ce qui compte pour les répétitions de côte)
    const tol = Math.max(40, Math.min(80, pos.coords.accuracy || 40));
    const dist = k => E.hav(here, { lat: c[k][1], lng: c[k][0] });
    const from = R.idx, to = Math.min(c.length, R.idx + 600);
    let best = -1, bd = Infinity;
    for (let k = from; k < to; k++) {
      const d = dist(k);
      if (d < bd) { bd = d; if (d < tol) best = k; }
      if (best >= 0 && d > bd + tol) break; // on s'éloigne à nouveau : premier passage trouvé
    }
    if (best < 0) { R.off++; } else { R.off = 0; R.idx = Math.max(R.idx, best); }
    const offRoute = R.off >= 2;
    if (offRoute && $('runAlert').hidden) { try { navigator.vibrate?.([300, 150, 300]); } catch (e) { /* vibration non supportée */ } }
    $('runAlert').hidden = !offRoute;
    if (offRoute) $('runAlert').textContent = `Tu t'écartes du parcours (${Math.round(bd)} m)`;
    const total = R.cum[R.cum.length - 1];
    $('runDone').textContent = km(R.cum[R.idx]);
    $('runLeft').textContent = km(Math.max(0, total - R.cum[R.idx]));
    $('runUp').textContent = Math.round((R.up[R.up.length - 1] - R.up[R.idx]) * R.scale);
    $('runMsg').textContent = `Précision GPS ± ${Math.round(pos.coords.accuracy || 0)} m`;
  }
  $('runStop').onclick = () => {
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null; st.running = null;
    try { wakeLock?.release(); } catch (e) { /* déjà libéré */ }
    if (me) { map.removeLayer(me); me = null; }
    document.body.classList.remove('running'); $('run').hidden = true;
    setTimeout(() => { map.invalidateSize(); render(); }, 50);
  };

  // ---------- réglages ----------
  function setMode(m) {
    document.querySelector(`input[name=mode][value=${m}]`).checked = true;
    syncMode();
  }
  function syncMode() {
    const hills = mode() === 'hills';
    $('hillsHint').hidden = !hills; $('pinRow').hidden = hills; $('blockL').hidden = hills;
    if (hills && st.pinMode) $('pinBtn').click();
  }
  document.querySelectorAll('input[name=mode]').forEach(r => r.addEventListener('change', syncMode));
  $('prio').addEventListener('input', () => { $('prioV').textContent = $('prio').value + ' %'; });
  $('dist').addEventListener('change', () => { if (st.start) loadTerrain().catch(() => {}); });

  const o = store.get('opts');
  if (o) {
    $('dist').value = o.dist; $('dplus').value = o.dplus; $('terrain').value = o.terrain || 'mixed';
    $('tol').value = o.tol || '1'; $('prio').value = o.prio ?? 70; $('prioV').textContent = $('prio').value + ' %';
    if (o.mode) setMode(o.mode);
    if (o.block === false) $('block').checked = false;
  }
  st.pins = store.get('pins') || []; drawPins(); syncMode();
  const s = store.get('start');
  if (s) { map.setView([s.lat, s.lng], 14); setStart(L.latLng(s.lat, s.lng), s.label); }
})();
