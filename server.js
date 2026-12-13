// Optional zero-dependency Node.js backend for OAW (if Node.js is installed).
// If Node.js is not installed, start-oaw.bat uses the compiled C# server (oaw-server.exe).
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = Number(process.env.PORT) || 8080;
const PUBLIC_DIR = path.join(__dirname, 'public');

const HELI_TYPES = [
  'R22','R44','R66','EC20','EC30','EC35','EC45','EC55','EC75','EC25',
  'H125','H130','H135','H145','H160','H175','H225','B06','B206','B407',
  'B412','B429','B505','S76','S92','S70','UH60','UH1','AW109','A109',
  'A119','AW139','A139','AW169','A169','AW189','AS50','AS55','AS65',
  'AS32','MD50','MD52','MD60','BK17','MI8','MI17','CH47','NH90','V22',
  'KMAX','EXPL','B47G','H500','H60','S61','S64','EC65','AS35','EN48',
  'CABR','G2CA'
];
const HELI_SET = new Set(HELI_TYPES);

const caches = {
  opensky: { items: [], fetchedAt: 0, backoffUntil: 0, rateLimited: false, fetching: false },
  heli: { items: [], fetchedAt: 0, fetching: false },
  mil: { items: [], fetchedAt: 0, fetching: false },
  local: new Map(),
  detail: new Map()
};
const trails = new Map();
const lastSeen = new Map();

function fetchJson(url, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'OAW-OpenAirspaceWatch/1.0', 'Accept-Encoding': 'gzip,deflate' },
      timeout: timeoutMs
    }, (res) => {
      if (res.statusCode === 429) return resolve({ __status: 429 });
      if (res.statusCode < 200 || res.statusCode >= 300) return resolve(null);

      let stream = res;
      const enc = (res.headers['content-encoding'] || '').toLowerCase();
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());

      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          resolve(null);
        }
      });
      stream.on('error', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function recordTrail(ac, nowMs) {
  lastSeen.set(ac.icao, nowMs);
  let tr = trails.get(ac.icao);
  if (!tr) { tr = []; trails.set(ac.icao, tr); }
  const prev = tr[tr.length - 1];
  if (!prev || Math.abs(prev[0] - ac.lat) >= 0.0005 || Math.abs(prev[1] - ac.lon) >= 0.0005) {
    tr.push([ac.lat, ac.lon, ac.alt]);
    if (tr.length > 24) tr.shift();
  }
}

async function refreshOpenSky() {
  const c = caches.opensky;
  const now = Date.now();
  if (c.fetching || now < c.backoffUntil || now - c.fetchedAt < 12000) return;
  c.fetching = true;
  try {
    const data = await fetchJson('https://opensky-network.org/api/states/all?extended=1');
    if (data && data.__status === 429) {
      c.rateLimited = true;
      c.backoffUntil = Date.now() + 45000;
      return;
    }
    if (!data || !Array.isArray(data.states)) {
      c.backoffUntil = Date.now() + 15000;
      return;
    }
    const nowMs = Date.now();
    const out = [];
    for (const s of data.states) {
      const lon = s[5], lat = s[6];
      if (lat == null || lon == null) continue;
      const icao = String(s[0] || '').trim().toLowerCase();
      if (!icao) continue;
      const altM = s[7] != null ? s[7] : (s[13] != null ? s[13] : 0);
      const catNum = Number(s[17] || 0);
      const ac = {
        icao,
        callsign: String(s[1] || '').trim().toUpperCase(),
        lat: Number(lat.toFixed(5)),
        lon: Number(lon.toFixed(5)),
        alt: Math.round(altM * 3.28084),
        gs: s[9] != null ? Math.round(s[9] * 1.94384) : 0,
        track: s[10] != null ? Number(s[10].toFixed(1)) : 0,
        vr: s[11] != null ? Math.round(s[11] * 196.85) : 0,
        onGround: Boolean(s[8]),
        kind: catNum === 8 ? 'heli' : 'plane',
        cat: catNum > 0 ? 'OS' + catNum : '',
        type: '',
        reg: '',
        country: String(s[2] || '').trim(),
        squawk: String(s[14] || '').trim(),
        mil: false
      };
      out.push(ac);
      recordTrail(ac, nowMs);
    }
    c.items = out;
    c.fetchedAt = Date.now();
    c.rateLimited = false;
  } finally {
    c.fetching = false;
  }
}

function parseAdsbLol(data, forceHeli, forceMil) {
  if (!data || !Array.isArray(data.ac)) return null;
  const nowMs = Date.now();
  const out = [];
  for (const d of data.ac) {
    if (d.lat == null || d.lon == null || !d.hex) continue;
    const icao = String(d.hex).toLowerCase();
    const type = String(d.t || '').toUpperCase();
    const cat = String(d.category || '').toUpperCase();
    const onGround = d.alt_baro === 'ground';
    const alt = onGround ? 0 : Math.round(Number(d.alt_baro ?? d.alt_geom ?? 0));
    const isMil = forceMil || ((Number(d.dbFlags || 0) & 1) === 1);
    const isHeli = forceHeli || cat === 'A7' || (type && HELI_SET.has(type));
    const ac = {
      icao,
      callsign: String(d.flight || '').trim().toUpperCase(),
      lat: Number(d.lat.toFixed(5)),
      lon: Number(d.lon.toFixed(5)),
      alt,
      gs: d.gs != null ? Math.round(d.gs) : 0,
      track: d.track != null ? Number(d.track.toFixed(1)) : Number((d.true_heading || 0).toFixed(1)),
      vr: Math.round(Number(d.baro_rate ?? d.geom_rate ?? 0)),
      onGround,
      kind: isHeli ? 'heli' : 'plane',
      cat,
      type,
      reg: String(d.r || '').toUpperCase(),
      country: '',
      squawk: String(d.squawk || ''),
      mil: isMil
    };
    out.push(ac);
    recordTrail(ac, nowMs);
  }
  return out;
}

async function refreshFeeds() {
  const tasks = [refreshOpenSky()];
  const now = Date.now();
  if (!caches.heli.fetching && now - caches.heli.fetchedAt >= 5000) {
    caches.heli.fetching = true;
    tasks.push(
      fetchJson('https://api.adsb.lol/v2/type/' + HELI_TYPES.join(','))
        .then((d) => { const list = parseAdsbLol(d, true, false); if (list) { caches.heli.items = list; caches.heli.fetchedAt = Date.now(); } })
        .finally(() => { caches.heli.fetching = false; })
    );
  }
  if (!caches.mil.fetching && now - caches.mil.fetchedAt >= 8000) {
    caches.mil.fetching = true;
    tasks.push(
      fetchJson('https://api.adsb.lol/v2/mil')
        .then((d) => { const list = parseAdsbLol(d, false, true); if (list) { caches.mil.items = list; caches.mil.fetchedAt = Date.now(); } })
        .finally(() => { caches.mil.fetching = false; })
    );
  }
  await Promise.all(tasks);
}

async function refreshLocal(lat, lon) {
  const rLat = Math.round(lat / 2) * 2;
  const rLon = Math.round(lon / 2) * 2;
  const key = `${rLat},${rLon}`;
  const prev = caches.local.get(key);
  if (prev && Date.now() - prev.fetchedAt < 3000) return key;
  const d = await fetchJson(`https://api.adsb.lol/v2/point/${rLat}/${rLon}/250`);
  const list = parseAdsbLol(d, false, false);
  if (list) caches.local.set(key, { fetchedAt: Date.now(), items: list });
  return key;
}

function sendJson(req, res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  const ae = req.headers['accept-encoding'] || '';
  if (buf.length > 1024 && ae.includes('gzip')) {
    zlib.gzip(buf, (err, gz) => {
      if (err) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(buf);
      }
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' });
      res.end(gz);
    });
  } else {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(buf);
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

setInterval(() => {
  refreshFeeds();
  const cutoff = Date.now() - 300000;
  for (const [k, ts] of lastSeen.entries()) {
    if (ts < cutoff) { lastSeen.delete(k); trails.delete(k); }
  }
}, 5000);
refreshFeeds();

http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  if (u.pathname === '/api/health') {
    return sendJson(req, res, 200, { ok: true, service: 'OAW', time: Date.now() });
  }
  if (u.pathname === '/api/aircraft') {
    await refreshFeeds();
    const qLat = u.searchParams.get('lat');
    const qLon = u.searchParams.get('lon');
    const includeTrails = u.searchParams.get('trails') === '1';
    let rKey = '';
    if (qLat && qLon) rKey = await refreshLocal(Number(qLat), Number(qLon));

    const merged = new Map();
    for (const ac of caches.opensky.items) merged.set(ac.icao, { ...ac });
    const mergeList = (list) => {
      for (const ac of list) {
        const prev = merged.get(ac.icao);
        const copy = { ...ac };
        if (prev) {
          if (!copy.country && prev.country) copy.country = prev.country;
          if (!copy.callsign && prev.callsign) copy.callsign = prev.callsign;
          if (prev.mil) copy.mil = true;
          if (prev.kind === 'heli') copy.kind = 'heli';
        }
        merged.set(copy.icao, copy);
      }
    };
    mergeList(caches.mil.items);
    mergeList(caches.heli.items);
    if (rKey && caches.local.has(rKey)) mergeList(caches.local.get(rKey).items);

    const rows = [];
    let planes = 0, helicopters = 0, military = 0;
    for (const ac of merged.values()) {
      if (ac.kind === 'heli') helicopters++; else planes++;
      if (ac.mil) military++;
      const tr = includeTrails ? trails.get(ac.icao) : null;
      rows.push([
        ac.icao, ac.callsign, ac.lat, ac.lon, ac.alt, ac.gs, ac.track, ac.vr,
        ac.onGround ? 1 : 0, ac.kind === 'heli' ? 'h' : 'p', ac.cat, ac.type,
        ac.reg, ac.country, ac.squawk, ac.mil ? 1 : 0, tr && tr.length > 1 ? tr : null
      ]);
    }
    return sendJson(req, res, 200, {
      time: Date.now(),
      stats: { total: rows.length, planes, helicopters, military, rateLimited: caches.opensky.rateLimited },
      aircraft: rows
    });
  }
  if (u.pathname.startsWith('/api/flight/')) {
    const icao = u.pathname.slice('/api/flight/'.length).trim().toLowerCase();
    const callsign = (u.searchParams.get('callsign') || '').trim().toUpperCase();
    const [trackData, hexData, acDbData, routeData] = await Promise.all([
      fetchJson(`https://opensky-network.org/api/tracks/all?icao24=${encodeURIComponent(icao)}&time=0`),
      fetchJson(`https://api.adsb.lol/v2/hex/${encodeURIComponent(icao)}`),
      fetchJson(`https://api.adsbdb.com/v0/aircraft/${encodeURIComponent(icao)}`),
      callsign ? fetchJson(`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(callsign)}`) : Promise.resolve(null)
    ]);
    const pathPts = [];
    if (trackData && Array.isArray(trackData.path)) {
      for (const pt of trackData.path) {
        if (pt[1] != null && pt[2] != null) {
          pathPts.push([Number(pt[1].toFixed(5)), Number(pt[2].toFixed(5)), pt[3] != null ? Math.round(pt[3] * 3.28084) : 0, pt[0] || 0]);
        }
      }
    }
    const srvTr = trails.get(icao);
    if (srvTr) for (const pt of srvTr) pathPts.push([pt[0], pt[1], pt[2], 0]);
    return sendJson(req, res, 200, {
      icao,
      callsign,
      track: pathPts,
      route: routeData?.response?.flightroute || null,
      aircraft: acDbData?.response?.aircraft || null,
      telemetry: hexData?.ac?.[0] || null
    });
  }

  let rel = u.pathname === '/' ? '/index.html' : u.pathname;
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath)) {
    res.writeHead(404);
    return res.end('Not Found');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}).listen(PORT, () => console.log(`OAW Node.js server listening on http://localhost:${PORT}`));
