using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace OawServer
{
    public class TrailPoint
    {
        public double lat;
        public double lon;
        public int alt;
        public long ts;
    }

    public class AircraftState
    {
        public string icao;
        public string callsign;
        public double lat;
        public double lon;
        public int alt;
        public int gs;
        public double track;
        public int vr;
        public bool onGround;
        public string kind; // "plane", "heli", "mil"
        public string cat;
        public string type;
        public string reg;
        public string country;
        public string squawk;
        public bool mil;
        public string src;
        public long updated;
    }

    class Program
    {
        private static readonly string[] HeliTypes = new string[] {
            "R22","R44","R66","EC20","EC30","EC35","EC45","EC55","EC75","EC25",
            "H125","H130","H135","H145","H160","H175","H225","B06","B206","B407",
            "B412","B429","B505","S76","S92","S70","UH60","UH1","AW109","A109",
            "A119","AW139","A139","AW169","A169","AW189","AS50","AS55","AS65",
            "AS32","MD50","MD52","MD60","BK17","MI8","MI17","CH47","NH90","V22",
            "KMAX","EXPL","B47G","H500","H60","S61","S64","EC65","AS35","EN48",
            "CABR","G2CA"
        };

        private static readonly HashSet<string> HeliTypeSet = new HashSet<string>(HeliTypes, StringComparer.OrdinalIgnoreCase);

        private static HttpClient _http;
        private static string _publicDir;
        private static int _port = 8080;

        // Caches
        private static readonly object _openSkyLock = new object();
        private static List<AircraftState> _openSkyCache = new List<AircraftState>();
        private static DateTime _openSkyFetchedAt = DateTime.MinValue;
        private static DateTime _openSkyBackoffUntil = DateTime.MinValue;
        private static bool _openSkyRateLimited = false;
        private static bool _openSkyFetching = false;

        private static readonly object _heliLock = new object();
        private static List<AircraftState> _heliCache = new List<AircraftState>();
        private static DateTime _heliFetchedAt = DateTime.MinValue;
        private static bool _heliFetching = false;

        private static readonly object _milLock = new object();
        private static List<AircraftState> _milCache = new List<AircraftState>();
        private static DateTime _milFetchedAt = DateTime.MinValue;
        private static bool _milFetching = false;

        private class LocalRegionCache
        {
            public DateTime FetchedAt;
            public List<AircraftState> Items;
        }
        private static readonly ConcurrentDictionary<string, LocalRegionCache> _localCache =
            new ConcurrentDictionary<string, LocalRegionCache>();

        private class FlightDetailCache
        {
            public DateTime FetchedAt;
            public string Json;
        }
        private static readonly ConcurrentDictionary<string, FlightDetailCache> _detailCache =
            new ConcurrentDictionary<string, FlightDetailCache>();

        // Live server-side breadcrumb trail buffer keyed by icao
        private static readonly ConcurrentDictionary<string, List<double[]>> _trails =
            new ConcurrentDictionary<string, List<double[]>>();
        private static readonly ConcurrentDictionary<string, long> _lastSeen =
            new ConcurrentDictionary<string, long>();

        private static JavaScriptSerializer CreateSerializer()
        {
            var js = new JavaScriptSerializer();
            js.MaxJsonLength = 64 * 1024 * 1024;
            return js;
        }

        static void Main(string[] args)
        {
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12 | SecurityProtocolType.Tls11 | SecurityProtocolType.Tls;
            ServicePointManager.DefaultConnectionLimit = 32;

            if (args.Length > 0)
            {
                int p;
                if (int.TryParse(args[0], out p) && p > 0 && p < 65536) _port = p;
            }
            string envPort = Environment.GetEnvironmentVariable("PORT");
            if (!string.IsNullOrEmpty(envPort))
            {
                int p;
                if (int.TryParse(envPort, out p) && p > 0 && p < 65536) _port = p;
            }

            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            _publicDir = Path.Combine(baseDir, "public");
            if (!Directory.Exists(_publicDir))
            {
                _publicDir = Path.Combine(Directory.GetCurrentDirectory(), "public");
            }

            var handler = new HttpClientHandler
            {
                AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate
            };
            _http = new HttpClient(handler);
            _http.Timeout = TimeSpan.FromSeconds(15);
            _http.DefaultRequestHeaders.TryAddWithoutValidation("User-Agent", "OAW-OpenAirspaceWatch/1.0");

            // Warm up caches in background immediately
            Task.Run(() => RefreshAllFeedsAsync(true));

            // Background periodic trail pruning & feed refresh
            var bgTimer = new Timer(_ =>
            {
                try
                {
                    Task.Run(() => RefreshAllFeedsAsync(false));
                    PruneOldTrails();
                }
                catch { }
            }, null, 5000, 5000);

            var listener = new HttpListener();
            string prefix = string.Format("http://localhost:{0}/", _port);
            listener.Prefixes.Add(prefix);
            try
            {
                listener.Start();
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Failed to bind " + prefix + ": " + ex.Message);
                Environment.Exit(1);
                return;
            }

            Console.WriteLine("=================================================");
            Console.WriteLine("  OAW (Open Airspace Watch) Live Radar Server");
            Console.WriteLine("  Listening on: " + prefix);
            Console.WriteLine("  Static dir  : " + _publicDir);
            Console.WriteLine("=================================================");

            while (true)
            {
                try
                {
                    var ctx = listener.GetContext();
                    Task.Run(() => HandleRequestAsync(ctx));
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("Listener error: " + ex.Message);
                }
            }
        }

        private static async Task HandleRequestAsync(HttpListenerContext ctx)
        {
            var req = ctx.Request;
            var res = ctx.Response;
            res.Headers.Add("Access-Control-Allow-Origin", "*");
            res.Headers.Add("Access-Control-Allow-Methods", "GET, OPTIONS");
            res.Headers.Add("Access-Control-Allow-Headers", "Content-Type");

            if (req.HttpMethod == "OPTIONS")
            {
                res.StatusCode = 204;
                res.Close();
                return;
            }

            try
            {
                string path = req.Url.AbsolutePath;
                if (path == "/api/health")
                {
                    var payload = new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "service", "OAW" },
                        { "openskyCount", _openSkyCache.Count },
                        { "heliCount", _heliCache.Count },
                        { "milCount", _milCache.Count },
                        { "rateLimited", _openSkyRateLimited },
                        { "time", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                    };
                    await WriteJsonAsync(req, res, 200, CreateSerializer().Serialize(payload));
                    return;
                }

                if (path == "/api/aircraft")
                {
                    double? qLat = ParseDoubleQuery(req.QueryString["lat"]);
                    double? qLon = ParseDoubleQuery(req.QueryString["lon"]);
                    bool includeTrails = req.QueryString["trails"] == "1";

                    await RefreshAllFeedsAsync(false);
                    if (qLat.HasValue && qLon.HasValue)
                    {
                        await RefreshLocalRegionAsync(qLat.Value, qLon.Value);
                    }

                    string regionKey = (qLat.HasValue && qLon.HasValue)
                        ? string.Format(CultureInfo.InvariantCulture, "{0:F0},{1:F0}", Math.Round(qLat.Value / 2.0) * 2.0, Math.Round(qLon.Value / 2.0) * 2.0)
                        : "";

                    string json = BuildSnapshotJson(regionKey, includeTrails);
                    await WriteJsonAsync(req, res, 200, json);
                    return;
                }

                if (path.StartsWith("/api/flight/"))
                {
                    string icao = path.Substring("/api/flight/".Length).Trim().ToLowerInvariant();
                    string callsign = (req.QueryString["callsign"] ?? "").Trim().ToUpperInvariant();
                    if (string.IsNullOrEmpty(icao) || icao.Length > 10)
                    {
                        await WriteJsonAsync(req, res, 400, "{\"error\":\"Invalid ICAO24\"}");
                        return;
                    }
                    string json = await GetFlightDetailsJsonAsync(icao, callsign);
                    await WriteJsonAsync(req, res, 200, json);
                    return;
                }

                // Static files
                await ServeStaticAsync(req, res, path);
            }
            catch (Exception ex)
            {
                try
                {
                    res.StatusCode = 500;
                    byte[] b = Encoding.UTF8.GetBytes("{\"error\":\"" + EscapeJson(ex.Message) + "\"}");
                    res.ContentType = "application/json; charset=utf-8";
                    res.ContentLength64 = b.Length;
                    res.OutputStream.Write(b, 0, b.Length);
                    res.Close();
                }
                catch { }
            }
        }

        private static async Task ServeStaticAsync(HttpListenerRequest req, HttpListenerResponse res, string urlPath)
        {
            if (string.IsNullOrEmpty(urlPath) || urlPath == "/") urlPath = "/index.html";
            string rel = urlPath.TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
            if (rel.Contains(".."))
            {
                res.StatusCode = 403;
                res.Close();
                return;
            }
            string fullPath = Path.Combine(_publicDir, rel);
            if (!File.Exists(fullPath))
            {
                res.StatusCode = 404;
                byte[] b = Encoding.UTF8.GetBytes("Not Found");
                res.ContentLength64 = b.Length;
                await res.OutputStream.WriteAsync(b, 0, b.Length);
                res.Close();
                return;
            }

            string ext = Path.GetExtension(fullPath).ToLowerInvariant();
            switch (ext)
            {
                case ".html": res.ContentType = "text/html; charset=utf-8"; break;
                case ".css": res.ContentType = "text/css; charset=utf-8"; break;
                case ".js": res.ContentType = "application/javascript; charset=utf-8"; break;
                case ".json": res.ContentType = "application/json; charset=utf-8"; break;
                case ".svg": res.ContentType = "image/svg+xml"; break;
                case ".png": res.ContentType = "image/png"; break;
                default: res.ContentType = "application/octet-stream"; break;
            }

            byte[] data = File.ReadAllBytes(fullPath);
            res.StatusCode = 200;
            res.Headers.Add("Cache-Control", "no-cache");
            await WriteBytesAsync(req, res, data);
        }

        private static async Task WriteJsonAsync(HttpListenerRequest req, HttpListenerResponse res, int status, string json)
        {
            res.StatusCode = status;
            res.ContentType = "application/json; charset=utf-8";
            res.Headers.Add("Cache-Control", "no-store");
            byte[] data = Encoding.UTF8.GetBytes(json);
            await WriteBytesAsync(req, res, data);
        }

        private static async Task WriteBytesAsync(HttpListenerRequest req, HttpListenerResponse res, byte[] data)
        {
            string ae = req.Headers["Accept-Encoding"] ?? "";
            if (data.Length > 1024 && ae.IndexOf("gzip", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                byte[] gz;
                using (var ms = new MemoryStream())
                {
                    using (var gzs = new GZipStream(ms, CompressionLevel.Fastest, true))
                    {
                        gzs.Write(data, 0, data.Length);
                    }
                    gz = ms.ToArray();
                }
                res.Headers.Add("Content-Encoding", "gzip");
                res.ContentLength64 = gz.Length;
                await res.OutputStream.WriteAsync(gz, 0, gz.Length);
            }
            else
            {
                res.ContentLength64 = data.Length;
                await res.OutputStream.WriteAsync(data, 0, data.Length);
            }
            res.Close();
        }

        private static async Task RefreshAllFeedsAsync(bool force)
        {
            var tasks = new List<Task>();
            var now = DateTime.UtcNow;

            if ((force || (now - _openSkyFetchedAt).TotalSeconds >= 12) && now >= _openSkyBackoffUntil && !_openSkyFetching)
            {
                tasks.Add(FetchOpenSkyAsync());
            }
            if ((force || (now - _heliFetchedAt).TotalSeconds >= 5) && !_heliFetching)
            {
                tasks.Add(FetchAdsbLolHelisAsync());
            }
            if ((force || (now - _milFetchedAt).TotalSeconds >= 8) && !_milFetching)
            {
                tasks.Add(FetchAdsbLolMilAsync());
            }

            if (tasks.Count > 0)
            {
                await Task.WhenAll(tasks);
            }
        }

        private static async Task FetchOpenSkyAsync()
        {
            lock (_openSkyLock)
            {
                if (_openSkyFetching) return;
                _openSkyFetching = true;
            }
            try
            {
                var resp = await _http.GetAsync("https://opensky-network.org/api/states/all?extended=1");
                if ((int)resp.StatusCode == 429)
                {
                    _openSkyRateLimited = true;
                    _openSkyBackoffUntil = DateTime.UtcNow.AddSeconds(45);
                    Console.WriteLine("[OpenSky] Rate limited (429), backing off 45s");
                    return;
                }
                if (!resp.IsSuccessStatusCode)
                {
                    _openSkyBackoffUntil = DateTime.UtcNow.AddSeconds(15);
                    return;
                }

                string body = await resp.Content.ReadAsStringAsync();
                var parsed = CreateSerializer().Deserialize<Dictionary<string, object>>(body);
                if (parsed == null || !parsed.ContainsKey("states")) return;

                var states = parsed["states"] as ArrayList;
                if (states == null) return;

                long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                var list = new List<AircraftState>(states.Count);

                foreach (var obj in states)
                {
                    var s = obj as ArrayList;
                    if (s == null || s.Count < 17) continue;

                    double? lon = ToDouble(s[5]);
                    double? lat = ToDouble(s[6]);
                    if (!lat.HasValue || !lon.HasValue) continue;

                    string icao = (s[0] as string ?? "").Trim().ToLowerInvariant();
                    if (string.IsNullOrEmpty(icao)) continue;

                    string callsign = (s[1] as string ?? "").Trim().ToUpperInvariant();
                    string country = (s[2] as string ?? "").Trim();
                    double? baroAltM = ToDouble(s[7]);
                    bool onGround = s[8] is bool && (bool)s[8];
                    double? velMs = ToDouble(s[9]);
                    double? track = ToDouble(s[10]);
                    double? vrMs = ToDouble(s[11]);
                    double? geoAltM = ToDouble(s[13]);
                    string squawk = (s[14] as string ?? "").Trim();
                    int catNum = s.Count > 17 && s[17] != null ? Convert.ToInt32(s[17]) : 0;

                    double altM = baroAltM ?? geoAltM ?? 0;
                    int altFt = (int)Math.Round(altM * 3.28084);
                    int gsKts = velMs.HasValue ? (int)Math.Round(velMs.Value * 1.94384) : 0;
                    int vrFpm = vrMs.HasValue ? (int)Math.Round(vrMs.Value * 196.85) : 0;
                    bool isHeli = (catNum == 8);

                    var ac = new AircraftState
                    {
                        icao = icao,
                        callsign = callsign,
                        lat = Math.Round(lat.Value, 5),
                        lon = Math.Round(lon.Value, 5),
                        alt = altFt,
                        gs = gsKts,
                        track = track.HasValue ? Math.Round(track.Value, 1) : 0,
                        vr = vrFpm,
                        onGround = onGround,
                        kind = isHeli ? "heli" : "plane",
                        cat = catNum > 0 ? "OS" + catNum : "",
                        type = "",
                        reg = "",
                        country = country,
                        squawk = squawk,
                        mil = false,
                        src = "opensky",
                        updated = nowMs
                    };
                    list.Add(ac);
                    RecordTrailPoint(ac, nowMs);
                }

                lock (_openSkyLock)
                {
                    _openSkyCache = list;
                    _openSkyFetchedAt = DateTime.UtcNow;
                    _openSkyRateLimited = false;
                }
            }
            catch (Exception ex)
            {
                Console.WriteLine("[OpenSky] Fetch error: " + ex.Message);
                _openSkyBackoffUntil = DateTime.UtcNow.AddSeconds(15);
            }
            finally
            {
                lock (_openSkyLock) { _openSkyFetching = false; }
            }
        }

        private static async Task FetchAdsbLolHelisAsync()
        {
            lock (_heliLock)
            {
                if (_heliFetching) return;
                _heliFetching = true;
            }
            try
            {
                string url = "https://api.adsb.lol/v2/type/" + string.Join(",", HeliTypes);
                var list = await FetchAdsbLolListAsync(url, true, false);
                if (list != null)
                {
                    lock (_heliLock)
                    {
                        _heliCache = list;
                        _heliFetchedAt = DateTime.UtcNow;
                    }
                }
            }
            catch (Exception ex)
            {
                Console.WriteLine("[ADSB.lol Helis] Error: " + ex.Message);
            }
            finally
            {
                lock (_heliLock) { _heliFetching = false; }
            }
        }

        private static async Task FetchAdsbLolMilAsync()
        {
            lock (_milLock)
            {
                if (_milFetching) return;
                _milFetching = true;
            }
            try
            {
                var list = await FetchAdsbLolListAsync("https://api.adsb.lol/v2/mil", false, true);
                if (list != null)
                {
                    lock (_milLock)
                    {
                        _milCache = list;
                        _milFetchedAt = DateTime.UtcNow;
                    }
                }
            }
            catch (Exception ex)
            {
                Console.WriteLine("[ADSB.lol Mil] Error: " + ex.Message);
            }
            finally
            {
                lock (_milLock) { _milFetching = false; }
            }
        }

        private static async Task RefreshLocalRegionAsync(double lat, double lon)
        {
            double rLat = Math.Round(lat / 2.0) * 2.0;
            double rLon = Math.Round(lon / 2.0) * 2.0;
            string key = string.Format(CultureInfo.InvariantCulture, "{0:F0},{1:F0}", rLat, rLon);

            LocalRegionCache existing;
            if (_localCache.TryGetValue(key, out existing) && (DateTime.UtcNow - existing.FetchedAt).TotalSeconds < 3)
            {
                return;
            }

            try
            {
                string url = string.Format(CultureInfo.InvariantCulture, "https://api.adsb.lol/v2/point/{0:F2}/{1:F2}/250", rLat, rLon);
                var list = await FetchAdsbLolListAsync(url, false, false);
                if (list != null)
                {
                    _localCache[key] = new LocalRegionCache { FetchedAt = DateTime.UtcNow, Items = list };
                    // Keep cache bounded
                    if (_localCache.Count > 24)
                    {
                        foreach (var k in _localCache.Keys)
                        {
                            LocalRegionCache tmp;
                            if (_localCache.TryGetValue(k, out tmp) && (DateTime.UtcNow - tmp.FetchedAt).TotalSeconds > 30)
                            {
                                _localCache.TryRemove(k, out tmp);
                            }
                        }
                    }
                }
            }
            catch { }
        }

        private static async Task<List<AircraftState>> FetchAdsbLolListAsync(string url, bool forceHeli, bool forceMil)
        {
            var resp = await _http.GetAsync(url);
            if (!resp.IsSuccessStatusCode) return null;
            string body = await resp.Content.ReadAsStringAsync();
            var parsed = CreateSerializer().Deserialize<Dictionary<string, object>>(body);
            if (parsed == null || !parsed.ContainsKey("ac")) return null;

            var acList = parsed["ac"] as ArrayList;
            if (acList == null) return null;

            long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var list = new List<AircraftState>(acList.Count);

            foreach (var obj in acList)
            {
                var d = obj as Dictionary<string, object>;
                if (d == null) continue;

                double? lat = d.ContainsKey("lat") ? ToDouble(d["lat"]) : null;
                double? lon = d.ContainsKey("lon") ? ToDouble(d["lon"]) : null;
                if (!lat.HasValue || !lon.HasValue) continue;

                string icao = GetStr(d, "hex").ToLowerInvariant();
                if (string.IsNullOrEmpty(icao)) continue;

                string callsign = GetStr(d, "flight").Trim().ToUpperInvariant();
                string type = GetStr(d, "t").ToUpperInvariant();
                string reg = GetStr(d, "r").ToUpperInvariant();
                string cat = GetStr(d, "category").ToUpperInvariant();
                string squawk = GetStr(d, "squawk");

                bool onGround = false;
                int altFt = 0;
                if (d.ContainsKey("alt_baro"))
                {
                    var ab = d["alt_baro"];
                    if (ab is string && ((string)ab).Equals("ground", StringComparison.OrdinalIgnoreCase))
                    {
                        onGround = true;
                        altFt = 0;
                    }
                    else
                    {
                        double? a = ToDouble(ab);
                        if (a.HasValue) altFt = (int)Math.Round(a.Value);
                    }
                }
                else if (d.ContainsKey("alt_geom"))
                {
                    double? a = ToDouble(d["alt_geom"]);
                    if (a.HasValue) altFt = (int)Math.Round(a.Value);
                }

                double? gs = d.ContainsKey("gs") ? ToDouble(d["gs"]) : null;
                double? trk = d.ContainsKey("track") ? ToDouble(d["track"]) : (d.ContainsKey("true_heading") ? ToDouble(d["true_heading"]) : null);
                double? vr = d.ContainsKey("baro_rate") ? ToDouble(d["baro_rate"]) : (d.ContainsKey("geom_rate") ? ToDouble(d["geom_rate"]) : null);

                int dbFlags = d.ContainsKey("dbFlags") ? Convert.ToInt32(d["dbFlags"]) : 0;
                bool isMil = forceMil || ((dbFlags & 1) == 1);
                bool isHeli = forceHeli || cat == "A7" || (!string.IsNullOrEmpty(type) && HeliTypeSet.Contains(type));

                var ac = new AircraftState
                {
                    icao = icao,
                    callsign = callsign,
                    lat = Math.Round(lat.Value, 5),
                    lon = Math.Round(lon.Value, 5),
                    alt = altFt,
                    gs = gs.HasValue ? (int)Math.Round(gs.Value) : 0,
                    track = trk.HasValue ? Math.Round(trk.Value, 1) : 0,
                    vr = vr.HasValue ? (int)Math.Round(vr.Value) : 0,
                    onGround = onGround,
                    kind = isHeli ? "heli" : "plane",
                    cat = cat,
                    type = type,
                    reg = reg,
                    country = "",
                    squawk = squawk,
                    mil = isMil,
                    src = "adsb.lol",
                    updated = nowMs
                };
                list.Add(ac);
                RecordTrailPoint(ac, nowMs);
            }
            return list;
        }

        private static void RecordTrailPoint(AircraftState ac, long nowMs)
        {
            _lastSeen[ac.icao] = nowMs;
            var trail = _trails.GetOrAdd(ac.icao, _ => new List<double[]>(8));
            lock (trail)
            {
                if (trail.Count > 0)
                {
                    var last = trail[trail.Count - 1];
                    if (Math.Abs(last[0] - ac.lat) < 0.0005 && Math.Abs(last[1] - ac.lon) < 0.0005)
                    {
                        return;
                    }
                }
                trail.Add(new double[] { ac.lat, ac.lon, ac.alt });
                if (trail.Count > 24)
                {
                    trail.RemoveAt(0);
                }
            }
        }

        private static void PruneOldTrails()
        {
            long cutoff = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 5 * 60 * 1000;
            foreach (var kv in _lastSeen)
            {
                if (kv.Value < cutoff)
                {
                    long removedTs;
                    _lastSeen.TryRemove(kv.Key, out removedTs);
                    List<double[]> removedTrail;
                    _trails.TryRemove(kv.Key, out removedTrail);
                }
            }
        }

        private static string BuildSnapshotJson(string regionKey, bool includeTrails)
        {
            var merged = new Dictionary<string, AircraftState>(6500);

            lock (_openSkyLock)
            {
                foreach (var ac in _openSkyCache)
                {
                    merged[ac.icao] = CloneAircraft(ac);
                }
            }

            lock (_milLock)
            {
                foreach (var ac in _milCache)
                {
                    MergeInto(merged, ac);
                }
            }

            lock (_heliLock)
            {
                foreach (var ac in _heliCache)
                {
                    MergeInto(merged, ac);
                }
            }

            if (!string.IsNullOrEmpty(regionKey))
            {
                LocalRegionCache local;
                if (_localCache.TryGetValue(regionKey, out local))
                {
                    foreach (var ac in local.Items)
                    {
                        MergeInto(merged, ac);
                    }
                }
            }

            // Compact array-per-aircraft format for fast transfer over localhost/WAN:
            // [icao, callsign, lat, lon, alt, gs, track, vr, onGround(0/1), kind("p"/"h"), cat, type, reg, country, squawk, mil(0/1), trail([[lat,lon,alt],...])]
            var rows = new List<object>(merged.Count);
            int heliCount = 0;
            int planeCount = 0;
            int milCount = 0;

            foreach (var ac in merged.Values)
            {
                if (ac.kind == "heli") heliCount++;
                else planeCount++;
                if (ac.mil) milCount++;

                object trailObj = null;
                if (includeTrails)
                {
                    List<double[]> tr;
                    if (_trails.TryGetValue(ac.icao, out tr))
                    {
                        lock (tr)
                        {
                            if (tr.Count > 1)
                            {
                                trailObj = tr.ToArray();
                            }
                        }
                    }
                }

                rows.Add(new object[] {
                    ac.icao,
                    ac.callsign,
                    ac.lat,
                    ac.lon,
                    ac.alt,
                    ac.gs,
                    ac.track,
                    ac.vr,
                    ac.onGround ? 1 : 0,
                    ac.kind == "heli" ? "h" : "p",
                    ac.cat,
                    ac.type,
                    ac.reg,
                    ac.country,
                    ac.squawk,
                    ac.mil ? 1 : 0,
                    trailObj
                });
            }

            var payload = new Dictionary<string, object>
            {
                { "time", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() },
                { "stats", new Dictionary<string, object> {
                    { "total", rows.Count },
                    { "planes", planeCount },
                    { "helicopters", heliCount },
                    { "military", milCount },
                    { "rateLimited", _openSkyRateLimited }
                }},
                { "aircraft", rows }
            };

            return CreateSerializer().Serialize(payload);
        }

        private static AircraftState CloneAircraft(AircraftState a)
        {
            return new AircraftState
            {
                icao = a.icao,
                callsign = a.callsign,
                lat = a.lat,
                lon = a.lon,
                alt = a.alt,
                gs = a.gs,
                track = a.track,
                vr = a.vr,
                onGround = a.onGround,
                kind = a.kind,
                cat = a.cat,
                type = a.type,
                reg = a.reg,
                country = a.country,
                squawk = a.squawk,
                mil = a.mil,
                src = a.src,
                updated = a.updated
            };
        }

        private static void MergeInto(Dictionary<string, AircraftState> dict, AircraftState newer)
        {
            AircraftState prev;
            if (dict.TryGetValue(newer.icao, out prev))
            {
                if (string.IsNullOrEmpty(newer.country) && !string.IsNullOrEmpty(prev.country))
                    newer.country = prev.country;
                if (string.IsNullOrEmpty(newer.callsign) && !string.IsNullOrEmpty(prev.callsign))
                    newer.callsign = prev.callsign;
                if (prev.mil) newer.mil = true;
                if (prev.kind == "heli") newer.kind = "heli";
            }
            dict[newer.icao] = CloneAircraft(newer);
        }

        private static async Task<string> GetFlightDetailsJsonAsync(string icao, string callsign)
        {
            string cacheKey = icao + "|" + callsign;
            FlightDetailCache cached;
            if (_detailCache.TryGetValue(cacheKey, out cached) && (DateTime.UtcNow - cached.FetchedAt).TotalSeconds < 20)
            {
                return cached.Json;
            }

            // Fetch track, route (callsign), hex telemetry, and aircraft metadata in parallel
            var trackTask = FetchJsonSafeAsync("https://opensky-network.org/api/tracks/all?icao24=" + Uri.EscapeDataString(icao) + "&time=0");
            var hexTask = FetchJsonSafeAsync("https://api.adsb.lol/v2/hex/" + Uri.EscapeDataString(icao));
            var acDbTask = FetchJsonSafeAsync("https://api.adsbdb.com/v0/aircraft/" + Uri.EscapeDataString(icao));
            Task<Dictionary<string, object>> routeTask = !string.IsNullOrEmpty(callsign)
                ? FetchJsonSafeAsync("https://api.adsbdb.com/v0/callsign/" + Uri.EscapeDataString(callsign))
                : Task.FromResult<Dictionary<string, object>>(null);

            await Task.WhenAll(trackTask, hexTask, acDbTask, routeTask);

            var trackData = trackTask.Result;
            var hexData = hexTask.Result;
            var acDbData = acDbTask.Result;
            var routeData = routeTask.Result;

            // Build combined track points: OpenSky track + live server trail points
            var pathPoints = new List<object>();
            if (trackData != null && trackData.ContainsKey("path"))
            {
                var pList = trackData["path"] as ArrayList;
                if (pList != null)
                {
                    foreach (var item in pList)
                    {
                        var pt = item as ArrayList;
                        if (pt == null || pt.Count < 4) continue;
                        double? pLat = ToDouble(pt[1]);
                        double? pLon = ToDouble(pt[2]);
                        double? pAltM = ToDouble(pt[3]);
                        if (!pLat.HasValue || !pLon.HasValue) continue;
                        long ts = pt[0] != null ? Convert.ToInt64(pt[0]) : 0;
                        int altFt = pAltM.HasValue ? (int)Math.Round(pAltM.Value * 3.28084) : 0;
                        pathPoints.Add(new object[] { Math.Round(pLat.Value, 5), Math.Round(pLon.Value, 5), altFt, ts });
                    }
                }
            }

            // Append live server trail points if newer/missing
            List<double[]> serverTrail;
            if (_trails.TryGetValue(icao, out serverTrail))
            {
                lock (serverTrail)
                {
                    foreach (var pt in serverTrail)
                    {
                        pathPoints.Add(new object[] { pt[0], pt[1], (int)pt[2], 0 });
                    }
                }
            }

            // Extract live hex telemetry
            Dictionary<string, object> telemetry = null;
            if (hexData != null && hexData.ContainsKey("ac"))
            {
                var acArr = hexData["ac"] as ArrayList;
                if (acArr != null && acArr.Count > 0)
                {
                    telemetry = acArr[0] as Dictionary<string, object>;
                }
            }

            // Extract aircraft info from adsbdb
            Dictionary<string, object> aircraftInfo = null;
            if (acDbData != null && acDbData.ContainsKey("response"))
            {
                var respObj = acDbData["response"] as Dictionary<string, object>;
                if (respObj != null && respObj.ContainsKey("aircraft"))
                {
                    aircraftInfo = respObj["aircraft"] as Dictionary<string, object>;
                }
            }

            // Extract flightroute from adsbdb
            Dictionary<string, object> flightRoute = null;
            if (routeData != null && routeData.ContainsKey("response"))
            {
                var respObj = routeData["response"] as Dictionary<string, object>;
                if (respObj != null && respObj.ContainsKey("flightroute"))
                {
                    flightRoute = respObj["flightroute"] as Dictionary<string, object>;
                }
            }

            var result = new Dictionary<string, object>
            {
                { "icao", icao },
                { "callsign", callsign },
                { "track", pathPoints },
                { "route", flightRoute },
                { "aircraft", aircraftInfo },
                { "telemetry", telemetry }
            };

            string json = CreateSerializer().Serialize(result);
            _detailCache[cacheKey] = new FlightDetailCache { FetchedAt = DateTime.UtcNow, Json = json };
            if (_detailCache.Count > 200)
            {
                foreach (var k in _detailCache.Keys)
                {
                    FlightDetailCache old;
                    if (_detailCache.TryGetValue(k, out old) && (DateTime.UtcNow - old.FetchedAt).TotalMinutes > 2)
                    {
                        _detailCache.TryRemove(k, out old);
                    }
                }
            }
            return json;
        }

        private static async Task<Dictionary<string, object>> FetchJsonSafeAsync(string url)
        {
            try
            {
                var resp = await _http.GetAsync(url);
                if (!resp.IsSuccessStatusCode) return null;
                string body = await resp.Content.ReadAsStringAsync();
                return CreateSerializer().Deserialize<Dictionary<string, object>>(body);
            }
            catch
            {
                return null;
            }
        }

        private static double? ParseDoubleQuery(string val)
        {
            if (string.IsNullOrEmpty(val)) return null;
            double d;
            if (double.TryParse(val, NumberStyles.Float, CultureInfo.InvariantCulture, out d)) return d;
            return null;
        }

        private static double? ToDouble(object o)
        {
            if (o == null) return null;
            try { return Convert.ToDouble(o, CultureInfo.InvariantCulture); }
            catch { return null; }
        }

        private static string GetStr(Dictionary<string, object> d, string key)
        {
            object v;
            if (d.TryGetValue(key, out v) && v != null) return v.ToString();
            return "";
        }

        private static string EscapeJson(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "").Replace("\n", " ");
        }
    }
}
