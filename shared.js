// Shared code of the rank mod's chart pages (rank-history.html, playstyle.html). The game shows these pages in a
// visible html panel blended with "screen", so their pure black background is see-through; it reads nothing but the
// page title: <prefix>{"q": request id, "k": "ready" | "empty" | "error"}.
// The pages share the browser storage with the bridge page (same site), so what it already loaded shows at once.
var DLRPage = (function () {
	var API = "https://api.deadlock-api.com";
	var KEEP_MS = 60 * 24 * 3600 * 1000;

	// the job comes in the part after "#" (the game only changes that part between players)
	function params() {
		return new URLSearchParams(location.hash.slice(1) || location.search.slice(1));
	}

	// extra: more fields for the game (the rank history's seasons)
	function tell(P, kind, extra) {
		var msg = { q: Number(P.get("q")), k: kind };
		for (var k in extra || {}) if (Object.prototype.hasOwnProperty.call(extra, k)) msg[k] = extra[k];
		try { document.title = (P.get("p") || "") + JSON.stringify(msg); } catch (e) { }
	}

	function esc(s) {
		return String(s).replace(/[&<>"']/g, function (c) { return "&#" + c.charCodeAt(0) + ";"; });
	}

	// ---------- storage ----------

	function read(key, ttl) {
		try {
			var e = JSON.parse(localStorage.getItem(key) || "null");
			return e && Date.now() - e.at < (ttl || KEEP_MS) ? e : null;
		} catch (x) {
			return null;
		}
	}

	// Keeps text under key; false: it could not. Storage full: the page makes room (DLRPage.makeRoom, bridge.html: what
	// can be looked up again goes; at most every ROOM_MS, or whenever it must) and it is tried once more.
	var ROOM_MS = 60 * 1000, roomAt = 0;
	function put(key, text, must) {
		try { localStorage.setItem(key, text); return true; } catch (x) { }
		if (typeof self_.makeRoom !== "function" || (!must && Date.now() - roomAt < ROOM_MS)) return false;
		roomAt = Date.now();
		try { self_.makeRoom(); } catch (x) { }
		try { localStorage.setItem(key, text); return true; } catch (x) { return false; }
	}
	function write(key, value) {
		value.at = Date.now();
		return put(key, JSON.stringify(value));
	}

	// what load() brings, kept under key for ttl; when the load fails, an older copy (up to KEEP_MS) beats nothing
	function cached(key, ttl, load) {
		var c = read(key, ttl);
		if (c) return Promise.resolve(c.d);
		return load().then(function (d) {
			write(key, { d: d });
			return d;
		}, function (e) {
			var old = read(key);
			return old ? old.d : Promise.reject(e);
		});
	}

	// What everyone's numbers are like (deadlock-api takes 4 to 40 s to work them out, and they hardly move from one day
	// to the next): never waited for. The kept copy, whatever its age, else the one built in here (base) at once; past
	// ttl a new one is fetched for the next time, one request at a time, after a failure not before AGAIN_MS.
	var AGAIN_MS = 5 * 60 * 1000, coming = {};
	function soon(key, ttl, load, base) {
		var c = read(key);
		if (!(c && Date.now() - c.at < ttl) && !(coming[key] > Date.now())) {
			coming[key] = Date.now() + AGAIN_MS;
			try { load().then(function (d) { write(key, { d: d }); delete coming[key]; }, function () { }); } catch (e) { }
		}
		return Promise.resolve(c ? c.d : base);
	}

	// whether a per-hero accuracy is one: 0 is a hero whose shots the game does not count (Graves), not a player who
	// always misses
	function shoots(accuracy) {
		return typeof accuracy === "number" && accuracy > 0;
	}

	// percentile (1-99) of value inside deadlock-api's thresholds percentile1..percentile99 (linear between them)
	function percentile(value, dist) {
		var at = [1, 5, 10, 25, 50, 75, 90, 95, 99], prev = null;
		if (!dist || typeof value !== "number") return null;
		for (var i = 0; i < at.length; i++) {
			var v = dist["percentile" + at[i]];
			if (typeof v !== "number") return null;
			if (value < v) {
				if (prev === null) return at[0];
				return prev[1] === v ? prev[0] : prev[0] + (at[i] - prev[0]) * (value - prev[1]) / (v - prev[1]);
			}
			prev = [at[i], v];
		}
		return at[at.length - 1];
	}

	// ---------- requests (with the bridge page's 429 cooldown) ----------

	var COOLDOWN_PREFIX = "dlr_cool_";

	function cooldownLeft(family) {
		try { return Math.max(0, Number(JSON.parse(localStorage.getItem(COOLDOWN_PREFIX + family) || "0")) - Date.now()); } catch (e) { return 0; }
	}

	// ---------- the ways to deadlock-api ----------
	// Some Russian providers cut connections to Cloudflare (deadlock-api's host) after the first ~16 KB, some block
	// foreign hosts or their names outright. So deadlock-api is reached one of several ways, the same paths and answers
	// each: straight; the mod's gateway in Yandex Cloud (GATEWAY, yc/ in the mod's sources: reachable from Russia, it
	// also serves this very page for players GitHub Pages fails for); the mod's mirror on Vercel (mirror/). A request
	// that gets no whole answer one way (network error, no answer, a stalled body) goes the next way, and the page keeps
	// to the way that worked for a while (VIA_MS from the switch, in its storage). An HTTP answer (429, 404, 500) is an
	// answer: no other way for it; but 502 / 503 / 504 are what a proxy on the way says when its own way on is cut (the
	// gateway's to Cloudflare), so those go the next way too. A way silent for FIRST_MS is not given up: the next way is
	// asked as well, and the first whole answer wins (deadlock-api takes long over some answers, a big match history).
	// A page served by the gateway itself goes through it (same site) first.
	var GATEWAY = /*GATEWAY*/"";
	var VERCEL = "https://deadlock-rank-mirror.vercel.app";
	var SELF = typeof location !== "undefined" && location && /\.apigw\.yandexcloud\.net$/.test(location.host || "") ? location.protocol + "//" + location.host : "";
	// the gateway passes /v1/... to deadlock-api, and /v/v1/... to the Vercel mirror (should its own way to Cloudflare be
	// cut as well)
	var WAYS = (SELF ? [SELF, API, SELF + "/v", VERCEL] : [API, GATEWAY, GATEWAY && GATEWAY + "/v", VERCEL]).filter(function (w, i, all) { return w && all.indexOf(w) === i; });
	// (the straight way was only slow, not cut: SLOW_MS, twice as long each time it is slow again soon after)
	var VIA_KEY = "dlr_via", VIA_MS = 6 * 3600 * 1000, SLOW_MS = 10 * 60 * 1000, SLOW_AGAIN_MS = 3600 * 1000;
	// no answer by FIRST_MS: the next way is asked as well; none by HEAD_MS, or no new data of the body for IDLE_MS:
	// that way is cut; a slow but moving download goes on (a big match history takes long on a slow line)
	var FIRST_MS = 3500, HEAD_MS = 35000, IDLE_MS = 10000, MAX_MS = 120000;
	var PROXY_FAIL = [502, 503, 504];
	// One slow answer says nothing about the way (deadlock-api itself takes long over some): the way changes for a while
	// only when SLOW_N requests were slow the straight way, and quicker another, within SLOW_IN_MS. Requests at once
	// count as one time in a row (SLOW_ONE_MS).
	var SLOW_N = 3, SLOW_IN_MS = 2 * 60 * 1000, SLOW_ONE_MS = 60 * 1000, slowAt = [];
	function slowWay() {
		var now = Date.now();
		slowAt = slowAt.filter(function (t) { return now - t < SLOW_IN_MS; });
		slowAt.push(now);
		return slowAt.length >= SLOW_N;
	}

	// how long the kept way { w, t, c: 1 the straight way was cut, n: times in a row it was only slow } holds
	function viaMs(v) {
		return v.c ? VIA_MS : Math.min(VIA_MS, SLOW_MS * Math.pow(2, (v.n || 1) - 1));
	}
	function viaWay() {
		try {
			var v = JSON.parse(localStorage.getItem(VIA_KEY) || "null");
			return v && Date.now() - v.t < viaMs(v) && WAYS.indexOf(v.w) > 0 ? v.w : "";
		} catch (e) { return ""; }
	}

	// (the kept way was taken because the straight one was cut, not only slow)
	function viaCut() {
		try { return !!JSON.parse(localStorage.getItem(VIA_KEY) || "null").c; } catch (e) { return false; }
	}

	function keepWay(w, cut) {
		try {
			if (w && w !== WAYS[0]) {
				var v = JSON.parse(localStorage.getItem(VIA_KEY) || "null");
				if (!cut && v && v.w === w && Date.now() - v.t < SLOW_ONE_MS) return;
				var again = v && v.n && Date.now() - v.t < viaMs(v) + SLOW_AGAIN_MS;
				localStorage.setItem(VIA_KEY, JSON.stringify(cut ? { w: w, t: Date.now(), c: 1 } : { w: w, t: Date.now(), n: again ? v.n + 1 : 1 }));
			}
			else localStorage.removeItem(VIA_KEY);
		} catch (e) { }
	}

	// { status, headers, data } of an answer (data: its json when ok); rejects { net } when no whole answer came.
	// onSlow(): no answer by FIRST_MS (it goes on waiting till HEAD_MS). The promise's abort() gives it up.
	function fetchJson(url, fresh, onSlow) {
		var abort = null;
		var p = new Promise(function (resolve, reject) {
			var over = false, ctl = null, timer = null, slowTimer = null, started = Date.now();
			try { ctl = typeof AbortController === "function" ? new AbortController() : null; } catch (e) { ctl = null; }
			function fail(why) {
				if (over) return;
				over = true;
				stop();
				try { if (ctl) ctl.abort(); } catch (e) { }
				reject({ net: why });
			}
			function stop() {
				try { if (timer !== null) clearTimeout(timer); } catch (e) { }
				try { if (slowTimer !== null) clearTimeout(slowTimer); } catch (e) { }
				timer = slowTimer = null;
			}
			abort = function () { fail("given up"); };
			function wait(ms, why) {
				stop();
				if (typeof setTimeout === "function" && typeof clearTimeout === "function") timer = setTimeout(function () { fail(why); }, Math.min(ms, Math.max(1, MAX_MS - (Date.now() - started))));
			}
			function done(x) {
				if (over) return;
				over = true;
				stop();
				resolve(x);
			}
			wait(HEAD_MS, "no answer");
			if (onSlow && typeof setTimeout === "function") slowTimer = setTimeout(function () { slowTimer = null; if (!over) onSlow(); }, FIRST_MS);
			var opts = {};
			if (ctl) opts.signal = ctl.signal;
			// fresh: asked again past the browser's own cache (deadlock-api lets it keep answers 5 minutes)
			if (fresh) opts.cache = "no-cache";
			fetch(url, opts).then(function (r) {
				if (over) return;
				try { if (slowTimer !== null) clearTimeout(slowTimer); } catch (e) { }
				slowTimer = null;
				if (!r.ok) return done({ status: r.status, headers: r.headers, data: null });
				var reader = null;
				try { reader = r.body && typeof r.body.getReader === "function" && typeof TextDecoder === "function" ? r.body.getReader() : null; } catch (e) { reader = null; }
				if (!reader) {
					// no stream to watch: the whole body within the time left
					wait(MAX_MS, "stalled");
					return r.json().then(function (d) { done({ status: r.status, headers: r.headers, data: d }); }, function (e) { fail("body: " + e); });
				}
				var dec = new TextDecoder(), text = "";
				wait(IDLE_MS, "stalled");
				function pump() {
					return reader.read().then(function (c) {
						if (over) return;
						if (c.done) {
							text += dec.decode();
							var d;
							try { d = JSON.parse(text); } catch (e) { return fail("broken body"); }
							return done({ status: r.status, headers: r.headers, data: d });
						}
						text += dec.decode(c.value, { stream: true });
						wait(IDLE_MS, "stalled");
						return pump();
					}, function (e) { fail("body: " + (e && e.message || e)); });
				}
				return pump();
			}).catch(function (e) { fail(String(e && e.message || e)); });
		});
		p.abort = function () { if (abort) abort(); };
		return p;
	}

	// deadlock-api: the kept way first, then each way in order. A way that fails (or answers as a cut proxy) hands on
	// to the next; a way that is slow to answer gets the next one asked alongside it, the first whole answer wins.
	// heavy: a request deadlock-api is slow over by itself: how long it took never changes the way.
	function apiFetch(path, fresh, heavy) {
		var kept = viaWay(), keptCut = !!kept && viaCut(), order = kept ? [kept].concat(WAYS.filter(function (w) { return w !== kept; })) : WAYS.slice();
		return new Promise(function (resolve, reject) {
			var next = 0, running = [], over = false, cut = false, lastErr = null, lastAnswer = null;
			function finish() {
				over = true;
				running.forEach(function (r) { r.abort(); });
				running = [];
			}
			// starts the next way; false when none is left
			function launch() {
				if (over || next >= order.length) return false;
				var way = order[next++], slowSeen = false, f;
				f = fetchJson(way + path, fresh, function () {
					if (slowSeen) return;
					slowSeen = f.slow = true;
					launch();
				});
				running.push(f);
				f.then(function (x) {
					running = running.filter(function (r) { return r !== f; });
					if (over) return;
					if (PROXY_FAIL.indexOf(x.status) >= 0 && (running.length || next < order.length)) {
						lastAnswer = x;
						// (deadlock-api's own 5xx came the whole way: it is busy, the way is not cut)
						cut = cut || (way === WAYS[0] && way !== API);
						return failed();
					}
					// (a mirror's 429 is of the limit all its users share: the straight way, asked beside it or only slow a
					// while ago, may still answer)
					if (x.status === 429 && way !== API && (running.length || (kept && !keptCut && next < order.length))) {
						lastAnswer = x;
						return failed();
					}
					finish();
					// (the kept way is written only when the way changes: its time is when the switch happened)
					if (way !== (kept || WAYS[0]) && (way === WAYS[0] || cut || (!heavy && slowWay()))) keepWay(way, cut);
					resolve(x);
				}, function (e) {
					running = running.filter(function (r) { return r !== f; });
					if (over) return;
					lastErr = e;
					cut = cut || way === WAYS[0];
					failed();
				});
				return true;
			}
			function failed() {
				// a way that is still in time is waited for; ways only slow to answer get the next way alongside
				if (running.some(function (r) { return !r.slow; })) return;
				if (launch() || running.length) return;
				finish();
				if (lastAnswer) resolve(lastAnswer);
				else reject(lastErr || { net: "no way" });
			}
			if (!launch()) reject({ net: "no way" });
		});
	}

	function viaMirror() {
		return !!viaWay();
	}
	// the requests go through one of the mod's mirrors: all who use it may share deadlock-api's limit
	function sharedWay() {
		return !!(SELF || viaWay());
	}

	function get(path, family, fresh, heavy) {
		var left = family ? cooldownLeft(family) : 0;
		if (left > 0) return Promise.reject("cooldown " + Math.ceil(left / 1000) + "s");
		return apiFetch(path, fresh, heavy).then(function (r) {
			if (r.status === 429 && family) {
				var s = 0;
				try { s = Number(r.headers.get("retry-after")); } catch (e) { s = 0; }
				if (!(s > 0)) s = 60;
				put(COOLDOWN_PREFIX + family, JSON.stringify(Date.now() + Math.min(s, 3600) * 1000));
			}
			return r.status >= 200 && r.status < 300 ? r.data : Promise.reject("HTTP " + r.status);
		}, function (e) {
			return Promise.reject("network " + (e && e.net || e));
		});
	}

	// ---------- ranks ----------
	// A badge is tier * 10 + subrank. Rank points depend on the ranked season (its sub_rank_xp: the points of each
	// subrank step, the last one on to the next tier). Beta Season 1: 1000 per subrank, VI 2000, so a tier spans 7000;
	// Beta Season 2: VI 1500, a tier 6500. Subrank s of tier t starts at (t - 1) * span + the steps before s.
	// Eternus (tier 11) subranks are percentile cuts instead, so they have no points range.

	var MAX_TIER = 11;
	var COLORS = ["#333333", "#6A3E1E", "#882355", "#5C6DAB", "#719C47", "#DDA326", "#EE4F57", "#B47FEB", "#955138", "#7C7CD8", "#C39751", "#5CE9A9"];
	var ROMAN = ["", "I", "II", "III", "IV", "V", "VI"];

	// ranked seasons, oldest first: { n, name, start, end (unix s), xp: points per subrank step, lb: leaderboard id }.
	// deadlock-api's list
	// (/v1/assets/ranked-seasons, kept a day) replaces this built-in copy once loaded.
	var SEASONS_KEY = "dlr_seasons2", SEASONS_MS = 24 * 3600 * 1000;
	var BUILT_IN = [
		{ n: 1, name: "Beta Season 1", start: 1785430800, end: 1793908800, xp: [1000, 1000, 1000, 1000, 1000, 2000], lb: 1001 },
		{ n: 2, name: "Beta Season 2", start: 1793908800, end: 1804802400, xp: [1000, 1000, 1000, 1000, 1000, 1500], lb: 1002 }
	];
	var seasonList = null;

	function parseSeasons(list) {
		var out = [];
		(list || []).forEach(function (s) {
			var iv = (s.intervals || [])[0], info = (s.rank_info || []).filter(function (r) { return r.sub_rank_xp; })[0];
			var xp = info && info.sub_rank_xp;
			if (!iv || !(iv.start_timestamp > 0) || !xp || xp.length !== 6) return;
			var m = /(\d+)\s*$/.exec(s.name || s.class_name || "");
			out.push({ n: m ? Number(m[1]) : out.length + 1, name: s.name || "", start: iv.start_timestamp, end: iv.end_timestamp || 0, xp: xp.slice(), lb: iv.leaderboard_id || 0 });
		});
		return out.sort(function (a, b) { return a.start - b.start; });
	}

	function seasons() {
		if (seasonList) return seasonList;
		try {
			var e = JSON.parse(localStorage.getItem(SEASONS_KEY) || "null");
			if (e && e.list && e.list.length) seasonList = e.list;
		} catch (x) { }
		return seasonList || BUILT_IN;
	}

	// brings deadlock-api's season list (at most once a day); resolves either way
	var seasonsOnWay = null, seasonsFailed = 0, SEASONS_REST_MS = 5 * 60 * 1000;
	function loadSeasons() {
		try {
			var e = JSON.parse(localStorage.getItem(SEASONS_KEY) || "null");
			if (e && e.list && e.list.length && Date.now() - e.at < SEASONS_MS) { seasonList = e.list; return Promise.resolve(seasonList); }
		} catch (x) { }
		if (typeof fetch !== "function") return Promise.resolve(seasons());
		// (one look-up at a time; after one that failed a rest)
		if (seasonsOnWay || Date.now() - seasonsFailed < SEASONS_REST_MS) return seasonsOnWay || Promise.resolve(seasons());
		return seasonsOnWay = get("/v1/assets/ranked-seasons", "assets")
			.then(function (list) {
				seasonsOnWay = null;
				var got = [];
				try { got = parseSeasons(list); } catch (x) { }
				if (!got.length) seasonsFailed = Date.now();
				if (got.length) {
					seasonList = got;
					try { localStorage.setItem(SEASONS_KEY, JSON.stringify({ at: Date.now(), list: got })); } catch (x) { }
				}
				return seasons();
			}, function () { seasonsOnWay = null; seasonsFailed = Date.now(); return seasons(); });
	}

	// the season a time (unix s) falls in: the latest one started by then (the first one for older times)
	function seasonAt(t) {
		var list = seasons(), cur = list[0];
		for (var i = 0; i < list.length; i++) if (list[i].start <= t) cur = list[i];
		return cur;
	}

	function nowS() {
		return Math.floor(Date.now() / 1000);
	}

	function split(badge) {
		var t = Math.floor(badge / 10), s = badge % 10;
		return t >= 1 && t <= MAX_TIER && s >= 1 && s <= 6 ? [t, s] : null;
	}

	// { start, need } rank points of a badge's subrank in a season, or null (no rank, Eternus)
	function range(badge, season) {
		var ts = split(badge);
		if (!ts || ts[0] >= MAX_TIER) return null;
		var xp = season.xp, span = 0, i, start;
		for (i = 0; i < 6; i++) span += xp[i];
		start = (ts[0] - 1) * span;
		for (i = 0; i < ts[1] - 1; i++) start += xp[i];
		return { start: start, need: xp[ts[1] - 1] };
	}

	// { pts, need } inside the badge's subrank, or null (no rank, Eternus, points outside the badge). t: when the
	// points were reached (unix s; picks the season), now by default.
	function progress(badge, fp, t) {
		var r = typeof fp === "number" ? range(badge, seasonAt(t || nowS())) : null;
		return r && fp >= r.start && fp < r.start + r.need ? { pts: fp - r.start, need: r.need } : null;
	}

	// The rank points after the newest of a season's matches, guessed from the matches alone: every match's points
	// (newest minus the gains since) have to sit in the badge it reported; going back from the newest match, the
	// possible range narrows until a match does not fit any more (a gain missing from the history). Middle of what
	// is left, or null.
	function guessLast(points, from, to, season) {
		var lo = -Infinity, hi = Infinity, since = 0;
		for (var i = to; i >= from; i--) {
			var r = range(points[i][1], season);
			if (!r) break;
			var l = Math.max(lo, r.start + since), h = Math.min(hi, r.start + r.need - 1 + since);
			if (l > h) break;
			lo = l;
			hi = h;
			since += points[i][2] || 0;
		}
		return isFinite(lo) && isFinite(hi) ? Math.round((lo + hi) / 2) : null;
	}

	// The rank after each ranked match as one continuous number, tier bands of 6: (tier - 1) * 6 + (subrank - 1) +
	// share of the subrank's points. points: [[start time, badge, rank points the match gave], ...] oldest first;
	// last: [badge, rank points] now (from /rank). Each season is worked out by itself (a new season resets the
	// points, and its scale can differ): backwards from the points of its newest match (now's, for the newest
	// season's, when the badges agree; else guessed with guessLast, unless noGuess) with the matches' gains; where
	// that leaves the badge a match reported, the line takes up the badge's range again (a match missing from the
	// history). Without points the line sits mid-subrank. Returns [[time, value, badge, season number], ...].
	function curve(points, last, noGuess) {
		var out = [], n = points.length, end = n - 1;
		while (end >= 0) {
			var season = seasonAt(points[end][0]), begin = end;
			while (begin > 0 && seasonAt(points[begin - 1][0]) === season) begin--;
			var fp = null;
			if (end === n - 1 && last && last[0] === points[end][1] && typeof last[1] === "number") fp = last[1];
			else if (!noGuess) fp = guessLast(points, begin, end, season);
			for (var i = end; i >= begin; i--) {
				var b = points[i][1], ts = split(b);
				if (!ts) { fp = null; continue; }
				var base = (ts[0] - 1) * 6 + (ts[1] - 1), share = 0.5, r = range(b, season);
				if (r) {
					if (fp !== null) {
						fp = Math.min(r.start + r.need - 1, Math.max(r.start, fp));
						share = (fp - r.start) / r.need;
						fp -= points[i][2] || 0;
					}
				} else {
					fp = null;
				}
				out.push([points[i][0], Math.round((base + share) * 1000) / 1000, b, season.n]);
			}
			end = begin - 1;
		}
		return out.reverse();
	}

	// ---------- drawing ----------

	function r2(v) {
		return Math.round(v * 100) / 100;
	}

	// Fritsch-Carlson monotone cubic through points with increasing xs: smooth, never overshoots its neighbours
	function monotonePath(xs, ys) {
		var n = xs.length, i;
		if (!n) return "";
		if (n === 1) return "M" + r2(xs[0]) + "," + r2(ys[0]);
		var d = [], m = [];
		for (i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]));
		m.push(d[0]);
		for (i = 1; i < n - 1; i++) m.push(d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2);
		m.push(d[n - 2]);
		for (i = 0; i < n - 1; i++) {
			if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
			var a = m[i] / d[i], b = m[i + 1] / d[i], h = a * a + b * b;
			if (h > 9) { var k = 3 / Math.sqrt(h); m[i] = k * a * d[i]; m[i + 1] = k * b * d[i]; }
		}
		var p = "M" + r2(xs[0]) + "," + r2(ys[0]);
		for (i = 0; i < n - 1; i++) {
			var dx = (xs[i + 1] - xs[i]) / 3;
			p += " C" + r2(xs[i] + dx) + "," + r2(ys[i] + m[i] * dx) + " " + r2(xs[i + 1] - dx) + "," + r2(ys[i + 1] - m[i + 1] * dx) + " " + r2(xs[i + 1]) + "," + r2(ys[i + 1]);
		}
		return p;
	}

	// an API colour mixed 35% toward white, so dark tiers stay readable on the see-through background
	function lift(color) {
		var v = parseInt(String(color || "#ffffff").slice(1), 16);
		return "#" + [16, 8, 0].map(function (sh) {
			return ("0" + Math.round(((v >> sh) & 255) * 0.65 + 255 * 0.35).toString(16)).slice(-2);
		}).join("");
	}

	function message(text) {
		document.body.innerHTML = '<p class="msg">' + esc(text) + "</p>";
	}

	var self_ = {
		params: params, tell: tell, esc: esc, read: read, write: write, put: put, makeRoom: null, cached: cached, soon: soon, percentile: percentile, shoots: shoots, get: get, apiFetch: apiFetch, viaMirror: viaMirror, sharedWay: sharedWay, viaWay: viaWay, WAYS: WAYS, KEEP_MS: KEEP_MS,
		MAX_TIER: MAX_TIER, COLORS: COLORS, ROMAN: ROMAN, split: split, progress: progress, curve: curve,
		seasons: seasons, loadSeasons: loadSeasons, seasonAt: seasonAt, range: range, parseSeasons: parseSeasons,
		monotonePath: monotonePath, lift: lift, r2: r2, message: message
	};
	return self_;
})();
