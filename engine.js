// Moteur de calcul : relief, détection de montées, géométrie des boucles, notation.
// Pur JavaScript, sans dépendance : utilisable dans le navigateur et dans Node (tests).
(function (root) {
  'use strict';

  const CLIMB_MIN_GAIN = 60;     // m de D+ d'un seul tenant
  const CLIMB_MIN_GRADE = 0.06;  // pente moyenne minimale
  const REPEAT_MIN_GAIN = 40;    // une montée plus courte compte si elle est répétée (bloc d'effort)
  const R_E = 6371000;
  const rad = d => d * Math.PI / 180;

  // ---------- géo ----------
  function hav(a, b) { // a, b : {lat, lng}
    const dLa = rad(b.lat - a.lat), dLo = rad(b.lng - a.lng);
    const h = Math.sin(dLa / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLo / 2) ** 2;
    return 2 * R_E * Math.asin(Math.sqrt(h));
  }
  function offset(p, dx, dy) {
    return { lat: p.lat + dy / 111320, lng: p.lng + dx / (111320 * Math.cos(rad(p.lat))) };
  }
  function bearing(a, b) {
    const dx = (b.lng - a.lng) * 111320 * Math.cos(rad(a.lat)), dy = (b.lat - a.lat) * 111320;
    return Math.atan2(dy, dx);
  }

  // ---------- modèle numérique de terrain (tuiles « terrarium ») ----------
  // dem = {z, ox, oy, w, h, data: Float32Array}  ox/oy : pixel global du coin haut-gauche
  function lngLatToPx(z, lat, lng) {
    const n = 256 * 2 ** z;
    return {
      x: (lng + 180) / 360 * n,
      y: (1 - Math.asinh(Math.tan(rad(lat))) / Math.PI) / 2 * n,
    };
  }
  function pxToLngLat(z, x, y) {
    const n = 256 * 2 ** z;
    return { lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI, lng: x / n * 360 - 180 };
  }
  function tilesFor(z, center, radiusM) {
    const ne = offset(center, radiusM, radiusM), sw = offset(center, -radiusM, -radiusM);
    const a = lngLatToPx(z, ne.lat, sw.lng), b = lngLatToPx(z, sw.lat, ne.lng);
    const tx0 = Math.floor(a.x / 256), ty0 = Math.floor(a.y / 256), tx1 = Math.floor(b.x / 256), ty1 = Math.floor(b.y / 256);
    const list = [];
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) list.push({ tx, ty });
    return { z, tx0, ty0, cols: tx1 - tx0 + 1, rows: ty1 - ty0 + 1, list };
  }
  function elevAt(dem, p) {
    const q = lngLatToPx(dem.z, p.lat, p.lng);
    let x = q.x - dem.ox, y = q.y - dem.oy;
    if (x < 0 || y < 0 || x > dem.w - 2 || y > dem.h - 2) return NaN;
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, d = dem.data, w = dem.w;
    const i = y0 * w + x0;
    return d[i] * (1 - fx) * (1 - fy) + d[i + 1] * fx * (1 - fy) + d[i + w] * (1 - fx) * fy + d[i + w + 1] * fx * fy;
  }

  // Repère les montées potentielles autour du départ : paires (bas, haut) assez raides,
  // en ligne droite sur le terrain. La route réelle sera validée ensuite par le routage.
  function findClimbs(dem, start, radiusM, opts = {}) {
    const step = opts.step || 60, minGain = opts.minGain || REPEAT_MIN_GAIN;
    const minGrade = opts.minGrade || 0.07, maxLen = opts.maxLen || 1600, minLen = 250;
    const dirs = 16, found = [];
    for (let dy = -radiusM; dy <= radiusM; dy += step) {
      for (let dx = -radiusM; dx <= radiusM; dx += step) {
        if (dx * dx + dy * dy > radiusM * radiusM) continue;
        const b = offset(start, dx, dy), eb = elevAt(dem, b);
        if (isNaN(eb)) continue;
        let best = null;
        for (let k = 0; k < dirs; k++) {
          const th = k * 2 * Math.PI / dirs, ux = Math.cos(th), uy = Math.sin(th);
          let prev = eb;
          for (let d = 100; d <= maxLen; d += 100) {
            const t = offset(b, ux * d, uy * d), et = elevAt(dem, t);
            if (isNaN(et)) break;
            if (et < prev - 15) break; // la pente doit monter de façon continue
            prev = Math.max(prev, et);
            const gain = et - eb;
            if (d >= minLen && gain >= minGain && gain / d >= minGrade) {
              const s = gain * Math.min(1, gain / d / 0.1);
              if (!best || s > best.s) best = { b, t, gain, len: d, grade: gain / d, s };
            }
          }
        }
        if (best) found.push(best);
      }
    }
    // suppression des doublons : une seule paire par zone
    found.sort((p, q) => q.s - p.s);
    const kept = [];
    for (const c of found) {
      const mid = { lat: (c.b.lat + c.t.lat) / 2, lng: (c.b.lng + c.t.lng) / 2 };
      if (kept.every(k => hav(k.mid, mid) > 700 && hav(k.t, c.t) > 500 && hav(k.b, c.b) > 500)) {
        c.mid = mid; c.fromStart = hav(start, mid); kept.push(c);
      }
      if (kept.length >= (opts.max || 18)) break;
    }
    return kept;
  }

  // ---------- analyse d'un tracé ----------
  // coords : [[lng, lat, ele], ...]
  function profileOf(coords) {
    const prof = [[0, coords[0][2]]];
    let cum = 0;
    for (let i = 1; i < coords.length; i++) {
      cum += hav({ lat: coords[i - 1][1], lng: coords[i - 1][0] }, { lat: coords[i][1], lng: coords[i][0] });
      prof.push([cum, coords[i][2]]);
    }
    return prof;
  }
  function resample(prof, step) {
    const out = [], L = prof[prof.length - 1][0];
    let j = 0;
    for (let d = 0; d <= L; d += step) {
      while (j < prof.length - 2 && prof[j + 1][0] < d) j++;
      const a = prof[j], b = prof[j + 1] || a, span = b[0] - a[0];
      const f = span > 0 ? (d - a[0]) / span : 0;
      out.push([d, a[1] + (b[1] - a[1]) * Math.min(1, Math.max(0, f))]);
    }
    return out;
  }
  function smooth(arr, k) {
    return arr.map((p, i) => {
      let s = 0, n = 0;
      for (let j = Math.max(0, i - k); j <= Math.min(arr.length - 1, i + k); j++) { s += arr[j][1]; n++; }
      return [p[0], s / n];
    });
  }
  // Découpe le profil en montées : d'un creux à un sommet, tant que la descente
  // intermédiaire reste sous 10 m. Ne garde que les vraies montées.
  function detectClimbs(prof, opts = {}) {
    const minGain = opts.minGain || CLIMB_MIN_GAIN, minGrade = opts.minGrade || CLIMB_MIN_GRADE, tol = opts.tol || 15;
    if (prof.length < 2) return { climbs: [], useful: 0, total: 0 };
    const p = smooth(resample(prof, 20), 1);
    const climbs = [];
    let total = 0;
    for (let i = 1; i < p.length; i++) total += Math.max(0, p[i][1] - p[i - 1][1]);
    let lo = 0, hi = 0, a2 = 0;
    for (let i = 1; i < p.length; i++) {
      const e = p[i][1];
      if (e > p[hi][1]) hi = i;
      else if (p[hi][1] - e > tol) { push(lo, hi); lo = hi = i; } // fin d'une montée
      else if (e < p[lo][1]) lo = hi = i;                         // nouveau point bas
    }
    push(lo, hi);
    function push(a, b) {
      if (b <= a) return;
      // le vrai pied de la montée : dernier point encore au niveau du creux (ignore le faux plat)
      for (let k = a; k < b; k++) if (p[k][1] <= p[a][1] + 3) a2 = k;
      a = Math.max(a, a2);
      const gain = p[b][1] - p[a][1], len = p[b][0] - p[a][0];
      if (gain >= minGain && len > 0 && gain / len >= minGrade) climbs.push({ from: p[a][0], to: p[b][0], gain, len, grade: gain / len });
    }
    return { climbs, useful: climbs.reduce((s, c) => s + c.gain, 0), total };
  }
  // Analyse complète : D+ utile = montées de 60 m et plus, plus les montées plus courtes
  // (40 m et plus) répétées au moins 3 fois au même endroit (bloc d'effort).
  function analyse(coords, trackLen, filteredAscend) {
    const prof = profileOf(coords);
    const len = trackLen || prof[prof.length - 1][0];
    const raw = detectClimbs(prof, { minGain: REPEAT_MIN_GAIN - 5 });
    let j = 0;
    for (const c of raw.climbs) { // position du pied de chaque montée
      while (j < prof.length - 1 && prof[j][0] < c.from) j++;
      c.at = { lat: coords[j][1], lng: coords[j][0] };
    }
    const groups = [];
    for (const c of raw.climbs) {
      const g = groups.find(g => hav(g[0].at, c.at) < 150 && Math.abs(g[0].gain - c.gain) < 0.35 * g[0].gain);
      if (g) g.push(c); else groups.push([c]);
    }
    let block = null;
    for (const g of groups) {
      if (g.length >= 3) {
        g.forEach(c => { c.repeat = true; });
        const avg = g.reduce((s, c) => s + c.gain, 0) / g.length;
        if (!block || g.length * avg > block.reps * block.gain) block = { reps: g.length, gain: avg };
      }
    }
    const climbs = raw.climbs.filter(c => c.gain >= CLIMB_MIN_GAIN || c.repeat);
    const asc = Number.isFinite(filteredAscend) && filteredAscend > 0 ? filteredAscend : raw.total;
    return { coords, len, asc, useful: climbs.reduce((s, c) => s + c.gain, 0), climbs, block, prof };
  }

  // ---------- géométrie des boucles ----------
  function ellipsePerim(a, b) { const h = ((a - b) / (a + b)) ** 2; return Math.PI * (a + b) * (1 + 3 * h / (10 + Math.sqrt(4 - 3 * h))); }
  function loopPoints(p, R, theta, aspect, n) {
    const ux = Math.cos(theta), uy = Math.sin(theta), vx = -uy, vy = ux, b = R * aspect, pts = [];
    for (let j = 1; j <= n; j++) {
      const phi = Math.PI + j * 2 * Math.PI / (n + 1);
      const ex = R + R * Math.cos(phi), ey = b * Math.sin(phi);
      pts.push(offset(p, ex * ux + ey * vx, ex * uy + ey * vy));
    }
    return pts;
  }
  // Ordonne des montées autour du départ pour former une boucle, en passant toujours bas → haut.
  function climbLoopWaypoints(start, climbs) {
    const sorted = climbs.slice().sort((a, b) => bearing(start, a.mid) - bearing(start, b.mid));
    const pts = [];
    for (const c of sorted) pts.push(c.b, c.t);
    return pts;
  }

  // ---------- notation ----------
  // priority : 0 (D+ total suffit) → 1 (seul le D+ en vraies montées compte)
  function score(r, D, H, priority, tolKm) {
    const tol = (tolKm || 1) * 1000;
    const eD = Math.max(0, Math.abs(r.len - D) - tol * 0.5) / D + Math.abs(r.len - D) / D * 0.5;
    const Hn = Math.max(H, 60);
    const eTot = Math.abs(r.asc - H) / Hn;
    const eUse = Math.abs(r.useful - H) / Hn;
    const eH = (1 - priority) * eTot + priority * (0.85 * eUse + 0.15 * eTot);
    return eD * 4 + eH * 1.5;
  }
  function verdict(r, D, H, tolKm) {
    return {
      dOk: Math.abs(r.len - D) <= (tolKm || 1) * 1000,
      hOk: H === 0 ? r.useful < 60 : Math.abs(r.useful - H) <= H * 0.15,
    };
  }

  const api = { CLIMB_MIN_GAIN, CLIMB_MIN_GRADE, REPEAT_MIN_GAIN, hav, offset, bearing, lngLatToPx, pxToLngLat, tilesFor, elevAt, findClimbs, profileOf, detectClimbs, analyse, ellipsePerim, loopPoints, climbLoopWaypoints, score, verdict };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Engine = api;
})(typeof self !== 'undefined' ? self : this);
