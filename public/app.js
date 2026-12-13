(() => {
  'use strict';

  // ---- State ----
  const state = {
    aircraft: new Map(),      // icao -> normalized object
    renderedList: [],         // currently visible screen points for hit-testing
    selectedIcao: null,
    hoveredIcao: null,
    selectedDetail: null,     // { track, route, aircraft, telemetry }
    followSelected: false,
    filterKind: 'all',        // 'all' | 'plane' | 'heli' | 'mil'
    showTrails: true,
    smoothMotion: true,
    showLabels: true,
    metricUnits: false,
    lastPollMs: 0,
    rateLimited: false,
    stats: { total: 0, planes: 0, helicopters: 0, military: 0 }
  };

  // ---- DOM Elements ----
  const el = {
    statTotal: document.getElementById('statTotal'),
    statPlanes: document.getElementById('statPlanes'),
    statHelis: document.getElementById('statHelis'),
    statVisible: document.getElementById('statVisible'),
    liveBadge: document.getElementById('liveBadge'),
    liveText: document.getElementById('liveText'),
    feedStatus: document.getElementById('feedStatus'),
    searchInput: document.getElementById('searchInput'),
    searchClear: document.getElementById('searchClear'),
    searchResults: document.getElementById('searchResults'),
    hoverTooltip: document.getElementById('hoverTooltip'),
    flightDrawer: document.getElementById('flightDrawer'),
    btnCloseDrawer: document.getElementById('btnCloseDrawer'),
    btnFollow: document.getElementById('btnFollow'),
    dKindBadge: document.getElementById('dKindBadge'),
    dMilBadge: document.getElementById('dMilBadge'),
    dTypeBadge: document.getElementById('dTypeBadge'),
    dCallsign: document.getElementById('dCallsign'),
    dSubtitle: document.getElementById('dSubtitle'),
    dOrigCode: document.getElementById('dOrigCode'),
    dOrigCity: document.getElementById('dOrigCity'),
    dDestCode: document.getElementById('dDestCode'),
    dDestCity: document.getElementById('dDestCity'),
    dAirline: document.getElementById('dAirline'),
    dRouteFill: document.getElementById('dRouteFill'),
    dRouteDot: document.getElementById('dRouteDot'),
    dDistFlown: document.getElementById('dDistFlown'),
    dDistRemain: document.getElementById('dDistRemain'),
    dAirportNames: document.getElementById('dAirportNames'),
    dAlt: document.getElementById('dAlt'),
    dSpeed: document.getElementById('dSpeed'),
    dVr: document.getElementById('dVr'),
    dHeading: document.getElementById('dHeading'),
    dReg: document.getElementById('dReg'),
    dIcao: document.getElementById('dIcao'),
    dSquawk: document.getElementById('dSquawk'),
    dCountry: document.getElementById('dCountry'),
    dCoords: document.getElementById('dCoords'),
    dExtraRow: document.getElementById('dExtraRow'),
    dOperator: document.getElementById('dOperator'),
    dTrackCount: document.getElementById('dTrackCount'),
    toggleTrails: document.getElementById('toggleTrails'),
    toggleSmooth: document.getElementById('toggleSmooth'),
    toggleLabels: document.getElementById('toggleLabels'),
    toggleMetric: document.getElementById('toggleMetric')
  };

  // ---- Map Setup ----
  const map = L.map('map', {
    center: [34, 8],
    zoom: 3,
    minZoom: 2,
    maxZoom: 17,
    worldCopyJump: true,
    zoomControl: false,
    preferCanvas: true
  });

  L.control.zoom({ position: 'bottomright' }).addTo(map);

  const tileLayers = {
    dark: L.layerGroup([
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 16,
        attribution: '&copy; Esri, HERE, Garmin | OAW Radar'
      }),
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 16,
        opacity: 0.85
      })
    ]),
    voyager: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 18,
      attribution: '&copy; Esri World Street Map | OAW Radar'
    }),
    satellite: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 18,
      attribution: '&copy; Esri World Imagery | OAW Radar'
    })
  };

  let activeTileLayer = tileLayers.dark.addTo(map);
  const airportLayerGroup = L.layerGroup().addTo(map);

  // Auto-detect API base: same-origin when served by OAW server, or fallback to localhost:8080
  let apiBase = window.location.protocol === 'file:' ? 'http://localhost:8080' : '';

  async function apiFetchJson(path) {
    const bases = apiBase ? [apiBase] : ['', 'http://localhost:8080'];
    let lastErr = null;
    for (const base of bases) {
      try {
        const res = await fetch(base + path);
        if (!res.ok) {
          lastErr = new Error('HTTP ' + res.status);
          continue;
        }
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (!ct.includes('json')) {
          lastErr = new Error('Non-JSON response');
          continue;
        }
        const data = await res.json();
        apiBase = base;
        return data;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('API unreachable');
  }

  // ---- Dedicated High-DPI Radar Canvas Overlay ----
  const RadarCanvasLayer = L.Layer.extend({
    onAdd(m) {
      this._map = m;
      const pane = m.getPane('overlayPane');
      this._canvas = document.createElement('canvas');
      this._canvas.style.position = 'absolute';
      this._canvas.style.top = '0';
      this._canvas.style.left = '0';
      this._canvas.style.pointerEvents = 'none';
      this._canvas.style.zIndex = '450';
      pane.appendChild(this._canvas);
      this._ctx = this._canvas.getContext('2d');
      m.on('move zoom resize viewreset', this._reset, this);
      this._reset();
    },
    onRemove(m) {
      m.off('move zoom resize viewreset', this._reset, this);
      if (this._canvas && this._canvas.parentNode) {
        this._canvas.parentNode.removeChild(this._canvas);
      }
    },
    _reset() {
      const size = this._map.getSize();
      const dpr = window.devicePixelRatio || 1;
      const topLeft = this._map.containerPointToLayerPoint([0, 0]);
      L.DomUtil.setPosition(this._canvas, topLeft);
      this._canvas.style.width = size.x + 'px';
      this._canvas.style.height = size.y + 'px';
      if (this._canvas.width !== Math.floor(size.x * dpr) || this._canvas.height !== Math.floor(size.y * dpr)) {
        this._canvas.width = Math.floor(size.x * dpr);
        this._canvas.height = Math.floor(size.y * dpr);
      }
      this._dpr = dpr;
      this._size = size;
    },
    getContext() {
      return { ctx: this._ctx, dpr: this._dpr || 1, size: this._size || this._map.getSize() };
    }
  });

  const radarLayer = new RadarCanvasLayer().addTo(map);

  // ---- Geo & Format Helpers ----
  const DEG2RAD = Math.PI / 180;
  const RAD2DEG = 180 / Math.PI;
  const EARTH_RADIUS_NM = 3440.065;

  function haversineNm(lat1, lon1, lat2, lon2) {
    const dLat = (lat2 - lat1) * DEG2RAD;
    const dLon = (lon2 - lon1) * DEG2RAD;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function greatCirclePoints(lat1, lon1, lat2, lon2, segments = 48) {
    const phi1 = lat1 * DEG2RAD;
    const lam1 = lon1 * DEG2RAD;
    const phi2 = lat2 * DEG2RAD;
    const lam2 = lon2 * DEG2RAD;

    const d = 2 * Math.asin(Math.sqrt(
      Math.pow(Math.sin((phi2 - phi1) / 2), 2) +
      Math.cos(phi1) * Math.cos(phi2) * Math.pow(Math.sin((lam2 - lam1) / 2), 2)
    ));
    if (d < 1e-6) return [[lat1, lon1], [lat2, lon2]];

    const pts = [];
    for (let i = 0; i <= segments; i++) {
      const f = i / segments;
      const A = Math.sin((1 - f) * d) / Math.sin(d);
      const B = Math.sin(f * d) / Math.sin(d);
      const x = A * Math.cos(phi1) * Math.cos(lam1) + B * Math.cos(phi2) * Math.cos(lam2);
      const y = A * Math.cos(phi1) * Math.sin(lam1) + B * Math.cos(phi2) * Math.sin(lam2);
      const z = A * Math.sin(phi1) + B * Math.sin(phi2);
      const lat = Math.atan2(z, Math.sqrt(x * x + y * y)) * RAD2DEG;
      const lon = Math.atan2(y, x) * RAD2DEG;
      pts.push([lat, lon]);
    }
    return pts;
  }

  function interpolatePos(ac, nowMs) {
    if (!state.smoothMotion || ac.onGround || ac.gs < 5) {
      return [ac.lat, ac.lon];
    }
    const dtSec = Math.min(25, Math.max(0, (nowMs - ac.seenAt) / 1000));
    if (dtSec <= 0.05) return [ac.lat, ac.lon];

    // Speed in knots -> NM/s = gs / 3600 -> degrees lat ~= nm / 60
    const distDeg = (ac.gs * dtSec) / (3600 * 60);
    const rad = ac.track * DEG2RAD;
    const dLat = distDeg * Math.cos(rad);
    const cosLat = Math.max(0.15, Math.cos(ac.lat * DEG2RAD));
    const dLon = (distDeg * Math.sin(rad)) / cosLat;
    let lon = ac.lon + dLon;
    if (lon > 180) lon -= 360;
    if (lon < -180) lon += 360;
    return [Math.max(-85, Math.min(85, ac.lat + dLat)), lon];
  }

  function altColor(altFt, onGround, kind, mil) {
    if (kind === 'heli') return '#f59e0b';
    if (mil) return '#f43f5e';
    if (onGround || altFt <= 100) return '#94a3b8';
    if (altFt < 4000) return '#10b981';
    if (altFt < 12000) return '#06b6d4';
    if (altFt < 24000) return '#38bdf8';
    if (altFt < 34000) return '#818cf8';
    return '#c084fc';
  }

  function fmtAlt(altFt, onGround) {
    if (onGround) return 'On Ground';
    if (state.metricUnits) {
      const m = Math.round(altFt * 0.3048);
      return m.toLocaleString('en-US') + ' m';
    }
    return Math.round(altFt).toLocaleString('en-US') + ' ft';
  }

  function fmtSpeed(kts) {
    if (state.metricUnits) {
      return Math.round(kts * 1.852).toLocaleString('en-US') + ' km/h';
    }
    return Math.round(kts).toLocaleString('en-US') + ' kts';
  }

  function fmtDist(nm) {
    if (state.metricUnits) {
      return Math.round(nm * 1.852).toLocaleString('en-US') + ' km';
    }
    return Math.round(nm).toLocaleString('en-US') + ' nm';
  }

  function matchesFilter(ac) {
    if (state.filterKind === 'plane') return ac.kind !== 'heli';
    if (state.filterKind === 'heli') return ac.kind === 'heli';
    if (state.filterKind === 'mil') return ac.mil;
    return true;
  }

  // ---- Data Polling ----
  let pollTimer = null;

  async function pollAircraft() {
    try {
      const center = map.getCenter();
      const zoom = map.getZoom();
      let url = zoom >= 6 ? '/api/aircraft?trails=1' : '/api/aircraft';
      if (zoom >= 5) {
        url += (url.includes('?') ? '&' : '?') + `lat=${center.lat.toFixed(2)}&lon=${center.lng.toFixed(2)}`;
      }
      const data = await apiFetchJson(url);

      const nowMs = Date.now();
      const seenIcaos = new Set();

      for (const row of data.aircraft || []) {
        // [icao, callsign, lat, lon, alt, gs, track, vr, onGround, kind, cat, type, reg, country, squawk, mil, trail]
        const icao = row[0];
        seenIcaos.add(icao);

        const prev = state.aircraft.get(icao);
        let trail = row[16] || (prev ? prev.trail : []);
        const lat = row[2];
        const lon = row[3];
        const alt = row[4];

        // Maintain client rolling trail if server sent none or short
        if (!row[16] && prev) {
          trail = prev.trail ? prev.trail.slice() : [];
          const last = trail[trail.length - 1];
          if (!last || Math.abs(last[0] - lat) > 0.0004 || Math.abs(last[1] - lon) > 0.0004) {
            trail.push([lat, lon, alt]);
            if (trail.length > 24) trail.shift();
          }
        }

        state.aircraft.set(icao, {
          icao,
          callsign: row[1] || '',
          lat,
          lon,
          alt,
          gs: row[5],
          track: row[6],
          vr: row[7],
          onGround: row[8] === 1,
          kind: row[9] === 'h' ? 'heli' : 'plane',
          cat: row[10] || '',
          type: row[11] || '',
          reg: row[12] || '',
          country: row[13] || '',
          squawk: row[14] || '',
          mil: row[15] === 1,
          trail,
          seenAt: nowMs
        });
      }

      // Remove stale aircraft not in snapshot
      for (const icao of state.aircraft.keys()) {
        if (!seenIcaos.has(icao)) {
          state.aircraft.delete(icao);
        }
      }

      state.stats = data.stats || state.stats;
      state.lastPollMs = nowMs;
      state.rateLimited = Boolean(state.stats.rateLimited);

      updateHudStats();

      // Update selected drawer live telemetry if open
      if (state.selectedIcao) {
        const sel = state.aircraft.get(state.selectedIcao);
        if (sel) {
          updateDrawerLiveTelemetry(sel);
          if (state.followSelected) {
            map.panTo([sel.lat, sel.lon], { animate: true, duration: 0.6 });
          }
        }
      }
    } catch (err) {
      el.feedStatus.textContent = 'Reconnecting to OAW radar server...';
      el.liveBadge.classList.add('warn');
      el.liveText.textContent = 'SYNC';
    }
  }

  function updateHudStats() {
    el.statTotal.textContent = (state.stats.total || state.aircraft.size).toLocaleString('en-US');
    el.statPlanes.textContent = (state.stats.planes || 0).toLocaleString('en-US');
    el.statHelis.textContent = (state.stats.helicopters || 0).toLocaleString('en-US');

    if (state.rateLimited) {
      el.liveBadge.classList.add('warn');
      el.liveText.textContent = 'CACHED';
      el.feedStatus.textContent = `OpenSky cooldown active • Live helis/local active • ${new Date(state.lastPollMs).toLocaleTimeString('en-US')}`;
    } else {
      el.liveBadge.classList.remove('warn');
      el.liveText.textContent = 'LIVE';
      el.feedStatus.textContent = `Global feed synced • ${new Date(state.lastPollMs).toLocaleTimeString('en-US')}`;
    }
  }

  // ---- Selecting Aircraft & Fetching Full Route/Track ----
  let detailPollTimer = null;

  async function selectAircraft(icao) {
    const ac = state.aircraft.get(icao);
    if (!ac) return;

    state.selectedIcao = icao;
    state.selectedDetail = null;
    airportLayerGroup.clearLayers();
    el.flightDrawer.classList.remove('hidden');

    renderDrawerBase(ac);
    await fetchFlightDetail(ac);

    if (detailPollTimer) clearInterval(detailPollTimer);
    detailPollTimer = setInterval(() => {
      const current = state.aircraft.get(state.selectedIcao);
      if (current) fetchFlightDetail(current);
    }, 15000);
  }

  function clearSelection() {
    state.selectedIcao = null;
    state.selectedDetail = null;
    state.followSelected = false;
    el.btnFollow.classList.remove('active');
    el.flightDrawer.classList.add('hidden');
    airportLayerGroup.clearLayers();
    if (detailPollTimer) {
      clearInterval(detailPollTimer);
      detailPollTimer = null;
    }
  }

  function renderDrawerBase(ac) {
    el.dCallsign.textContent = ac.callsign || ac.reg || ac.icao.toUpperCase();
    el.dKindBadge.textContent = ac.kind === 'heli' ? 'HELICOPTER' : 'AIRPLANE';
    el.dKindBadge.className = 'badge ' + (ac.kind === 'heli' ? 'badge-heli' : 'badge-plane');
    el.dMilBadge.classList.toggle('hidden', !ac.mil);

    if (ac.type) {
      el.dTypeBadge.textContent = ac.type;
      el.dTypeBadge.classList.remove('hidden');
    } else {
      el.dTypeBadge.classList.add('hidden');
    }

    el.dSubtitle.textContent = ac.country ? `Registered / Origin: ${ac.country}` : 'Fetching aircraft & route details...';
    el.dOrigCode.textContent = '—';
    el.dOrigCity.textContent = 'Origin';
    el.dDestCode.textContent = '—';
    el.dDestCity.textContent = 'Destination';
    el.dAirline.textContent = 'Checking filed flight route...';
    el.dRouteFill.style.width = '0%';
    el.dRouteDot.style.left = '0%';
    el.dDistFlown.textContent = '—';
    el.dDistRemain.textContent = '—';
    el.dAirportNames.textContent = '';
    el.dExtraRow.style.display = 'none';

    updateDrawerLiveTelemetry(ac);
  }

  function updateDrawerLiveTelemetry(ac) {
    const [lat, lon] = interpolatePos(ac, Date.now());
    el.dAlt.textContent = fmtAlt(ac.alt, ac.onGround);
    el.dSpeed.textContent = fmtSpeed(ac.gs);

    if (ac.vr > 60) {
      el.dVr.textContent = `▲ +${ac.vr.toLocaleString('en-US')} fpm`;
      el.dVr.style.color = '#34d399';
    } else if (ac.vr < -60) {
      el.dVr.textContent = `▼ ${ac.vr.toLocaleString('en-US')} fpm`;
      el.dVr.style.color = '#fbbf24';
    } else {
      el.dVr.textContent = '— 0 fpm';
      el.dVr.style.color = '#f8fafc';
    }

    el.dHeading.textContent = `${Math.round(ac.track)}°`;
    el.dReg.textContent = ac.reg || '—';
    el.dIcao.textContent = ac.icao.toUpperCase();
    el.dSquawk.textContent = ac.squawk || '—';
    el.dCountry.textContent = ac.country || '—';
    el.dCoords.textContent = `${lat.toFixed(4)}°, ${lon.toFixed(4)}°`;
  }

  async function fetchFlightDetail(ac) {
    try {
      const qs = ac.callsign ? `?callsign=${encodeURIComponent(ac.callsign)}` : '';
      const detail = await apiFetchJson(`/api/flight/${encodeURIComponent(ac.icao)}${qs}`);
      if (state.selectedIcao !== ac.icao) return;

      state.selectedDetail = detail;

      // Enrich aircraft info
      const info = detail.aircraft;
      const tele = detail.telemetry;
      if (tele) {
        if (tele.r && !ac.reg) { ac.reg = tele.r; el.dReg.textContent = tele.r; }
        if (tele.t && !ac.type) {
          ac.type = tele.t;
          el.dTypeBadge.textContent = tele.t;
          el.dTypeBadge.classList.remove('hidden');
        }
      }

      if (info) {
        const model = [info.manufacturer, info.type].filter(Boolean).join(' ');
        if (info.registration) el.dReg.textContent = info.registration;
        if (info.icao_type) {
          el.dTypeBadge.textContent = info.icao_type;
          el.dTypeBadge.classList.remove('hidden');
        }
        if (model || info.registered_owner) {
          el.dExtraRow.style.display = 'flex';
          el.dOperator.textContent = [model, info.registered_owner].filter(Boolean).join(' • ');
        }
        if (info.registered_owner_country_name) {
          el.dCountry.textContent = info.registered_owner_country_name;
        }
        if (model) {
          el.dSubtitle.textContent = model;
        }
      }

      // Track points
      const trackPts = detail.track || [];
      el.dTrackCount.textContent = trackPts.length;

      // Route (Origin -> Destination)
      airportLayerGroup.clearLayers();
      const route = detail.route;
      if (route && route.origin && route.destination) {
        const orig = route.origin;
        const dest = route.destination;
        el.dOrigCode.textContent = orig.iata_code || orig.icao_code || 'ORIG';
        el.dOrigCity.textContent = orig.municipality || orig.country_name || '';
        el.dDestCode.textContent = dest.iata_code || dest.icao_code || 'DEST';
        el.dDestCity.textContent = dest.municipality || dest.country_name || '';
        el.dAirline.textContent = (route.airline && route.airline.name) ? route.airline.name : 'Scheduled Flight';

        const totalDist = haversineNm(orig.latitude, orig.longitude, dest.latitude, dest.longitude);
        const flownDist = haversineNm(orig.latitude, orig.longitude, ac.lat, ac.lon);
        const remainDist = haversineNm(ac.lat, ac.lon, dest.latitude, dest.longitude);
        const pct = totalDist > 1 ? Math.max(2, Math.min(98, (flownDist / totalDist) * 100)) : 50;

        el.dRouteFill.style.width = pct.toFixed(1) + '%';
        el.dRouteDot.style.left = pct.toFixed(1) + '%';
        el.dDistFlown.textContent = `${fmtDist(flownDist)} flown`;
        el.dDistRemain.textContent = `${fmtDist(remainDist)} left`;
        el.dAirportNames.textContent = `${orig.name} → ${dest.name}`;

        // Add Airport Pins on Map
        L.marker([orig.latitude, orig.longitude], {
          icon: L.divIcon({
            className: '',
            html: `<div class="airport-pin orig">${orig.iata_code || orig.icao_code}</div>`,
            iconSize: null
          })
        }).addTo(airportLayerGroup);

        L.marker([dest.latitude, dest.longitude], {
          icon: L.divIcon({
            className: '',
            html: `<div class="airport-pin dest">${dest.iata_code || dest.icao_code}</div>`,
            iconSize: null
          })
        }).addTo(airportLayerGroup);
      } else {
        el.dOrigCode.textContent = ac.kind === 'heli' ? 'HELI' : 'LIVE';
        el.dOrigCity.textContent = ac.country || 'Airspace';
        el.dDestCode.textContent = 'TRACK';
        el.dDestCity.textContent = 'Real-Time';
        el.dAirline.textContent = ac.kind === 'heli' ? 'Rotorcraft / Local Operations' : 'Unscheduled / VFR Track';
        el.dRouteFill.style.width = '100%';
        el.dRouteDot.style.left = '100%';
        el.dDistFlown.textContent = `${trackPts.length} track pts`;
        el.dDistRemain.textContent = fmtSpeed(ac.gs);
        el.dAirportNames.textContent = 'No commercial origin/destination filed; displaying live ADS-B flight track.';
      }
    } catch {
      // keep base info
    }
  }

  // ---- Fast Sprite Cache & Projection ----
  const planeSprites = new Map();

  function getPlaneSprite(color, isLight, sizeBucket) {
    const key = color + '|' + (isLight ? 'L' : 'J') + '|' + sizeBucket;
    let entry = planeSprites.get(key);
    if (entry) return entry;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const dim = Math.ceil(sizeBucket * 2.2);
    const c = document.createElement('canvas');
    c.width = dim * dpr;
    c.height = dim * dpr;
    const sctx = c.getContext('2d');
    sctx.scale(dpr, dpr);

    const cx = dim / 2;
    const cy = dim / 2;
    sctx.translate(cx, cy);
    sctx.fillStyle = color;
    sctx.strokeStyle = 'rgba(7, 11, 20, 0.85)';
    sctx.lineWidth = Math.max(0.8, sizeBucket * 0.08);

    const s = sizeBucket * 0.072;
    sctx.beginPath();
    if (isLight) {
      sctx.moveTo(0, -11 * s);
      sctx.lineTo(1.5 * s, -4 * s);
      sctx.lineTo(11 * s, -2 * s);
      sctx.lineTo(11 * s, 1 * s);
      sctx.lineTo(1.5 * s, 0.5 * s);
      sctx.lineTo(1.2 * s, 7 * s);
      sctx.lineTo(4.5 * s, 9.5 * s);
      sctx.lineTo(4.5 * s, 11 * s);
      sctx.lineTo(0, 9.8 * s);
      sctx.lineTo(-4.5 * s, 11 * s);
      sctx.lineTo(-4.5 * s, 9.5 * s);
      sctx.lineTo(-1.2 * s, 7 * s);
      sctx.lineTo(-1.5 * s, 0.5 * s);
      sctx.lineTo(-11 * s, 1 * s);
      sctx.lineTo(-11 * s, -2 * s);
      sctx.lineTo(-1.5 * s, -4 * s);
    } else {
      sctx.moveTo(0, -12 * s);
      sctx.quadraticCurveTo(1.8 * s, -9 * s, 1.8 * s, -4.5 * s);
      sctx.lineTo(11.5 * s, 1.5 * s);
      sctx.lineTo(11.5 * s, 4 * s);
      sctx.lineTo(1.8 * s, 1.4 * s);
      sctx.lineTo(1.4 * s, 7.5 * s);
      sctx.lineTo(5.2 * s, 10.5 * s);
      sctx.lineTo(5.2 * s, 12 * s);
      sctx.lineTo(0, 10.5 * s);
      sctx.lineTo(-5.2 * s, 12 * s);
      sctx.lineTo(-5.2 * s, 10.5 * s);
      sctx.lineTo(-1.4 * s, 7.5 * s);
      sctx.lineTo(-1.8 * s, 1.4 * s);
      sctx.lineTo(-11.5 * s, 4 * s);
      sctx.lineTo(-11.5 * s, 1.5 * s);
      sctx.lineTo(-1.8 * s, -4.5 * s);
      sctx.quadraticCurveTo(-1.8 * s, -9 * s, 0, -12 * s);
    }
    sctx.closePath();
    sctx.fill();
    sctx.stroke();

    entry = { canvas: c, dim };
    planeSprites.set(key, entry);
    return entry;
  }

  function drawPlaneFast(ctx, dpr, x, y, trackDeg, size, color, isLight, isSelected) {
    if (isSelected) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.beginPath();
      ctx.arc(x, y, size * 1.45, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.9)';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
    const sprite = getPlaneSprite(color, isLight, Math.round(size));
    const rad = trackDeg * DEG2RAD;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    ctx.setTransform(dpr * cos, dpr * sin, -dpr * sin, dpr * cos, dpr * x, dpr * y);
    const half = sprite.dim / 2;
    ctx.drawImage(sprite.canvas, -half, -half, sprite.dim, sprite.dim);
  }

  function drawHeliIcon(ctx, dpr, x, y, trackDeg, size, color, rotorSpin, isSelected) {
    ctx.setTransform(dpr, 0, 0, dpr, dpr * x, dpr * y);

    // Subtle amber radar halo so helicopters stand out globally
    ctx.beginPath();
    ctx.arc(0, 0, size * (isSelected ? 1.55 : 1.05), 0, Math.PI * 2);
    ctx.fillStyle = isSelected ? 'rgba(245, 158, 11, 0.24)' : 'rgba(245, 158, 11, 0.1)';
    ctx.fill();
    if (isSelected) {
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // Fuselage rotated to heading
    ctx.save();
    ctx.rotate(trackDeg * DEG2RAD);
    const s = size * 0.08;
    ctx.fillStyle = color;
    ctx.strokeStyle = 'rgba(7, 11, 20, 0.9)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.ellipse(0, -1.5 * s, 3.2 * s, 5.5 * s, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(-0.8 * s, 3.5 * s);
    ctx.lineTo(0.8 * s, 3.5 * s);
    ctx.lineTo(0.6 * s, 11.5 * s);
    ctx.lineTo(3.2 * s, 11.5 * s);
    ctx.lineTo(3.2 * s, 12.6 * s);
    ctx.lineTo(-3.2 * s, 12.6 * s);
    ctx.lineTo(-3.2 * s, 11.5 * s);
    ctx.lineTo(-0.6 * s, 11.5 * s);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    // Spinning main rotor blades
    ctx.rotate(rotorSpin);
    const rLen = size * 0.9;
    ctx.strokeStyle = 'rgba(254, 243, 199, 0.92)';
    ctx.lineWidth = Math.max(1.3, size * 0.11);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-rLen, 0);
    ctx.lineTo(rLen, 0);
    ctx.moveTo(0, -rLen);
    ctx.lineTo(0, rLen);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(0, 0, Math.max(1.8, size * 0.16), 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
  }

  let _projCenterLon = 0, _projRefX = 0, _projRefY = 0, _projWorld = 256, _projFactorY = 1;
  function projectX(lon) {
    let dLon = lon - _projCenterLon;
    if (dLon > 180) dLon -= 360;
    else if (dLon < -180) dLon += 360;
    return _projRefX + (dLon / 360) * _projWorld;
  }
  function projectY(lat) {
    let s = Math.sin(lat * DEG2RAD);
    if (s > 0.9999) s = 0.9999;
    else if (s < -0.9999) s = -0.9999;
    return _projRefY - _projFactorY * Math.log((1 + s) / (1 - s));
  }

  function drawPolylineGeo(ctx, pts, strokeStyle, lineWidth, dashed) {
    if (!pts || pts.length < 2) return;
    ctx.save();
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (dashed) ctx.setLineDash([6, 6]);

    ctx.beginPath();
    let prevLon = null;
    for (let i = 0; i < pts.length; i++) {
      const lat = pts[i][0];
      const lon = pts[i][1];
      const px = projectX(lon);
      const py = projectY(lat);
      if (i === 0 || (prevLon !== null && Math.abs(lon - prevLon) > 180)) {
        ctx.moveTo(px, py);
      } else {
        ctx.lineTo(px, py);
      }
      prevLon = lon;
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawSelectedRoutes(ctx, ac, curLat, curLon) {
    const detail = state.selectedDetail;

    if (detail && detail.route && detail.route.origin && detail.route.destination) {
      const orig = detail.route.origin;
      const dest = detail.route.destination;

      const flownArc = greatCirclePoints(orig.latitude, orig.longitude, curLat, curLon, 36);
      const remainArc = greatCirclePoints(curLat, curLon, dest.latitude, dest.longitude, 42);

      drawPolylineGeo(ctx, flownArc, 'rgba(16, 185, 129, 0.35)', 2, true);
      drawPolylineGeo(ctx, remainArc, 'rgba(56, 189, 248, 0.85)', 2.4, true);
    }

    const rawTrack = (detail && detail.track && detail.track.length > 1) ? detail.track : ac.trail;
    if (rawTrack && rawTrack.length > 1) {
      const pts = rawTrack.slice();
      pts.push([curLat, curLon, ac.alt]);

      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        if (Math.abs(b[1] - a[1]) > 180) continue;
        ctx.beginPath();
        ctx.moveTo(projectX(a[1]), projectY(a[0]));
        ctx.lineTo(projectX(b[1]), projectY(b[0]));
        ctx.strokeStyle = altColor(b[2] || ac.alt, false, ac.kind, ac.mil);
        ctx.lineWidth = 3.2;
        ctx.lineCap = 'round';
        ctx.stroke();
      }
    }
  }

  let lastVisibleStat = -1;

  // ---- Main Render Loop (Optimized Sprite + Inline Mercator) ----
  function renderFrame() {
    const { ctx, dpr, size } = radarLayer.getContext();
    if (!ctx) {
      requestAnimationFrame(renderFrame);
      return;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.x, size.y);

    const nowMs = Date.now();
    const zoom = map.getZoom();
    _projCenterLon = map.getCenter().lng;
    const ref0 = map.latLngToContainerPoint([0, _projCenterLon]);
    _projRefX = ref0.x;
    _projRefY = ref0.y;
    _projWorld = 256 * Math.pow(2, zoom);
    _projFactorY = _projWorld / (4 * Math.PI);

    const pad = 36;
    const minX = -pad, maxX = size.x + pad;
    const minY = -pad, maxY = size.y + pad;

    let visibleCount = 0;
    const hitList = [];
    const labelBoxes = [];

    const planeSize = zoom <= 3 ? 8 : zoom <= 5 ? 11 : zoom <= 8 ? 14 : 17;
    const heliSize = zoom <= 3 ? 10 : zoom <= 5 ? 13 : zoom <= 8 ? 16 : 19;
    const drawAllTrails = state.showTrails && zoom >= 6;
    const drawHeliTrails = state.showTrails && zoom >= 4;

    // Pass 1: Project visible aircraft & draw trails
    const visibleAc = [];
    for (const ac of state.aircraft.values()) {
      if (!matchesFilter(ac)) continue;

      let lat = ac.lat;
      let lon = ac.lon;
      if (state.smoothMotion && !ac.onGround && ac.gs >= 5) {
        const dtSec = Math.min(25, Math.max(0, (nowMs - ac.seenAt) / 1000));
        if (dtSec > 0.05) {
          const distDeg = (ac.gs * dtSec) / 216000;
          const rad = ac.track * DEG2RAD;
          lat = Math.max(-85, Math.min(85, lat + distDeg * Math.cos(rad)));
          const cosLat = Math.max(0.15, Math.cos(ac.lat * DEG2RAD));
          lon += (distDeg * Math.sin(rad)) / cosLat;
          if (lon > 180) lon -= 360;
          else if (lon < -180) lon += 360;
        }
      }

      const px = projectX(lon);
      if (px < minX || px > maxX) continue;
      const py = projectY(lat);
      if (py < minY || py > maxY) continue;

      visibleCount++;
      const entry = { ac, lat, lon, x: px, y: py };
      visibleAc.push(entry);

      if (ac.icao !== state.selectedIcao && ac.trail && ac.trail.length > 1) {
        if ((ac.kind === 'heli' && drawHeliTrails) || (drawAllTrails && visibleCount < 600)) {
          const col = ac.kind === 'heli'
            ? 'rgba(245, 158, 11, 0.42)'
            : ac.mil
              ? 'rgba(244, 63, 94, 0.35)'
              : 'rgba(56, 189, 248, 0.24)';
          const pts = ac.trail.slice(-10);
          pts.push([lat, lon]);
          drawPolylineGeo(ctx, pts, col, zoom >= 6 ? 1.5 : 1.0, false);
        }
      }
    }

    // Pass 2: Selected aircraft route & flown track
    let selectedEntry = null;
    if (state.selectedIcao) {
      const selAc = state.aircraft.get(state.selectedIcao);
      if (selAc) {
        const [sLat, sLon] = interpolatePos(selAc, nowMs);
        drawSelectedRoutes(ctx, selAc, sLat, sLon);
        selectedEntry = { ac: selAc, lat: sLat, lon: sLon, x: projectX(sLon), y: projectY(sLat) };
      }
    }

    // Pass 3: Draw aircraft & helicopter sprites
    for (let i = 0; i < visibleAc.length; i++) {
      const item = visibleAc[i];
      const { ac, x, y } = item;
      const isSelected = ac.icao === state.selectedIcao;
      const isHovered = ac.icao === state.hoveredIcao;
      if (isSelected) continue;

      const color = altColor(ac.alt, ac.onGround, ac.kind, ac.mil);
      if (ac.kind === 'heli') {
        const spin = (nowMs * 0.014) + parseInt(ac.icao.slice(0, 4), 16);
        drawHeliIcon(ctx, dpr, x, y, ac.track, isHovered ? heliSize * 1.25 : heliSize, color, spin, isHovered);
      } else {
        const isLight = ac.cat === 'OS2' || ac.cat === 'A1';
        drawPlaneFast(ctx, dpr, x, y, ac.track, isHovered ? planeSize * 1.25 : planeSize, color, isLight, isHovered);
      }

      hitList.push(item);

      const wantLabel = state.showLabels && (
        (ac.kind === 'heli' && zoom >= 5) ||
        zoom >= 7 ||
        isHovered
      );
      if (wantLabel && (ac.callsign || ac.reg)) {
        const text = ac.callsign || ac.reg;
        const bx = x + 12;
        const by = y - 6;
        let overlaps = false;
        for (let k = 0; k < labelBoxes.length; k++) {
          const b = labelBoxes[k];
          if (Math.abs(bx - b[0]) < 68 && Math.abs(by - b[1]) < 15) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps && labelBoxes.length < 90) {
          labelBoxes.push([bx, by]);
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.font = '600 10px "JetBrains Mono", monospace';
          ctx.fillStyle = 'rgba(7, 11, 20, 0.78)';
          const w = ctx.measureText(text).width + 8;
          ctx.fillRect(bx - 3, by - 9, w, 14);
          ctx.fillStyle = ac.kind === 'heli' ? '#fcd34d' : '#e2e8f0';
          ctx.fillText(text, bx + 1, by + 1);
        }
      }
    }

    // Draw selected aircraft on top
    if (selectedEntry) {
      const { ac, x, y } = selectedEntry;
      const color = altColor(ac.alt, ac.onGround, ac.kind, ac.mil);
      if (ac.kind === 'heli') {
        const spin = (nowMs * 0.016) + parseInt(ac.icao.slice(0, 4), 16);
        drawHeliIcon(ctx, dpr, x, y, ac.track, heliSize * 1.35, color, spin, true);
      } else {
        const isLight = ac.cat === 'OS2' || ac.cat === 'A1';
        drawPlaneFast(ctx, dpr, x, y, ac.track, planeSize * 1.35, color, isLight, true);
      }
      hitList.push(selectedEntry);

      const label = ac.callsign || ac.reg || ac.icao.toUpperCase();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = '700 11px "JetBrains Mono", monospace';
      const w = ctx.measureText(label).width + 10;
      ctx.fillStyle = 'rgba(10, 16, 29, 0.92)';
      ctx.fillRect(x + 14, y - 10, w, 17);
      ctx.strokeStyle = ac.kind === 'heli' ? '#f59e0b' : '#38bdf8';
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 14, y - 10, w, 17);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(label, x + 19, y + 2);
    }

    state.renderedList = hitList;
    if (visibleCount !== lastVisibleStat) {
      lastVisibleStat = visibleCount;
      el.statVisible.textContent = visibleCount.toLocaleString('en-US');
    }

    requestAnimationFrame(renderFrame);
  }

  // ---- Hit Testing (Hover & Click) ----
  function findHit(containerPoint) {
    let best = null;
    let bestDist = 15;
    for (let i = state.renderedList.length - 1; i >= 0; i--) {
      const item = state.renderedList[i];
      const dx = item.x - containerPoint.x;
      const dy = item.y - containerPoint.y;
      const d = Math.hypot(dx, dy);
      if (d < bestDist) {
        bestDist = d;
        best = item;
      }
    }
    return best;
  }

  let lastHoverCheck = 0;
  map.on('mousemove', (e) => {
    const now = performance.now();
    if (now - lastHoverCheck < 35) return;
    lastHoverCheck = now;

    const hit = findHit(e.containerPoint);
    if (hit) {
      state.hoveredIcao = hit.ac.icao;
      map.getContainer().style.cursor = 'pointer';
      const ac = hit.ac;
      const tag = ac.kind === 'heli' ? 'HELI' : (ac.mil ? 'MIL' : 'PLANE');
      el.hoverTooltip.innerHTML = `
        <div class="tt-head">
          <span>${ac.callsign || ac.reg || ac.icao.toUpperCase()}</span>
          <span class="search-tag ${ac.kind === 'heli' ? 'heli' : 'plane'}">${tag}</span>
        </div>
        <div class="tt-sub">
          ${ac.type ? ac.type + ' • ' : ''}${fmtAlt(ac.alt, ac.onGround)} • ${fmtSpeed(ac.gs)}
        </div>
      `;
      el.hoverTooltip.style.left = Math.min(window.innerWidth - 210, e.originalEvent.clientX + 16) + 'px';
      el.hoverTooltip.style.top = Math.min(window.innerHeight - 80, e.originalEvent.clientY + 14) + 'px';
      el.hoverTooltip.classList.remove('hidden');
    } else {
      state.hoveredIcao = null;
      map.getContainer().style.cursor = '';
      el.hoverTooltip.classList.add('hidden');
    }
  });

  map.on('click', (e) => {
    const hit = findHit(e.containerPoint);
    if (hit) {
      selectAircraft(hit.ac.icao);
    }
  });

  // ---- Search ----
  function runSearch(query) {
    const q = query.trim().toUpperCase();
    el.searchClear.classList.toggle('hidden', !q);
    if (!q) {
      el.searchResults.classList.add('hidden');
      el.searchResults.innerHTML = '';
      return;
    }

    const matches = [];
    for (const ac of state.aircraft.values()) {
      if (
        (ac.callsign && ac.callsign.includes(q)) ||
        ac.icao.toUpperCase().includes(q) ||
        (ac.reg && ac.reg.includes(q)) ||
        (ac.type && ac.type.includes(q)) ||
        (ac.country && ac.country.toUpperCase().includes(q))
      ) {
        matches.push(ac);
        if (matches.length >= 20) break;
      }
    }

    if (matches.length === 0) {
      el.searchResults.innerHTML = `<div class="search-row"><span class="search-meta">No matching airborne aircraft found</span></div>`;
      el.searchResults.classList.remove('hidden');
      return;
    }

    el.searchResults.innerHTML = matches.map((ac) => {
      const name = ac.callsign || ac.reg || ac.icao.toUpperCase();
      const meta = [ac.type, ac.reg, ac.country, fmtAlt(ac.alt, ac.onGround)].filter(Boolean).join(' • ');
      const tagClass = ac.kind === 'heli' ? 'heli' : 'plane';
      const tagText = ac.kind === 'heli' ? 'HELI' : 'PLANE';
      return `
        <div class="search-row" data-icao="${ac.icao}">
          <div class="search-row-left">
            <div class="search-cs">${name}</div>
            <div class="search-meta">${meta}</div>
          </div>
          <span class="search-tag ${tagClass}">${tagText}</span>
        </div>
      `;
    }).join('');
    el.searchResults.classList.remove('hidden');
  }

  el.searchInput.addEventListener('input', (e) => runSearch(e.target.value));
  el.searchClear.addEventListener('click', () => {
    el.searchInput.value = '';
    runSearch('');
  });

  el.searchResults.addEventListener('click', (e) => {
    const row = e.target.closest('.search-row[data-icao]');
    if (!row) return;
    const icao = row.getAttribute('data-icao');
    const ac = state.aircraft.get(icao);
    el.searchResults.classList.add('hidden');
    if (ac) {
      map.flyTo([ac.lat, ac.lon], Math.max(map.getZoom(), 7), { duration: 1.0 });
      selectAircraft(icao);
    }
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) {
      el.searchResults.classList.add('hidden');
    }
  });

  // ---- Controls Wiring ----
  document.getElementById('kindFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill[data-kind]');
    if (!btn) return;
    document.querySelectorAll('#kindFilters .pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.filterKind = btn.getAttribute('data-kind');
  });

  document.getElementById('layerSwitcher').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill[data-layer]');
    if (!btn) return;
    const key = btn.getAttribute('data-layer');
    if (!tileLayers[key]) return;
    document.querySelectorAll('#layerSwitcher .pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    map.removeLayer(activeTileLayer);
    activeTileLayer = tileLayers[key].addTo(map);
  });

  document.querySelectorAll('.region-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const lat = parseFloat(btn.getAttribute('data-lat'));
      const lon = parseFloat(btn.getAttribute('data-lon'));
      const zoom = parseInt(btn.getAttribute('data-zoom'), 10);
      state.followSelected = false;
      el.btnFollow.classList.remove('active');
      map.flyTo([lat, lon], zoom, { duration: 1.1 });
      setTimeout(pollAircraft, 600);
    });
  });

  el.toggleTrails.addEventListener('change', (e) => { state.showTrails = e.target.checked; });
  el.toggleSmooth.addEventListener('change', (e) => { state.smoothMotion = e.target.checked; });
  el.toggleLabels.addEventListener('change', (e) => { state.showLabels = e.target.checked; });
  el.toggleMetric.addEventListener('change', (e) => {
    state.metricUnits = e.target.checked;
    if (state.selectedIcao) {
      const ac = state.aircraft.get(state.selectedIcao);
      if (ac) {
        updateDrawerLiveTelemetry(ac);
        fetchFlightDetail(ac);
      }
    }
  });

  el.btnCloseDrawer.addEventListener('click', clearSelection);
  el.btnFollow.addEventListener('click', () => {
    state.followSelected = !state.followSelected;
    el.btnFollow.classList.toggle('active', state.followSelected);
    if (state.followSelected && state.selectedIcao) {
      const ac = state.aircraft.get(state.selectedIcao);
      if (ac) map.panTo([ac.lat, ac.lon], { animate: true });
    }
  });

  // Trigger region refresh when panning/zooming in
  let moveRefreshTimer = null;
  map.on('moveend', () => {
    if (map.getZoom() >= 5) {
      clearTimeout(moveRefreshTimer);
      moveRefreshTimer = setTimeout(pollAircraft, 350);
    }
  });

  // ---- Start ----
  pollAircraft();
  pollTimer = setInterval(pollAircraft, 5000);
  requestAnimationFrame(renderFrame);
})();
