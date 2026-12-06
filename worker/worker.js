/**
 * InVettura — Cloudflare Worker
 * Serve l'app e fa da "ponte" verso i dati aperti di Roma Servizi per la Mobilità.
 * Sorgente del ponte. L'app (cartella app/) viene inserita qui da build.mjs al posto di __FILES__.
 * Il file pronto da pubblicare e' dist/worker.js.
 */

const FEEDS = {
  vehicles: 'https://romamobilita.it/sites/default/files/rome_rtgtfs_vehicle_positions_feed.pb',
  trips: 'https://romamobilita.it/sites/default/files/rome_rtgtfs_trip_updates_feed.pb',
  alerts: 'https://romamobilita.it/sites/default/files/rome_rtgtfs_service_alerts_feed.pb',
};
const GTFS_ZIP = 'https://romamobilita.it/sites/default/files/rome_static_gtfs.zip';
const RT_CACHE_SECONDS = 15;
const STORICO_ORE = 48;

// Calcolo percorso (bus, metro, tram, treni Trenitalia, Cotral): Transitous, servizio comunitario gratuito (MOTIS)
// Regole d'uso: https://transitous.org/api/  — identificazione obbligatoria, uso leggero (< 720 calcoli al giorno)
const TRANSITOUS = 'https://api.transitous.org';
const TRANSITOUS_UA = 'InVettura/1.1 (progetto personale non commerciale; https://invettura.fili979.workers.dev)';
const PLAN_MAX_GIORNO = 600;          // tetto prudente sotto la soglia indicata da Transitous
const PLAN_CACHE_SECONDS = 60;
const GEOCODE_CACHE_SECONDS = 86400;
const MODI_OK = new Set(['TRANSIT', 'BUS', 'COACH', 'TRAM', 'SUBWAY', 'FERRY', 'FUNICULAR', 'AERIAL_LIFT', 'RAIL', 'HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL', 'REGIONAL_RAIL', 'SUBURBAN', 'OTHER']);

const FILES = __FILES__;

export default {
  // ogni 3 minuti (Cron Trigger): fotografia delle vetture in servizio, conservata 48 ore
  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS snap (ts INTEGER PRIMARY KEY, data TEXT NOT NULL)').run();
    const r = await fetch(FEEDS.vehicles, { headers: { 'User-Agent': 'InVettura/1.0' } });
    if (!r.ok) return;
    const rows = vehicleRows(new Uint8Array(await r.arrayBuffer()));
    const ts = Math.floor(Date.now() / 1000);
    await env.DB.batch([
      env.DB.prepare('INSERT OR REPLACE INTO snap (ts, data) VALUES (?, ?)').bind(ts, JSON.stringify(rows)),
      env.DB.prepare('DELETE FROM snap WHERE ts < ?').bind(ts - STORICO_ORE * 3600),
    ]);
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { headers: cors() });

    // --- tempo reale ---
    if (path.startsWith('/api/rt/')) {
      const name = path.slice(8);
      const src = FEEDS[name];
      if (!src) return new Response('not found', { status: 404 });
      return rt(src, ctx);
    }

    // --- storico corse (ultime 48 ore), registrato ogni 3 minuti ---
    if (path === '/api/storico') {
      if (!env.DB) return json({ error: 'storico non configurato: manca il database D1 collegato come DB' }, 503);
      const now = Math.floor(Date.now() / 1000);
      const from = Math.max(now - STORICO_ORE * 3600, parseInt(url.searchParams.get('from') || '0', 10) || now - 3600);
      const to = Math.min(now, parseInt(url.searchParams.get('to') || String(now), 10) || now);
      if (to - from > 8 * 3600) return json({ error: 'intervallo troppo lungo (max 8 ore)' }, 400);
      const r = await env.DB.prepare('SELECT ts, data FROM snap WHERE ts BETWEEN ? AND ? ORDER BY ts').bind(from, to).all();
      const first = await env.DB.prepare('SELECT MIN(ts) AS t FROM snap').first();
      // niente JSON.parse: i dati sono gia' JSON, li concateno (poca CPU)
      const body = '{"since":' + (first?.t || 'null') + ',"snaps":[' + (r.results || []).map(x => '[' + x.ts + ',' + x.data + ']').join(',') + ']}';
      return new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors() } });
    }

    // --- calcolo percorso e ricerca luoghi (ponte verso Transitous) ---
    if (path === '/api/plan') return plan(url, env, ctx);
    if (path === '/api/geocode') return geocode(url, ctx);

    // --- archivio GTFS statico (con richieste parziali "Range") ---
    if (path === '/api/gtfs') {
      const headers = { 'User-Agent': 'InVettura/1.0' };
      const range = request.headers.get('Range');
      if (range) headers.Range = range;
      const r = await fetch(GTFS_ZIP, { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers, cf: { cacheTtl: 3600, cacheEverything: true } });
      const h = new Headers();
      for (const k of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified']) {
        const v = r.headers.get(k); if (v) h.set(k, v);
      }
      for (const [k, v] of Object.entries(cors())) h.set(k, v);
      h.set('Cache-Control', 'no-store');
      return new Response(r.body, { status: r.status, headers: h });
    }

    // --- file dell'app ---
    const f = FILES[path === '/' ? '/index.html' : path];
    if (f) {
      const body = f.b64 ? Uint8Array.from(atob(f.body), c => c.charCodeAt(0)) : f.body;
      return new Response(body, { headers: { 'Content-Type': f.type, 'Cache-Control': f.cache || 'no-cache' } });
    }
    return new Response('Pagina non trovata', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  },
};

async function rt(src, ctx) {
  const cache = caches.default;
  const key = new Request(src + '?iv');
  let res = await cache.match(key);
  if (!res) {
    const up = await fetch(src, { headers: { 'User-Agent': 'InVettura/1.0' } });
    if (!up.ok) return new Response('Feed non disponibile (' + up.status + ')', { status: 502, headers: cors() });
    const buf = await up.arrayBuffer();
    res = new Response(buf, { headers: { 'Content-Type': 'application/x-protobuf', 'Cache-Control': 'public, max-age=' + RT_CACHE_SECONDS } });
    ctx.waitUntil(cache.put(key, res.clone()));
  }
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(cors())) h.set(k, v);
  h.set('Cache-Control', 'no-store');
  return new Response(res.body, { headers: h });
}

function cors() {
  return { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Expose-Headers': 'Content-Range, Content-Length, ETag, Last-Modified' };
}

function json(obj, status = 200) { return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors() } }); }

// ---------------- Calcolo percorso (Transitous / MOTIS) ----------------
const coordOk = s => /^-?\d{1,2}(\.\d+)?,-?\d{1,3}(\.\d+)?$/.test(s || '');
const coordRound = s => s.split(',').map(x => (+x).toFixed(5)).join(',');

// conta i calcoli del giorno nel database D1 (se c'e'): sopra il tetto il ponte si ferma fino a domani
async function contaPlan(env) {
  if (!env.DB) return true;
  const giorno = new Date().toISOString().slice(0, 10);
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS uso (giorno TEXT PRIMARY KEY, n INTEGER NOT NULL)').run();
    const r = await env.DB.prepare('INSERT INTO uso (giorno, n) VALUES (?, 1) ON CONFLICT(giorno) DO UPDATE SET n = n + 1 RETURNING n').bind(giorno).first();
    return (r?.n || 0) <= PLAN_MAX_GIORNO;
  } catch (e) { return true; } // se il contatore non funziona non blocco il servizio
}

async function viaTransitous(apiPath, params, ctx, ttl, onMiss) {
  const target = TRANSITOUS + apiPath + '?' + params.toString();
  const cache = caches.default;
  const key = new Request(target);
  let res = await cache.match(key);
  if (!res) {
    if (onMiss && !(await onMiss())) return json({ error: 'Raggiunto il limite giornaliero di calcoli percorso. Riprova domani.' }, 429);
    let up;
    try {
      up = await fetch(target, { headers: { 'User-Agent': TRANSITOUS_UA, 'Accept': 'application/json' }, signal: AbortSignal.timeout(25000) });
    } catch (e) {
      return json({ error: 'Il servizio di calcolo percorsi non risponde. Riprova tra poco.' }, 504);
    }
    if (up.status === 429) return json({ error: 'Troppe richieste al servizio di calcolo percorsi: riprova tra qualche minuto.' }, 429);
    if (!up.ok) {
      const t = (await up.text().catch(() => '')).slice(0, 200);
      return json({ error: 'Calcolo non riuscito (' + up.status + ')' + (t ? ': ' + t : '') }, 502);
    }
    res = new Response(await up.arrayBuffer(), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + ttl } });
    ctx.waitUntil(cache.put(key, res.clone()));
  }
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(cors())) h.set(k, v);
  h.set('Cache-Control', 'no-store');
  return new Response(res.body, { headers: h });
}

async function plan(url, env, ctx) {
  const q = url.searchParams;
  const from = q.get('from'), to = q.get('to');
  if (!coordOk(from) || !coordOk(to)) return json({ error: 'Partenza o arrivo non validi.' }, 400);
  const p = new URLSearchParams();
  p.set('fromPlace', coordRound(from));
  p.set('toPlace', coordRound(to));
  const time = q.get('time');
  if (time) {
    if (isNaN(Date.parse(time))) return json({ error: 'Orario non valido.' }, 400);
    p.set('time', new Date(time).toISOString());
  }
  if (q.get('arriveBy') === '1') p.set('arriveBy', 'true');
  const modes = (q.get('modes') || '').split(',').filter(m => MODI_OK.has(m));
  if (modes.length) p.set('transitModes', modes.join(','));
  if (q.get('acc') === '1') { p.set('pedestrianProfile', 'WHEELCHAIR'); p.set('useRoutedTransfers', 'true'); } // percorsi senza scale
  const cursor = q.get('cursor');
  if (cursor && cursor.length < 1000) p.set('pageCursor', cursor);
  p.set('numItineraries', '5');
  p.set('language', 'it');
  return viaTransitous('/api/v5/plan', p, ctx, PLAN_CACHE_SECONDS, () => contaPlan(env));
}

async function geocode(url, ctx) {
  const text = (url.searchParams.get('text') || '').trim();
  if (text.length < 2 || text.length > 120) return json([], 200);
  const p = new URLSearchParams();
  p.set('text', text);
  p.set('language', 'it');
  p.set('numResults', '8');
  const near = url.searchParams.get('near');
  p.set('place', coordOk(near) ? near.split(',').map(x => (+x).toFixed(2)).join(',') : '41.90,12.50'); // preferisce i risultati vicini (Roma)
  p.set('placeBias', '4');
  return viaTransitous('/api/v1/geocode', p, ctx, GEOCODE_CACHE_SECONDS);
}

// Lettore minimo del feed posizioni (GTFS-Realtime): [trip_id, vettura, sequenza fermata, fermata, timestamp]
function vehicleRows(b) {
  let p = 0;
  const td = new TextDecoder();
  const varint = () => { let r = 0, m = 1, x; do { x = b[p++]; r += (x & 0x7f) * m; m *= 128; } while (x & 0x80); return r; };
  const skip = w => { if (w === 0) varint(); else if (w === 1) p += 8; else if (w === 2) { const n = varint(); p += n; } else if (w === 5) p += 4; else throw new Error('wire ' + w); };
  const str = () => { const n = varint(); const s = td.decode(b.subarray(p, p + n)); p += n; return s; };
  const key = () => { const k = varint(); return [Math.floor(k / 8), k & 7]; };
  const out = [];
  while (p < b.length) {
    const [f, w] = key();
    if (f !== 2 || w !== 2) { skip(w); continue; }               // FeedMessage.entity
    const entEnd = p + varint();
    while (p < entEnd) {
      const [f2, w2] = key();
      if (f2 !== 4 || w2 !== 2) { skip(w2); continue; }          // FeedEntity.vehicle
      const vEnd = p + varint();
      let trip = '', veh = '', seq = 0, stop = '', ts = 0;
      while (p < vEnd) {
        const [f3, w3] = key();
        if (f3 === 1 && w3 === 2) {                               // trip
          const tEnd = p + varint();
          while (p < tEnd) { const [f4, w4] = key(); if (f4 === 1 && w4 === 2) trip = str(); else skip(w4); }
        } else if (f3 === 8 && w3 === 2) {                        // vehicle descriptor
          const dEnd = p + varint(); let id = '', label = '';
          while (p < dEnd) { const [f4, w4] = key(); if (f4 === 1 && w4 === 2) id = str(); else if (f4 === 2 && w4 === 2) label = str(); else skip(w4); }
          veh = label || id;
        } else if (f3 === 3 && w3 === 0) seq = varint();          // current_stop_sequence
        else if (f3 === 7 && w3 === 2) stop = str();              // stop_id
        else if (f3 === 5 && w3 === 0) ts = varint();             // timestamp
        else skip(w3);
      }
      if (trip) out.push([trip, veh, seq, stop, ts]);
    }
  }
  return out;
}
