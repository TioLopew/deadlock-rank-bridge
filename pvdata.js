// Data of the mod's profile page, drawn by the game itself (dlr_pv.js): the bridge page's "pv" job (bridge.html) asks
// deadlock-api and answers in small pieces through its title. Everything here keeps what it loaded in this browser's
// storage, so a profile opened again answers at once.
var DLRPV = (function () {
	"use strict";
	var MIN = 60 * 1000, HOUR = 60 * MIN, DAYMS = 24 * HOUR;

	// deadlock-api: one 429 cooldown for the page's requests ("pv"; family: another one, as for the look-ups made in
	// the background), and one more try a moment later on a network / 5xx failure
	// (fresh: past the browser's own cache of the answer, which deadlock-api lets it keep 5 minutes)
	function api(path, fresh, family) {
		family = family || "pv";
		return DLRPage.get(path, family, fresh).catch(function (e) {
			if (/429|cooldown|HTTP 4\d\d/.test(String(e))) return Promise.reject(e);
			return new Promise(function (r) { setTimeout(r, 1200); }).then(function () { return DLRPage.get(path, family, fresh); });
		});
	}

	// ---------- match history ----------
	// compact, newest first: [match id, hero, start, duration s, match mode, game mode, win, k, d, a, souls, last hits,
	// denies, rank gain, badge, placement match, demotion protection used, left the match, from the game only, low
	// priority match (deadlock-api's low_pri_pool, or the game's word for it: the mode stays 1, unranked)]
	var M = { id: 0, hero: 1, t: 2, dur: 3, mode: 4, gmode: 5, win: 6, k: 7, d: 8, a: 9, nw: 10, lh: 11, dn: 12, delta: 13, badge: 14, cal: 15, prot: 16, left: 17, nat: 18, lp: 19 };
	// the game's matches: mode 10 is a low priority match (dlr_common.js nativeMatch)
	var NAT_LOWPRI = 10;
	// Kept histories live on disk, in this browser's IndexedDB (DB_KEEP players, the ones not seen the longest go
	// first: a few hundred kB each at most); a browser without it keeps them in localStorage as before (up to MH_KEEP
	// within MH_BUDGET characters, the same entries profile.html keeps). A kept one shows at once (then the fresh one
	// replaces it) for MH_MAX_MS; within MH_FRESH_MS it is not asked again.
	var MH_PREFIX = "dlr_pv_mh_", MH_KEEP = 16, MH_BUDGET = 2500000, MH_FRESH_MS = 45 * 1000, MH_MAX_MS = 90 * DAYMS;
	var DB_NAME = "dlr", DB_STORE = "mh", DB_KEEP = 400, MEM_KEEP = 4;

	function compact(list) {
		var seen = {}, out = [];
		(list || []).forEach(function (m) {
			if (!m || seen[m.match_id]) return;
			seen[m.match_id] = 1;
			out.push([m.match_id, m.hero_id, m.start_time || 0, m.match_duration_s || 0, m.match_mode || 0, m.game_mode || 0,
				m.player_team === m.match_result ? 1 : 0, m.player_kills || 0, m.player_deaths || 0, m.player_assists || 0,
				m.net_worth || 0, m.last_hits || 0, m.denies || 0, typeof m.ranked_delta === "number" ? m.ranked_delta : null,
				m.ranked_display_badge || 0, m.ranked_calibration_match || 0, m.ranked_used_demotion_protection ? 1 : 0,
				m.abandoned_time_s > 0 ? 1 : 0, 0, m.low_pri_pool ? 1 : 0]);
		});
		return out.sort(function (a, b) { return b[2] - a[2]; });
	}

	// the other players' kept histories, oldest first: [key, time kept, size] (the time is read off the start of the
	// text, {"at":..., so the big lists are not parsed)
	function otherHistories(acc) {
		var out = [];
		try {
			for (var i = 0; i < localStorage.length; i++) {
				var k = localStorage.key(i);
				if (k && k.indexOf(MH_PREFIX) === 0 && k !== MH_PREFIX + acc) {
					var text = localStorage.getItem(k) || "", at = /^\{"at":(\d+)/.exec(text);
					out.push([k, at ? Number(at[1]) : 0, text.length]);
				}
			}
		} catch (e) { }
		return out.sort(function (a, b) { return a[1] - b[1]; });
	}

	// ---------- disk (IndexedDB) ----------
	var IDB = null;
	try { IDB = typeof indexedDB !== "undefined" && indexedDB ? indexedDB : null; } catch (e) { IDB = null; }
	var dbWait = null;
	// the database, or null when this browser cannot open it (then localStorage it is)
	function db() {
		if (!IDB) return Promise.resolve(null);
		if (!dbWait) {
			dbWait = new Promise(function (ok) {
				var rq;
				try { rq = IDB.open(DB_NAME, 1); } catch (e) { return ok(null); }
				rq.onupgradeneeded = function () {
					try { rq.result.createObjectStore(DB_STORE).createIndex("at", "at"); } catch (e) { }
				};
				rq.onsuccess = function () { ok(rq.result); };
				rq.onerror = rq.onblocked = function () { ok(null); };
			});
			dbWait.then(function (d) { if (!d) IDB = null; });
		}
		return dbWait;
	}
	// a request's answer (null on any failure)
	function req(store, mode, fn) {
		return db().then(function (d) {
			if (!d) return null;
			return new Promise(function (ok) {
				try {
					var tx = d.transaction(DB_STORE, mode), r = fn(tx.objectStore(DB_STORE), tx);
					tx.oncomplete = function () { ok(r && "result" in r ? r.result : true); };
					tx.onerror = tx.onabort = function () { ok(null); };
				} catch (e) { ok(null); }
			});
		});
	}
	// past DB_KEEP players, the ones kept the longest ago go
	function diskTrim() {
		return req(DB_STORE, "readwrite", function (s) {
			var idx = s.index("at"), c = idx.count();
			c.onsuccess = function () {
				var extra = c.result - DB_KEEP;
				if (extra <= 0) return;
				var cur = idx.openKeyCursor();
				cur.onsuccess = function () {
					var k = cur.result;
					if (!k || extra-- <= 0) return;
					s.delete(k.primaryKey);
					k.continue();
				};
			};
		});
	}

	// the last few players asked for, also in memory (a profile asks for its history once per part it shows)
	var mem = [];
	function remember(acc, e) {
		mem = mem.filter(function (x) { return x[0] !== acc; });
		mem.unshift([acc, e]);
		if (mem.length > MEM_KEEP) mem.length = MEM_KEEP;
	}

	// what this browser keeps of a player's history: { at, d } or null (too old: null too). An entry from the
	// localStorage days moves to disk.
	function readKept(acc) {
		for (var i = 0; i < mem.length; i++) if (mem[i][0] === acc) return Promise.resolve(Date.now() - mem[i][1].at < MH_MAX_MS ? mem[i][1] : null);
		var old = DLRPage.read(MH_PREFIX + acc, MH_MAX_MS);
		if (!IDB) return Promise.resolve(old);
		return req(DB_STORE, "readonly", function (s) { return s.get(acc); }).then(function (e) {
			if (old && (!e || e.at < old.at)) {
				e = { at: old.at, d: old.d };
				diskPut(acc, e).then(function (ok) { if (ok) try { localStorage.removeItem(MH_PREFIX + acc); } catch (x) { } });
			} else if (old) {
				try { localStorage.removeItem(MH_PREFIX + acc); } catch (x) { }
			}
			// (a fresher one came while the disk was read)
			for (var i = 0; i < mem.length; i++) if (mem[i][0] === acc && !(e && e.at > mem[i][1].at)) return mem[i][1];
			if (!e || !e.d || Date.now() - e.at >= MH_MAX_MS) return null;
			remember(acc, e);
			return e;
		});
	}

	function diskPut(acc, e) {
		return req(DB_STORE, "readwrite", function (s) { s.put(e, acc); }).then(function (ok) {
			if (ok && Math.random() < 0.2) diskTrim();
			return ok;
		});
	}

	function keepHistory(acc, list) {
		var e = { at: Date.now(), d: list };
		if (IDB) {
			remember(acc, e);
			return diskPut(acc, e).then(function (ok) { if (!ok) keepLocal(acc, list); });
		}
		keepLocal(acc, list);
		return Promise.resolve();
	}

	function keepLocal(acc, list) {
		var text = JSON.stringify({ at: Date.now(), d: list });
		var others = otherHistories(acc), size = text.length;
		others.forEach(function (x) { size += x[2]; });
		for (var i = 0; i < others.length && (others.length - i >= MH_KEEP || size > MH_BUDGET); i++) {
			size -= others[i][2];
			try { localStorage.removeItem(others[i][0]); } catch (e) { }
		}
		try {
			localStorage.setItem(MH_PREFIX + acc, text);
		} catch (e) {
			otherHistories(acc).forEach(function (x) { try { localStorage.removeItem(x[0]); } catch (y) { } });
			try { localStorage.setItem(MH_PREFIX + acc, text); } catch (x) { }
		}
	}

	// one look-up per player at a time, shared by the jobs that want it; one that fails for another cooldown family is
	// made anew for this one
	var loading = {};
	function fetchHistory(acc, family) {
		var key = acc + "|" + (family || ""), way = null;
		for (var k in loading) if (k !== key && k.indexOf(acc + "|") === 0) way = loading[k];
		if (!loading[key] && way) return way.catch(function () { return fetchHistory(acc, family); });
		if (!loading[key]) {
			loading[key] = api("/v1/players/" + acc + "/match-history", true, family).then(function (list) {
				var out = compact(list);
				delete loading[key];
				if (out.length) {
					keepHistory(acc, out);
					return out;
				}
				// (an empty answer never takes the place of the matches kept)
				return readKept(acc).then(function (e) {
					if (e && e.d.length) return e.d;
					keepHistory(acc, out);
					return out;
				});
			}, function (e) {
				delete loading[key];
				return Promise.reject(e);
			});
		}
		return loading[key];
	}

	// { d: history, stale: true when a fresher one is being looked up } (wait: wait for that one; freshMs: how old a
	// kept one may be to count as fresh; family: the look-up's 429 cooldown family, "pv" by default: a 429 met by
	// look-ups made in the background must not hold up the profile page's own)
	function history(acc, wait, freshMs, family) {
		return readKept(acc).then(function (kept) {
			var fresh = kept && Date.now() - kept.at < (freshMs || MH_FRESH_MS);
			if (kept && (fresh || !wait)) {
				if (!fresh) fetchHistory(acc, family).catch(function () { });
				return { d: kept.d, stale: !fresh };
			}
			return fetchHistory(acc, family).then(function (d) { return { d: d, stale: false }; }, function (e) {
				return kept ? { d: kept.d, stale: false, failed: true } : Promise.reject(e);
			});
		});
	}

	// ---------- the game's own match history ----------
	// Matches the game itself showed (its profile's recent matches, its all-matches page: from Valve's servers), sent
	// by the mod (pv job, param nat): [match id (0: none), hero, start, length, mode, game mode, win, souls]. Kept per
	// player in localStorage (NAT_MAX newest, NAT_ACCS players), they go into the history wherever deadlock-api lacks
	// them (a match it has not got yet, or never), so a player's own matches are all there whatever deadlock-api has:
	// with what the game tells (no kills / deaths / assists, no rank points), marked M.nat.
	// (kept under another name up to 2026-12: their dates could have day and month swapped. Such a date always has a
	// day up to 12, so only the rows with a later one, or with day = month, are taken over; the game shows the others
	// again.)
	var NAT_PREFIX = "dlr_pv_nat2_", NAT_OLD = "dlr_pv_nat_", NAT_MAX = 3000, NAT_ACCS = 40;
	function natives(acc) {
		try {
			var old = localStorage.getItem(NAT_OLD + acc);
			if (old !== null) {
				var o = JSON.parse(old);
				localStorage.removeItem(NAT_OLD + acc);
				if (o && Array.isArray(o.d) && localStorage.getItem(NAT_PREFIX + acc) === null) {
					o.d = o.d.filter(function (n) {
						var t = new Date(n[2] * 1000);
						return t.getDate() > 12 || t.getDate() === t.getMonth() + 1;
					});
					localStorage.setItem(NAT_PREFIX + acc, JSON.stringify(o));
				}
			}
		} catch (x) { }
		try {
			var e = JSON.parse(localStorage.getItem(NAT_PREFIX + acc) || "null");
			return e && Array.isArray(e.d) ? e.d : [];
		} catch (x) {
			return [];
		}
	}
	function natKey(n) {
		return n[0] ? "i" + n[0] : "t" + n[2] + "h" + n[1];
	}
	function keepNatives(acc, rows) {
		if (!/^\d+$/.test(String(acc)) || !Array.isArray(rows)) return 0;
		var now = Date.now() / 1000, by = {}, withId = {}, added = 0;
		natives(acc).forEach(function (n) {
			by[natKey(n)] = n;
			if (n[0]) withId[n[2] + "h" + n[1]] = 1;
		});
		rows.forEach(function (r) {
			if (!Array.isArray(r) || r.length < 8) return;
			var n = r.slice(0, 8).map(function (x) { return Math.max(0, Math.round(Number(x) || 0)); });
			if (!(n[2] > 1500000000 && n[2] < now + 86400) || !n[1]) return;
			n[6] = n[6] ? 1 : 0;
			var k = natKey(n);
			// (a match first seen without its id, then with it: one entry; the other way round: the one with its id)
			if (n[0] && by["t" + n[2] + "h" + n[1]]) delete by["t" + n[2] + "h" + n[1]];
			if (!n[0] && withId[n[2] + "h" + n[1]]) return;
			if (n[0]) withId[n[2] + "h" + n[1]] = 1;
			if (!by[k] || JSON.stringify(by[k]) !== JSON.stringify(n)) added++;
			by[k] = n;
		});
		if (!added) return 0;
		var list = Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return b[2] - a[2]; }).slice(0, NAT_MAX);
		var text = JSON.stringify({ at: Date.now(), d: list });
		// (the storage full: what can be looked up again goes first; the other players' matches, which only the game can
		// show again, a few at a time)
		var there = DLRPage.put(NAT_PREFIX + acc, text, true);
		for (var keep = NAT_ACCS; !there && keep > 1;) {
			keep = Math.floor(keep / 2);
			trimNatives(acc, keep);
			there = DLRPage.put(NAT_PREFIX + acc, text);
		}
		if (!there) return 0;
		trimNatives(acc, NAT_ACCS);
		return added;
	}
	// other players' kept ones beyond keep, the ones kept the longest ago first
	function trimNatives(acc, keep) {
		var all = [];
		try {
			for (var i = 0; i < localStorage.length; i++) {
				var k = localStorage.key(i);
				if (k && k.indexOf(NAT_PREFIX) === 0 && k !== NAT_PREFIX + acc) {
					var m = /^\{"at":(\d+)/.exec(localStorage.getItem(k) || "");
					all.push([k, m ? Number(m[1]) : 0]);
				}
			}
		} catch (x) { return; }
		all.sort(function (a, b) { return b[1] - a[1]; });
		all.slice(Math.max(0, keep - 1)).forEach(function (x) { try { localStorage.removeItem(x[0]); } catch (y) { } });
	}
	// souls: the game's number, but the exact one where the game's is only it rounded (34k, 35.2k)
	function soulsOf(told, exact) {
		var step = told % 1000 === 0 ? 1000 : told % 100 === 0 ? 100 : 1;
		return !told || (exact && Math.abs(told - exact) < step) ? exact : told;
	}
	// The history as the game itself tells it: whatever the game showed of a match (its lists: result, length, souls,
	// low priority; its post-game table: kills / deaths / assists, souls) goes before deadlock-api's word, which has the
	// rest (last hits, rank points, the matches the game did not show); and the game's matches deadlock-api lacks are
	// added. The same match: the same id, or the same hero started within two minutes. (Not the mode: a word of the
	// game's the mod does not know reads as unranked, see nativeMode.)
	function withNatives(acc, list) {
		var nat = natives(acc), kept = caps(), told = {}, any = false;
		for (var k in kept) if (Object.prototype.hasOwnProperty.call(kept, k) && fromGame(kept[k], acc)) any = told[k] = kept[k].a[acc];
		if (!nat.length && !any) return list;
		// (start times by hero: the history's and the ones added, so one match the game showed twice is added once)
		var ids = {}, starts = {}, add = [], at = {}, src = list;
		list = list.slice();
		// (the kept history's own rows stay as they are)
		function edit(i) {
			if (list[i] === src[i]) list[i] = src[i].slice();
			return list[i];
		}
		function near(hero, t) {
			var s = starts[hero] || [];
			for (var i = 0; i < s.length; i++) if (Math.abs(s[i][0] - t) <= 120) return s[i];
			return null;
		}
		src.forEach(function (m, i) {
			ids[m[M.id]] = 1;
			at[m[M.id]] = i;
			(starts[m[M.hero]] || (starts[m[M.hero]] = [])).push([m[M.t], i]);
			var c = told[m[M.id]];
			if (!c) return;
			m = edit(i);
			m[M.k] = c[0]; m[M.d] = c[1]; m[M.a] = c[2];
			m[M.nw] = soulsOf(c[3], m[M.nw]);
		});
		nat.forEach(function (n) {
			var lp = n[4] === NAT_LOWPRI ? 1 : 0;
			var same = near(n[1], n[2]), i = n[0] && ids[n[0]] ? at[n[0]] : same ? same[1] : undefined;
			if (i !== undefined) {
				var m = edit(i);
				if (lp) m[M.lp] = 1;
				m[M.win] = n[6];
				if (n[3]) m[M.dur] = n[3];
				if (!told[m[M.id]]) m[M.nw] = soulsOf(n[7] < 1000 ? n[7] * 1000 : n[7], m[M.nw]);
				return;
			}
			if (same || (n[0] && ids[n[0]])) return;
			if (n[0]) ids[n[0]] = 1;
			(starts[n[1]] || (starts[n[1]] = [])).push([n[2], undefined]);
			// (its post-game table was seen, or it was fetched by itself: its numbers are known after all)
			var c = n[0] && kept[n[0]] && kept[n[0]].a ? kept[n[0]].a[acc] : null;
			add.push([n[0] || -n[2], n[1], n[2], n[3], lp ? 1 : n[4], n[5], n[6], c ? c[0] : null, c ? c[1] : null, c ? c[2] : null,
				(c && c[3]) || (n[7] < 1000 ? n[7] * 1000 : n[7]), 0, 0, null, 0, 0, 0, 0, c ? 2 : 1, lp]);
		});
		return list.concat(add).sort(function (a, b) { return b[M.t] - a[M.t]; });
	}

	// normal games: unranked / ranked / placement (the game's own count)
	function counted(m) {
		return m[M.gmode] === 1 && (m[M.mode] === 1 || m[M.mode] === 4 || m[M.mode] === 8);
	}

	// what a row says its mode is: 4 ranked, 1 unranked, 2 lobby, 3 bots, 7 hero labs, 8 placement, 9 street brawl,
	// 10 low priority (an unranked match in the low priority queue), 0 other
	function modeCode(m) {
		if (m[M.gmode] === 4) return 9;
		if (m[M.lp] && m[M.mode] === 1) return 10;
		return [1, 2, 3, 4, 7, 8].indexOf(m[M.mode]) >= 0 ? m[M.mode] : 0;
	}

	// a day (yyyymmdd) as start / end times (unix s), in this browser's time: the game's own (the same computer)
	function dayRange(day) {
		var d = /^(\d{4})(\d{2})(\d{2})$/.exec(String(day || ""));
		if (!d) return null;
		return [new Date(+d[1], +d[2] - 1, +d[3]).getTime() / 1000, new Date(+d[1], +d[2] - 1, +d[3] + 1).getTime() / 1000];
	}
	function dayOf(t) {
		var x = new Date(t * 1000);
		return x.getFullYear() * 10000 + (x.getMonth() + 1) * 100 + x.getDate();
	}
	// [[yyyymmdd, matches, wins], ...] of a list, for the calendar
	function dayCounts(list) {
		var by = {};
		list.forEach(function (m) {
			if (!m[M.t]) return;
			var k = dayOf(m[M.t]), e = by[k] || (by[k] = [Number(k), 0, 0]);
			e[1]++;
			if (m[M.win]) e[2]++;
		});
		return Object.keys(by).map(function (k) { return by[k]; });
	}

	function matches(list, f) {
		var day = f.day ? dayRange(f.day) : null;
		return list.filter(function (m) {
			if (day && (m[M.t] < day[0] || m[M.t] >= day[1])) return false;
			if (f.hero && m[M.hero] !== f.hero) return false;
			if (f.mode === "ranked" && m[M.mode] !== 4) return false;
			if (f.mode === "unranked" && !(m[M.mode] === 1 && m[M.gmode] === 1)) return false;
			if (f.mode === "other" && (m[M.mode] === 4 || (m[M.mode] === 1 && m[M.gmode] === 1))) return false;
			if (f.res === "w" && !m[M.win]) return false;
			if (f.res === "l" && m[M.win]) return false;
			if (f.season && DLRPage.seasonAt(m[M.t]).n !== f.season) return false;
			return true;
		});
	}

	// ranked win streak up to and including each ranked match: match id -> streak
	function streaks(list) {
		var out = {}, n = 0;
		list.slice().reverse().forEach(function (m) {
			if (m[M.mode] !== 4 || m[M.nat]) return;
			n = m[M.win] && m[M.delta] > 0 ? n + 1 : 0;
			out[m[M.id]] = n;
		});
		return out;
	}

	// a row as the game draws it: [match id, hero, start, duration, mode code, win, k, d, a, souls, rank gain (null:
	// none), note (0, 1 placement, 2 demotion protection, n >= 3: ranked win streak of n), left the match, from the
	// game only (1: no kills / deaths / assists known, 2: they are)]
	function row(m, st) {
		var note = 0;
		if (m[M.mode] === 4 && m[M.delta] !== null) {
			if (m[M.cal]) note = 1;
			else if (m[M.delta] < 0 && m[M.prot]) note = 2;
			else if (m[M.delta] > 0 && st[m[M.id]] >= 3) note = st[m[M.id]];
		}
		return [m[M.id], m[M.hero], m[M.t], m[M.dur], modeCode(m), m[M.win], m[M.k], m[M.d], m[M.a], m[M.nw],
			m[M.mode] === 4 ? m[M.delta] : null, note, m[M.left], m[M.nat] || 0];
	}

	function smurf(list, g) {
		var mh = list.filter(counted), w = 0;
		mh.forEach(function (m) { w += m[M.win]; });
		var games = mh.length, tier = g && g[0] ? Math.floor(g[0] / 10) : 0, rate = games ? w / games : 0;
		if (!(games >= 40)) return false;
		return (games >= 60 && games < 200 && tier >= 7) || (games >= 60 && games < 400 && tier >= 9) || (games < 600 && rate >= 0.62);
	}

	// the header and the tabs' summaries, from the whole history:
	// n, w, k, d, a: normal games, kn: those of them with kills / deaths / assists known; l10: [wins, games, rank points] of the last 10; sm: smurf mark; hs: [hero, games] by
	// games; ss: ranked seasons [season, games, wins, best badge, last badge] newest first; f: [games, wins, souls,
	// duration, k, d, a, matches with those known] of the filtered matches
	function summary(list, g, f) {
		var mh = list.filter(counted), s = { n: 0, w: 0, k: 0, d: 0, a: 0, kn: 0 };
		mh.forEach(function (m) { s.n++; s.kn += typeof m[M.k] === "number" ? 1 : 0; s.w += m[M.win]; s.k += m[M.k]; s.d += m[M.d]; s.a += m[M.a]; });
		var last = mh.slice(0, 10), lw = 0, pts = 0;
		last.forEach(function (m) { lw += m[M.win]; if (m[M.mode] === 4 && m[M.delta]) pts += m[M.delta]; });
		s.l10 = [lw, last.length, pts];
		s.sm = smurf(list, g) ? 1 : 0;
		var used = {};
		list.forEach(function (m) { used[m[M.hero]] = (used[m[M.hero]] || 0) + 1; });
		s.hs = Object.keys(used).map(function (h) { return [Number(h), used[h]]; }).sort(function (a, b) { return b[1] - a[1]; });
		var by = {};
		list.forEach(function (m) {
			if (m[M.mode] !== 4) return;
			var n = DLRPage.seasonAt(m[M.t]).n, e = by[n] || (by[n] = [n, 0, 0, 0, 0, 0]);
			e[1]++; e[2] += m[M.win];
			if (m[M.badge] > e[3]) e[3] = m[M.badge];
			if (m[M.badge] > 0 && m[M.t] > e[5]) { e[5] = m[M.t]; e[4] = m[M.badge]; }
		});
		s.ss = Object.keys(by).map(function (k) { return by[k].slice(0, 5); }).sort(function (a, b) { return b[0] - a[0]; });
		var sel = matches(list, f), t = [0, 0, 0, 0, 0, 0, 0, 0];
		sel.forEach(function (m) { t[0]++; t[1] += m[M.win]; t[2] += m[M.nw]; t[3] += m[M.dur]; t[4] += m[M.k]; t[5] += m[M.d]; t[6] += m[M.a]; t[7] += typeof m[M.k] === "number" ? 1 : 0; });
		s.f = t;
		return s;
	}

	// ---------- final builds ----------
	// match id -> the last 24 item ids, bought order, sold ones left out; a match over does not change: kept for good (the
	// BUILDS_MAX newest looked up; one deadlock-api had no items of yet is not kept). The list has the hero's ability
	// unlocks / upgrades in it too (one id per ability), which the mod leaves out (not shop items): a normal match ends
	// with 12 shop items at most, Street Brawl with more (15 or so). The builds that cut at 12 (abilities in) were
	// kept under "dlr_pv_builds" (profile.html's)
	var BUILDS_KEY = "dlr_pv_builds2", BUILD_MAX = 24, BUILDS_MAX = 4000, BUILDS_MS = 365 * DAYMS;
	// What is kept under key, as parsed the last time while its text is the same (one answer reads these big stores
	// several times). For reading only: who changes and writes them takes a copy of his own (own).
	var parsed = {};
	function storeOf(key, ttl, own) {
		var text = null, e = null, c = parsed[key];
		try {
			text = localStorage.getItem(key);
			e = !own && c && c.text === text ? c.e : JSON.parse(text || "null");
		} catch (x) { e = null; }
		if (!own) parsed[key] = { text: text, e: e };
		return e && e.m && typeof e.m === "object" && !(ttl && Date.now() - e.at >= ttl) ? e.m : {};
	}
	function buildStore(own) {
		return storeOf(BUILDS_KEY, BUILDS_MS, own);
	}
	// add: { "<account>:<match>": [items, place] } to what is kept by now (read anew: another job can have written since)
	function keepBuilds(add) {
		var names = Object.keys(add);
		if (!names.length) return;
		var kept = buildStore(true), mvp = mvpStore(true);
		names.forEach(function (k) { kept[k] = add[k][0]; mvp[k] = add[k][1]; });
		// (the storage full: fewer of them; a build without its place would be asked for again and again)
		for (var keep = BUILDS_MAX; keep >= 100; keep = Math.floor(keep / 2)) {
			[kept, mvp].forEach(function (o) {
				var keys = Object.keys(o);
				if (keys.length > keep) keys.slice(0, keys.length - keep).forEach(function (k) { delete o[k]; });
			});
			if (DLRPage.write(BUILDS_KEY, { m: kept }) && DLRPage.write(MVP_KEY, { m: mvp })) return;
		}
	}
	// the builds kept of these matches: { id: items }; sure: only those nothing is left to ask about
	function keptBuilds(acc, ids, sure) {
		var kept = buildStore(), mvp = mvpStore(), out = {}, all = caps();
		ids.forEach(function (id) {
			var k = acc + ":" + id;
			// (a build kept before the mod knew of MVPs: the match once more, for that)
			if (kept[k] && (!sure || mvp[k] !== undefined)) out[id] = gameItems(all[id], acc, kept[k]);
		});
		return out;
	}
	// onKept({ id: items }): the kept ones, at once, when others have to be asked for
	// ids already on their way (see ahead) are waited for, not asked for twice
	function builds(acc, ids, onFail, onKept) {
		var way = flights.filter(function (f) { return f.acc === String(acc) && ids.some(function (id) { return f.ids[id]; }); });
		if (!way.length) return askBuilds(acc, ids, onFail, onKept);
		var have = keptBuilds(acc, ids), told = {};
		if (onKept && Object.keys(have).length) {
			onKept(Object.assign({}, have));
			told = have;
		}
		return Promise.all(way.map(function (f) { return f.p; })).then(function (came) {
			var out = Object.assign({}, told), left = [];
			ids.forEach(function (id) {
				var i = -1;
				way.forEach(function (f, j) { if (f.ids[id]) i = j; });
				if (i >= 0 && came[i].out[id]) out[id] = came[i].out[id];
				else if (i < 0 || came[i].bad) left.push(id);
			});
			if (!left.length) return out;
			return askBuilds(acc, left, onFail).then(function (r) { return Object.assign(out, r); });
		});
	}
	// The items of matches somebody is about to look at, asked for ahead, 20 a request, the newest first; onCome(ids,
	// { id: items }) as each comes. A match is asked for this way once in AHEAD_MS.
	var flights = [], AHEAD_MS = 5 * 60 * 1000, AHEAD_MAX = 40, aheadAt = {};
	function ahead(acc, ids, onCome) {
		var now = Date.now(), sure = keptBuilds(acc, ids, true);
		// (a match the game told without its id has none to ask by: withNatives gives it a number under 0)
		var want = ids.filter(function (id) { return id > 0 && !sure[id] && !(now - aheadAt[acc + ":" + id] < AHEAD_MS); }).slice(0, AHEAD_MAX);
		for (var i = 0; i < want.length; i += 20) (function (part) {
			var f = { acc: String(acc), ids: {} }, bad = null;
			part.forEach(function (id) { f.ids[id] = 1; aheadAt[acc + ":" + id] = now; });
			f.p = askBuilds(acc, part, function (e) { bad = e; }).then(function (out) {
				flights.splice(flights.indexOf(f), 1);
				if (bad) part.forEach(function (id) { delete aheadAt[acc + ":" + id]; });
				if (onCome && Object.keys(out).length) onCome(part, out);
				return { out: out, bad: bad };
			});
			flights.push(f);
		})(want.slice(i, i + 20));
	}

	// The items of several matches, short enough for one page title (30 matches; as plain ids they took five, a quarter
	// of a second each, and an object of match ids goes out the oldest first). list: [match id, items, MVP place], in
	// the order they are to come. -> [{ k: "B", i: the items there are, 7 digits (base 36) each, m: per match its id
	// (7 digits), MVP place, number of items (1 digit each), and per item its place in i (2 digits) }]
	function b36(n, len) {
		var s = Number(n).toString(36);
		while (s.length < len) s = "0" + s;
		return s;
	}
	function packItems(list, max) {
		var out = [], at = {}, n = 0, cur = null;
		list.forEach(function (x) {
			var items = x[1].slice(-BUILD_MAX), add = items.filter(function (it, j) { return at[it] === undefined && items.indexOf(it) === j; }).length;
			if (!cur || cur.i.length + cur.m.length + add * 7 + 9 + items.length * 2 > max || n + add > 1295) {
				cur = { k: "B", i: "", m: "" };
				out.push(cur);
				at = {};
				n = 0;
			}
			cur.m += b36(x[0], 7) + b36(x[2], 1) + b36(items.length, 1);
			items.forEach(function (it) {
				if (at[it] === undefined) {
					at[it] = n++;
					cur.i += b36(it, 7);
				}
				cur.m += b36(at[it], 2);
			});
		});
		return out;
	}
	// what packItems takes, of these matches in this order
	function itemList(acc, ids, by) {
		var mv = mvps(acc, ids);
		return ids.filter(function (id) { return by[id] && by[id].length; }).map(function (id) { return [id, by[id], mv[id] || 0]; });
	}

	function askBuilds(acc, ids, onFail, onKept) {
		var failed = null, out = keptBuilds(acc, ids), sure = keptBuilds(acc, ids, true);
		var want = ids.filter(function (id) { return id > 0 && !sure[id]; });
		if (!want.length) return Promise.resolve(out);
		if (onKept && Object.keys(out).length) onKept(Object.assign({}, out));
		return api("/v1/matches/metadata?match_ids=" + want.slice(0, 20).join(",") + "&include_player_items=true&include_player_info=true&include_info=false" +
			"&account_ids=" + acc + "&only_filtered_players=true").then(function (list) {
			var add = {};
			(list || []).forEach(function (m) {
				var pl = (m.players || []).filter(function (p) { return String(p.account_id) === String(acc); })[0];
				var items = pl ? finalItems(pl.items) : [];
				if (!items.length) return;
				out[m.match_id] = items;
				add[acc + ":" + m.match_id] = [items, num(pl.mvp_rank)];
			});
			// (fetched whole before, one by one: kept with the others, the bulk answer can lack it for good)
			var all = caps();
			want.forEach(function (id) {
				if (out[id]) out[id] = gameItems(all[id], acc, out[id]);
				var c = all[id] && all[id].f ? capOf(id, acc) : null;
				if (c && c[4] && c[4].length && !add[acc + ":" + id]) add[acc + ":" + id] = [c[4], num(c[5])];
			});
			keepBuilds(add);
			return out;
		}, function (e) { failed = e || new Error("builds"); }).then(function () {
			// (not in deadlock-api's answer: what the game's own post-game table told)
			want.forEach(function (id) {
				var c = capOf(id, acc);
				if (!(out[id] && out[id].length) && c && c[4] && c[4].length) out[id] = c[4];
			});
			// (no answer: the matches still without a build are not ones without a build)
			if (failed && onFail && want.some(function (id) { return !out[id]; })) onFail(failed);
			return out;
		});
	}

	// The game's end-of-match places (deadlock-api's mvp_rank: 1 the MVP, 2 and 3 the key players, 0 none), kept beside
	// the builds: "<account>:<match>" -> place. mvps: { id: place } of the matches with one (of builds' answer, or of
	// what the game's own post-game table told)
	var MVP_KEY = "dlr_pv_mvp";
	function mvpStore(own) {
		return storeOf(MVP_KEY, BUILDS_MS, own);
	}
	function mvps(acc, ids) {
		var by = mvpStore(), out = {}, all = caps();
		ids.forEach(function (id) {
			var m = all[id], c = m && m.a && Array.isArray(m.a[acc]) ? m.a[acc] : null, v = (fromGame(m, acc) && c[5]) || by[acc + ":" + id] || (c && c[5]) || 0;
			if (v) out[id] = v;
		});
		return out;
	}

	// ---------- matches the client showed, matches fetched one by one ----------
	// { <match id>: { t: kept at, a: { <account>: [kills, deaths, assists, souls, [item ids], MVP place, 1: the items were
	// seen up to the match's end] }, f: 1 (deadlock-api's full match is in it), c: { <account>: 1 } (then: whose numbers
	// the game told) } }, the CAPS_MAX newest: from the game's post-game table (bridge job "cap") and from single() below.
	// What the game told goes before deadlock-api's word (withNatives, builds).
	var CAPS_KEY = "dlr_pv_caps", CAPS_MAX = 250;
	function caps(own) {
		return storeOf(CAPS_KEY, 0, own);
	}
	function capOf(id, acc) {
		var m = caps()[id];
		return m && m.a && Array.isArray(m.a[acc]) ? m.a[acc] : null;
	}
	// whether the player's numbers of a kept match are the game's own word
	function fromGame(m, acc) {
		return !!(m && m.a && Array.isArray(m.a[acc]) && (m.f ? m.c && m.c[acc] : true));
	}
	// The items the game showed, once they were seen up to the match's end; deadlock-api's where it only has more of them
	// (the mod knows an item in the shop by its name: a new one it does not know is missing) or the game's are not final
	function pickItems(game, end, api) {
		if (!api || !api.length) return game || [];
		if (!game || !game.length || !end) return api;
		return game.every(function (x) { return api.indexOf(x) >= 0; }) ? api : game;
	}
	function gameItems(m, acc, api) {
		if (!fromGame(m, acc)) return api;
		// (api can have the hero's abilities in it: those stay)
		return pickItems(m.a[acc][4], m.a[acc][6], api);
	}
	function num(x) { return Math.max(0, Math.round(Number(x) || 0)); }
	// full: from deadlock-api's metadata, everyone's items in it (the game's own numbers stay before it)
	function keepCap(id, players, full) {
		if (!/^\d{6,12}$/.test(String(id)) || !players || typeof players !== "object") return 0;
		var all = caps(true), was = all[id], old = was ? was.a : {}, a = {}, c = {}, n = 0;
		Object.keys(players).slice(0, 24).forEach(function (acc) {
			var p = players[acc];
			if (!/^\d+$/.test(acc) || !Array.isArray(p) || p.length < 4) return;
			var items = (Array.isArray(p[4]) ? p[4] : []).map(num).filter(Boolean).slice(-BUILD_MAX);
			var o = Array.isArray(old[acc]) ? old[acc] : null, mine = fromGame(was, acc), g = full ? (mine ? o : null) : p, s = full ? p : o;
			var end = g && (full ? g[6] : num(p[6]) || (mine && !items.length && o[6])) ? 1 : 0;
			// (a table read again without the items: the ones known stay)
			if (full) items = pickItems(mine ? o[4] : [], end, items);
			else if (!items.length) items = (o && o[4]) || [];
			else if (o && !mine) items = pickItems(items, end, o[4]);
			var x = g || s;
			a[acc] = [num(x[0]), num(x[1]), num(x[2]), g && s ? soulsOf(num(g[3]), num(s[3])) : num(x[3]), items];
			var place = (g && num(g[5])) || (s && num(s[5])) || 0;
			if (place || end) a[acc].push(place);
			if (end) a[acc].push(1);
			if (g) c[acc] = 1;
			n++;
		});
		if (!n) return 0;
		// (the others of the match stay)
		for (var x in old) if (Object.prototype.hasOwnProperty.call(old, x) && !a[x]) {
			a[x] = old[x];
			if (fromGame(was, x)) c[x] = 1;
		}
		all[id] = { t: Date.now(), a: a };
		if (full || (was && was.f)) { all[id].f = 1; all[id].c = c; }
		var ids = Object.keys(all).sort(function (x, y) { return all[y].t - all[x].t; }), keep = CAPS_MAX;
		ids.slice(keep).forEach(function (k) { delete all[k]; });
		// (the storage full: fewer of them)
		for (; keep >= 10; keep = Math.floor(keep / 2)) {
			ids.slice(keep).forEach(function (k) { delete all[k]; });
			if (DLRPage.put(CAPS_KEY, JSON.stringify({ m: all }))) return n;
		}
		return 0;
	}

	// bought order, sold ones left out, each once
	function finalItems(items) {
		var seen = {}, b = [];
		(items || []).filter(function (it) { return it.item_id && !it.sold_time_s && it.game_time_s > 0; })
			.sort(function (x, y) { return x.game_time_s - y.game_time_s; })
			.forEach(function (it) { if (!seen[it.item_id]) { seen[it.item_id] = 1; b.push(it.item_id); } });
		return b.slice(-BUILD_MAX);
	}

	// Matches the bulk answer lacks, asked for one by one (/v1/matches/<id>/metadata, ~1 MB each): only what deadlock-api
	// has in its own store; one it lacks goes into its queue (see upload), and is looked for again after ONE_MISS_MS. Its
	// players' numbers and items are kept here. onOne(id) after each that came.
	var ONE_KEY = "dlr_pv_one", ONE_MISS_MS = 2.5 * 3600 * 1000, ONE_PER_JOB = 6;
	function oneState() {
		try {
			var s = JSON.parse(localStorage.getItem(ONE_KEY) || "null") || {};
			return { miss: s.miss || {} };
		} catch (x) { return { miss: {} }; }
	}
	function saveOne(s) {
		var now = Date.now();
		Object.keys(s.miss).forEach(function (k) { if (now - s.miss[k] > ONE_MISS_MS) delete s.miss[k]; });
		DLRPage.put(ONE_KEY, JSON.stringify(s));
	}
	// (~1 MB each: asked by two jobs at once, one look-up)
	var onesOnWay = {};
	function askOne(id) {
		if (onesOnWay[id]) return onesOnWay[id];
		function over() { delete onesOnWay[id]; }
		var p = onesOnWay[id] = DLRPage.get("/v1/matches/" + id + "/metadata?disable_steam=true", "one");
		p.then(over, over);
		return p;
	}
	function single(ids, startOf, onOne) {
		var full = {}, all = caps();
		for (var k in all) if (Object.prototype.hasOwnProperty.call(all, k) && all[k].f) full[k] = 1;
		// (fetched before: whatever is not there is not in the match)
		ids = ids.filter(function (id) { return /^\d{6,12}$/.test(String(id)) && !full[id] && startOf(id); }).sort(function (a, b) { return b - a; });
		function take(id) {
			return function (d) {
				var mi = d && d.match_info, players = {};
				((mi && mi.players) || []).forEach(function (p) {
					if (p.account_id) players[p.account_id] = [p.kills, p.deaths, p.assists, p.net_worth, finalItems(p.items), p.mvp_rank];
				});
				if (!keepCap(id, players, true)) return Promise.reject("empty");
				onOne(id);
			};
		}
		var s = oneState(), now = Date.now(), left = [];
		var stored = ids.filter(function (id) { return !(now - (s.miss[id] || 0) < ONE_MISS_MS); }).slice(0, ONE_PER_JOB);
		return Promise.all(stored.map(function (id) {
			return askOne(id).then(take(id)).catch(function (e) {
				// (no answer at all, or too many asked: that says nothing about the match)
				if (!/^network|^cooldown|HTTP 429/.test(String(e))) left.push(id);
			});
		})).then(function () {
			// (those deadlock-api does not have now)
			var s2 = oneState(), t = Date.now();
			left.forEach(function (id) { s2.miss[id] = t; });
			saveOne(s2);
		});
	}

	// ---------- own matches for deadlock-api ----------
	// A match deadlock-api was asked for and lacks goes into its queue of matches to fetch (at the head of its day, but not
	// before two hours after the match; not every one can be had). So the player's own matches are asked for once they are
	// over (the post-game table's id, the cap job's up=1), all in one small look-up, and looked for again later: until
	// deadlock-api has them, UP_AFTER_H.length times at most. Never with a Steam look-up (it has few, for everybody).
	var UP_KEY = "dlr_up", UP_AFTER_H = [0, 2.5, 6, 24, 72], UP_MAX = 50;   // { m: match id -> [times asked, not before] }
	var upOnWay = null;
	function upKept() {
		try {
			var e = JSON.parse(localStorage.getItem(UP_KEY) || "null");
			return e && e.m && typeof e.m === "object" ? e.m : {};
		} catch (x) { return {}; }
	}
	function upKeep(m) {
		Object.keys(m).sort(function (a, b) { return b - a; }).slice(UP_MAX).forEach(function (id) { delete m[id]; });
		DLRPage.put(UP_KEY, JSON.stringify({ m: m }));
	}
	function upload(id) {
		var m = upKept();
		if (!/^[1-9]\d{5,11}$/.test(String(id)) || m[id]) return;
		m[id] = [0, 0];
		upKeep(m);
	}
	// asks for those due; resolves when done
	function uploadDue() {
		if (upOnWay) return upOnWay;
		var now = Date.now(), m = upKept(), due = Object.keys(m).filter(function (id) { return m[id][0] < UP_AFTER_H.length && m[id][1] <= now; });
		if (!due.length) return Promise.resolve();
		return upOnWay = DLRPage.get("/v1/matches/metadata?match_ids=" + due.join(",") + "&include_info=true", "up").then(function (list) {
			var there = {}, m2 = upKept();
			(list || []).forEach(function (x) { there[x.match_id] = 1; });
			due.forEach(function (id) {
				var n = (m2[id] || m[id])[0] + 1;
				// (there, or asked for the last time: stays noted, so that a look at the old table does not start anew)
				m2[id] = there[id] || n >= UP_AFTER_H.length ? [UP_AFTER_H.length, 0] : [n, now + (UP_AFTER_H[n] - UP_AFTER_H[n - 1]) * 3600 * 1000];
			});
			upKeep(m2);
		}, function () {
			// (no answer: again in a while, not counted)
			var m2 = upKept();
			due.forEach(function (id) { if (m2[id]) m2[id][1] = now + 5 * 60 * 1000; });
			upKeep(m2);
		}).then(function () { upOnWay = null; });
	}

	// start times of a player's matches known here (not bots or lobbies: deadlock-api has none of those): id -> unix s
	function starts(acc) {
		return history(acc, false).then(function (h) { return h.d; }, function () { return []; }).then(function (list) {
			var by = {};
			withNatives(acc, list).forEach(function (m) { if ([1, 4, 8].indexOf(m[M.mode]) >= 0) by[m[M.id]] = m[M.t]; });
			return by;
		});
	}
	// the builds of these matches that builds() did not find; onMore({ id: items }, { id: [k, d, a, souls] }, { id: MVP place }) as they come
	function moreBuilds(acc, ids, onMore) {
		return starts(acc).then(function (by) {
			return single(ids, function (id) { return by[id] || 0; }, function (id) {
				var c = capOf(id, acc), b = {}, x = {}, v = {};
				if (!c) return;
				b[id] = c[4];
				x[id] = c.slice(0, 4);
				if (c[5]) v[id] = c[5];
				onMore(b, x, v);
			});
		});
	}

	// ---------- item cards ----------
	// What the shop tells of an item, for the mod's own card of it (dlr_pv.js itemCard): deadlock-api's asset list of
	// upgrades in the game's language (2 MB: kept compact in localStorage for ITEMS_MS), per item
	// [name, tier, cost, slot, sections]; a section: [innate | passive | active, its text, [[label, value], ...], cooldown]
	var ITEMS_PREFIX = "dlr_pv_items_", ITEMS_MS = 2 * DAYMS, itemsMem = {};
	function itemText(t) {
		return String(t || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
			.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\{[^}]*\}/g, "").replace(/[ \t]+/g, " ").replace(/\n\s*/g, "\n").trim();
	}
	function itemValue(p) {
		var v = String(p.value === undefined || p.value === null ? "" : p.value).trim();
		if (!v || v === String(p.disable_value) || !isFinite(Number(v)) || Number(v) === 0) return "";
		var n = Number(v), t = String(Math.round(n * 100) / 100);
		var sign = /\{s:sign\}/.test(p.prefix || "") && n > 0 ? "+" : "";
		return sign + t + String(p.postfix || "").replace(/\{[^}]*\}/g, "");
	}
	function compactItem(x) {
		var props = x.properties || {}, secs = [];
		function stats(names) {
			var out = [];
			(names || []).forEach(function (k) {
				var p = props[k];
				if (!p || !p.label || /cooldown/.test(p.css_class || "")) return;
				var v = itemValue(p);
				if (v) out.push([itemText(p.label), v]);
			});
			return out;
		}
		(x.tooltip_sections || []).forEach(function (sec) {
			var type = sec.section_type || "innate", text = [], st = [];
			(sec.section_attributes || []).forEach(function (a) {
				if (a.loc_string) text.push(itemText(a.loc_string));
				st = st.concat(stats(a.properties), stats(a.elevated_properties), stats(a.important_properties));
			});
			var seen = {};
			st = st.filter(function (q) { var k = q[0] + q[1]; if (seen[k]) return false; seen[k] = 1; return true; });
			var cd = type === "active" && props.AbilityCooldown ? itemValue(props.AbilityCooldown) : "";
			if (text.length || st.length) secs.push([type, text.join("\n"), st, cd]);
		});
		// (no sections: the description alone)
		if (!secs.length) {
			var d = x.description && (x.description.desc || x.description.passive || x.description.active);
			if (d) secs.push(["innate", itemText(d), [], ""]);
		}
		return [itemText(x.name), x.item_tier || 0, x.cost || 0, x.item_slot_type || "", secs];
	}
	var itemsOnWay = {};   // (2 MB: one look-up at a time)
	function itemTable(lang) {
		if (itemsOnWay[lang]) return itemsOnWay[lang];
		if (itemsMem[lang]) return Promise.resolve(itemsMem[lang]);
		var kept = DLRPage.read(ITEMS_PREFIX + lang, ITEMS_MS);
		if (kept && kept.d && Object.keys(kept.d).length) return Promise.resolve(itemsMem[lang] = kept.d);
		return itemsOnWay[lang] = api("/v1/assets/items/by-type/upgrade?language=" + lang).then(function (list) {
			var d = {};
			delete itemsOnWay[lang];
			(list || []).forEach(function (x) {
				if (x && x.id && x.item_slot_type && x.item_tier) d[x.id] = compactItem(x);
			});
			if (!Object.keys(d).length) return Promise.reject("no items");
			itemsMem[lang] = d;
			DLRPage.write(ITEMS_PREFIX + lang, { d: d });
			return d;
		}, function (e) {
			delete itemsOnWay[lang];
			return Promise.reject(e);
		});
	}
	// the cards of these items ({ id: card }); another language than English that fails: the English ones
	function itemCards(lang, ids) {
		lang = /^[a-z]{2,20}$/.test(lang || "") ? lang : "english";
		function pick(d) {
			var out = {};
			ids.forEach(function (id) { if (d[id]) out[id] = d[id]; });
			return out;
		}
		return itemTable(lang).then(pick, function (e) {
			return lang === "english" ? Promise.reject(e) : itemTable("english").then(pick);
		});
	}

	// ---------- per-hero stats ----------

	function seasonRange(which) {
		if (!which || which === "all") return null;
		var list = DLRPage.seasons(), s = which === "cur" ? DLRPage.seasonAt(Date.now() / 1000) : list.filter(function (x) { return String(x.n) === String(which); })[0];
		return s ? [s.start, s.end || 0] : null;
	}
	function rangeQuery(r) {
		return r ? "&min_unix_timestamp=" + r[0] + (r[1] ? "&max_unix_timestamp=" + r[1] : "") : "";
	}

	// What only changes when the player plays: kept under key for ttl, and past it (up to PLAYED_MS) as long as his
	// newest match had ended PLAYED_LAG_S before it was taken (deadlock-api needs some time to take a match in).
	var PLAYED_MS = 14 * DAYMS, PLAYED_LAG_S = 2 * 3600;
	// (old: what is kept, whatever its age, or a rejection: nothing is asked)
	// "cur" in a kept answer's key: the season's number (else the last season's would be shown as the new one)
	function seasonKey(which) {
		return which === "cur" ? String(DLRPage.seasonAt(Date.now() / 1000).n) : which;
	}
	// (part of it missing (miss): asked again MISS_MS later. Two jobs at once share one look-up.)
	var MISS_MS = MIN, playedOnWay = {};
	function untilPlayed(acc, key, ttl, load, old) {
		var c = DLRPage.read(key, PLAYED_MS);
		if (old) return c && c.d ? Promise.resolve(c.d) : Promise.reject("none kept");
		if (playedOnWay[key]) return playedOnWay[key];
		function over() { delete playedOnWay[key]; }
		var p = playedOnWay[key] = keptOrNew(acc, key, ttl, load, c);
		p.then(over, over);
		return p;
	}
	function keptOrNew(acc, key, ttl, load, c) {
		if (!c || (c.d && c.d.miss)) return DLRPage.cached(key, c ? MISS_MS : ttl, load);
		return history(acc, false).then(function (h) {
			var m = h.d[0], end = m ? m[M.t] + m[M.dur] : 0;
			return DLRPage.cached(key, end && c.at / 1000 > end + PLAYED_LAG_S ? PLAYED_MS : ttl, load);
		}, function () { return DLRPage.cached(key, ttl, load); });
	}

	// rows: [hero, games, wins, k, d, a, souls a game, hero damage a game, seconds played, last played, accuracy,
	// headshot rate, total hero damage, total objective damage, total souls, last hits, denies, matches the damage is
	// of, matches the kills / deaths / assists are of].
	// deadlock-api's hero-stats only count the matches it has the details of (often half of a player's or fewer), so
	// games, wins and all else a match history tells come from the whole history (the same matches as the matches tab
	// lists for these filters); damage and the hit rates, which only hero-stats have, are of the matches it knows.
	function heroStats(acc, season, mode, old) {
		var mine = old ? readKept(acc) : history(acc, true, 10 * MIN).catch(function () { return null; });
		return Promise.all([heroRates(acc, season, mode, old).catch(function () { return null; }), mine]).then(function (r) {
			// (old 2: not without the numbers only hero-stats have)
			if (old && (!r[1] || (old === 2 && !r[0]))) return Promise.reject("none kept");
			var rates = r[0], nat = natives(acc).length > 0;
			if (!r[1] && !nat) return rates || Promise.reject("stats");
			var range = seasonRange(season), by = {}, known = {};
			matches(withNatives(acc, r[1] ? r[1].d : []), { mode: mode }).forEach(function (m) {
				if (!counted(m) || !m[M.hero] || (range && (m[M.t] < range[0] || (range[1] && m[M.t] >= range[1])))) return;
				var e = by[m[M.hero]] || (by[m[M.hero]] = [m[M.hero], 0, 0, 0, 0, 0, 0, 0, 0, 0, null, null, 0, 0, 0, 0, 0, 0, 0]);
				e[1]++;
				e[2] += m[M.win] ? 1 : 0;
				e[8] += m[M.dur] || 0;
				if (m[M.t] > e[9]) e[9] = m[M.t];
				e[14] += m[M.nw] || 0;
				// (a match only the game told of: no kills, deaths or assists known)
				if (typeof m[M.k] !== "number") return;
				e[18]++;
				e[3] += m[M.k]; e[4] += m[M.d]; e[5] += m[M.a]; e[15] += m[M.lh] || 0; e[16] += m[M.dn] || 0;
			});
			(rates || []).forEach(function (x) { known[x[0]] = x; });
			return Object.keys(by).map(function (h) {
				var e = by[h], k = known[h];
				e[6] = Math.round(e[14] / e[1]);
				if (k) {
					e[7] = k[7]; e[10] = k[10]; e[11] = k[11]; e[12] = k[12]; e[13] = k[13]; e[17] = k[1];
				}
				return e;
			}).sort(function (a, b) { return b[1] - a[1]; });
		});
	}
	// the same rows from hero-stats alone
	function heroRates(acc, season, mode, old) {
		var q = rangeQuery(seasonRange(season)) + (mode ? "&match_mode=" + mode : "");
		return untilPlayed(acc, "dlr_pv_hs2_" + acc + "_" + seasonKey(season) + "_" + mode, 10 * MIN, function () {
			return api("/v1/players/hero-stats?account_ids=" + acc + "&game_mode=normal" + q).then(function (list) {
				return (list || []).filter(function (x) { return x.matches_played > 0; }).map(function (x) {
					var mins = (x.time_played || 0) / 60, per = mins / x.matches_played;
					return [x.hero_id, x.matches_played, x.wins || 0, x.kills || 0, x.deaths || 0, x.assists || 0,
						Math.round((x.networth_per_min || 0) * per), Math.round((x.damage_per_min || 0) * per), x.time_played || 0, x.last_played || 0,
						typeof x.accuracy === "number" ? Math.round(x.accuracy * 1e4) / 1e4 : null,
						typeof x.crit_shot_rate === "number" ? Math.round(x.crit_shot_rate * 1e4) / 1e4 : null,
						x.total_player_damage || 0, x.total_boss_damage || 0, Math.round((x.networth_per_min || 0) * mins),
						Math.round((x.last_hits_per_min || 0) * mins), Math.round((x.denies_per_match || 0) * x.matches_played), x.matches_played, x.matches_played];
				}).sort(function (a, b) { return b[1] - a[1]; });
			});
		}, old);
	}

	// all-time totals (or one hero's) for the stats tab: { t: [games, wins, k, d, a, objective dmg, hero dmg, souls,
	// last hits, denies, matches the damage is of, matches the kills / deaths / assists / last hits / denies are of],
	// acc: [value, percentile], hs: [value, percentile], h: [[hero, games]] }
	function stats(acc, hero, old) {
		return heroStats(acc, "all", "", old ? 2 : false).then(function (rows) {
			var sel = hero ? rows.filter(function (x) { return x[0] === hero; }) : rows, t = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
			var shoot = [0, 0, 0];
			sel.forEach(function (x) {
				t[0] += x[1]; t[1] += x[2]; t[2] += x[3]; t[3] += x[4]; t[4] += x[5]; t[5] += x[13]; t[6] += x[12]; t[7] += x[14]; t[8] += x[15]; t[9] += x[16]; t[10] += x[17]; t[11] += x[18];
				if (DLRPage.shoots(x[10]) && typeof x[11] === "number") { shoot[0] += x[17]; shoot[1] += x[10] * x[17]; shoot[2] += x[11] * x[17]; }
			});
			// (a hero whose shots the game does not count: no rates rather than 0%)
			var kept = !hero && typeof stored === "function" ? stored(acc) : null, p = kept && kept.p;
			var out = { t: t, h: rows.map(function (x) { return [x[0], x[1]]; }) };
			out.acc = p && p.acc ? p.acc : shoot[0] ? [Math.round(shoot[1] / shoot[0] * 1e4) / 1e4, null] : null;
			out.hs = p && p.hs ? p.hs : shoot[0] ? [Math.round(shoot[2] / shoot[0] * 1e4) / 1e4, null] : null;
			return out;
		});
	}

	// ---------- cheat suspicion ----------
	// How far a player's last SUS_N matches are from what players of his rank do on the same heroes: shots that hit
	// heroes, headshots among them, how often his aim is far over the usual one, K/D, damage; and over all his matches
	// the wins and a sudden jump of the K/D. Each is measured in the spread among real players, worked out beforehand
	// from deadlock-api's public data dump (scripts/gen_sus_ref.py), so only this one player's matches are asked for;
	// the score is their weighted sum put on a 0-99 scale. There are no known
	// cheaters behind it, so it says how unusual the numbers are, no more; without unusual shooting it stays low.
	// per hero: hit share of the shots at heroes, headshots among the hits, K/D, damage a minute, each at rank tier 6 and
	// how it goes with the tier (ln, a tier); then how far players' own aim and headshots on him spread (ln), and what a
	// single match's aim / headshot share reaches once in a thousand
	/*SUS*/
	var SUS_HERO = {1:[0.312,0.019,0.169,-0.009,1.10,0.008,938,0.003,0.17,0.18,0.663,0.424],2:[0.238,0.022,0.132,-0.008,1.02,0.033,1045,0.005,0.24,0.17,0.512,0.346],3:[0.287,0.023,0.147,-0.006,1.39,0.023,1090,0.017,0.17,0.17,0.536,0.389],4:[0.295,0.031,0.158,0.002,0.90,0.012,1225,-0.000,0.27,0.19,0.558,0.407],6:[0.267,0.024,0.167,0.006,0.95,0.002,810,-0.011,0.22,0.17,0.513,0.376],7:[0.249,0.013,0.140,-0.011,1.16,0.050,863,0.027,0.17,0.19,0.538,0.389],8:[0.193,0.017,0.158,-0.006,0.81,0.011,1051,-0.003,0.29,0.17,0.417,0.389],10:[0.318,0.034,0.208,0.001,0.92,0.026,1029,0.023,0.20,0.18,0.590,0.434],11:[0.255,0.028,0.208,0.008,0.82,0.008,717,-0.015,0.25,0.19,0.482,0.438],12:[0.201,0.031,0.161,0.007,0.73,0.013,681,0.003,0.25,0.17,0.427,0.381],13:[0.288,0.016,0.170,0.004,1.48,0.008,994,0.008,0.17,0.20,0.518,0.411],14:[0.375,0.022,0.281,-0.008,1.18,0.032,872,0.024,0.16,0.17,0.618,0.570],15:[0.222,0.042,0.171,0.025,0.92,0.009,922,-0.009,0.25,0.21,0.448,0.415],16:[0.228,0.026,0.133,-0.013,1.33,0.017,952,0.020,0.20,0.17,0.422,0.320],17:[0.244,0.043,0.173,-0.002,1.44,0.019,1046,0.019,0.21,0.13,0.451,0.393],18:[0.192,0.017,0.141,-0.002,0.86,-0.003,768,0.003,0.26,0.17,0.409,0.353],19:[0.379,0.046,0.135,-0.013,1.19,0.025,987,0.017,0.31,0.16,0.980,0.336],20:[0.245,0.027,0.136,0.004,0.83,0.041,742,0.028,0.25,0.19,0.457,0.344],25:[0.297,0.015,0.189,-0.008,1.17,0.019,968,0.010,0.18,0.18,0.509,0.423],27:[0.200,0.025,0.141,-0.012,1.09,0.020,972,0.020,0.32,0.17,0.483,0.374],31:[0.261,0.030,0.183,0.019,1.18,0.022,939,0.003,0.24,0.19,0.522,0.414],35:[0.251,0.044,0.200,0.008,0.86,0.049,853,0.036,0.28,0.17,0.514,0.430],50:[0.207,0.035,0.136,-0.001,1.06,0.047,1073,0.025,0.24,0.15,0.427,0.330],52:[0.375,0.026,0.162,-0.002,1.18,0.034,831,0.021,0.17,0.16,0.630,0.404],58:[0.238,0.022,0.151,-0.015,1.25,0.051,917,0.026,0.19,0.14,0.448,0.361],60:[0.189,0.014,0.144,-0.011,0.94,0.030,909,0.009,0.32,0.16,0.488,0.366],63:[0.327,0.029,0.170,-0.003,1.30,0.039,896,0.030,0.18,0.16,0.549,0.394],64:[0.206,0.024,0.197,-0.005,1.22,0.002,1084,0.009,0.18,0.13,0.368,0.387],65:[0.258,0.025,0.149,0.002,1.22,0.048,955,0.018,0.18,0.17,0.470,0.345],66:[0.231,0.013,0.164,-0.011,1.17,0.003,1037,0.003,0.24,0.16,0.452,0.371],67:[0.286,0.059,0.281,-0.001,0.72,0.005,778,-0.023,0.28,0.14,0.578,0.512],69:[0.330,0.044,0.270,0.001,0.92,0.018,804,0.005,0.21,0.16,0.573,0.544],72:[0.244,0.019,0.167,-0.008,0.96,0.013,870,-0.000,0.22,0.15,0.463,0.367],77:[0.215,0.034,0.233,-0.007,1.13,0.016,1053,0.019,0.28,0.14,0.459,0.492],78:[0.229,0.011,0.170,-0.013,1.31,0.006,1199,0.007,0.26,0.14,0.816,0.382],79:[0.263,0.040,0.241,0.009,0.78,0.014,622,-0.002,0.27,0.17,0.494,0.488],80:[0.405,0.029,0.168,-0.014,1.18,0.025,928,0.016,0.15,0.16,0.622,0.387],81:[0.313,0.034,0.316,-0.023,1.04,0.054,1092,0.025,0.20,0.10,0.533,0.600],84:[0.208,0.027,0.168,-0.005,0.80,0.017,984,-0.002,0.25,0.15,0.404,0.364],85:[0.257,0.049,0.211,0.001,0.98,0.015,1001,0.010,0.33,0.18,0.527,0.478],86:[0.277,0.057,0.233,-0.000,1.15,0.032,1032,0.022,0.24,0.16,0.505,0.500],87:[0.273,0.027,0.238,-0.002,0.62,0.001,562,0.002,0.28,0.17,0.543,0.491],88:[0.167,0.034,0.187,-0.003,1.14,0.015,964,0.006,0.24,0.12,0.331,0.380]};
	var SUS_SD = {aim:0.199,head:0.143,kd:0.333,dmg:0.167,rep:0.177,jump:0.249}, SUS_REP = 0.131;
	/*END SUS*/
	var SUS_N = 50, SUS_MIN = 15, SUS_SHOTS = 200, SUS_FAR = 1.3, SUS_MID = 8, SUS_WIDE = 1.5, SUS_V = 5;
	var SUS_W = { aim: 1, head: 1, rep: 0.6, kd: 0.7, dmg: 0.3, wr: 0.5, jump: 0.4 };

	// rows: [hero, seconds, k, d, damage, shots at heroes, hits, headshots]; hist: compact history, newest first; tier 1-11
	function suspicion(rows, hist, tier) {
		var t = Math.max(1, Math.min(11, tier || 6)) - 6;
		function usual(h, i) { return h[i] * Math.exp(h[i + 1] * t); }
		var n = 0, shots = 0, hits = 0, eHits = 0, heads = 0, eHeads = 0, k = 0, d = 0, eKd = 0, dmg = 0, eDmg = 0, mins = 0, far = 0, sdAim = 0, sdHead = 0, wild = 0, wildOn = {}, up = 0, sumLn = 0, on = {};
		rows.forEach(function (r) {
			var h = SUS_HERO[r[0]];
			if (!h || !(r[5] >= SUS_SHOTS) || !(r[1] > 0)) return;
			// (a beam's ten thousand shots count no more than a rifle's match)
			var w = Math.min(r[5], 2500) / r[5], aim = usual(h, 0);
			n++;
			shots += r[5] * w; hits += r[6] * w; eHits += r[5] * w * aim;
			heads += r[7] * w; eHeads += r[6] * w * usual(h, 2);
			k += r[2]; d += r[3]; eKd += usual(h, 4);
			dmg += r[4]; mins += r[1] / 60; eDmg += r[1] / 60 * usual(h, 6);
			if (r[6] / r[5] / aim > SUS_FAR) far++;
			if (r[6] > r[5] * aim) up++;
			sumLn += Math.log(Math.max(0.05, r[6] / r[5] / aim));
			on[r[0]] = 1;
			sdAim += r[5] * w * aim * h[8]; sdHead += r[5] * w * aim * h[9];
			if (r[6] / r[5] > h[10] || (r[6] >= 60 && r[7] / r[6] > h[11])) {
				wild++;
				wildOn[r[0]] = 1;
			}
		});
		if (n < SUS_MIN) return { few: 1, n: n, v: SUS_V };
		sdAim /= eHits; sdHead /= eHits;
		eKd /= n;
		function ln(a, b) { return b > 0 ? Math.log(Math.max(0.05, a / b)) : 0; }
		var x = { aim: ln(hits, eHits), head: ln(heads, eHeads), kd: ln((k + 3) / (d + 3), eKd), dmg: ln(dmg, eDmg), rep: far / n - SUS_REP, jump: 0 };
		// all matches: wins, and the K/D before the last ones
		var g = 0, wins = 0, k0 = 0, d0 = 0, k1 = 0, d1 = 0;
		(hist || []).forEach(function (m) {
			if (!counted(m)) return;
			g++;
			wins += m[M.win] ? 1 : 0;
			if (typeof m[M.k] !== "number") return;
			if (g <= SUS_N) { k1 += m[M.k]; d1 += m[M.d]; } else { k0 += m[M.k]; d0 += m[M.d]; }
		});
		if (k0 > 150 && d0 > 150) x.jump = ln((k1 + 10) / (d1 + 10), (k0 + 10) / (d0 + 10));
		var sure = Math.sqrt(n / (n + 8)), z = { wr: g >= 30 ? (wins - g / 2) / Math.sqrt(g / 4 + Math.pow(0.035 * g, 2)) * sure : 0 };
		for (var key in x) z[key] = x[key] / (key === "aim" ? sdAim : key === "head" ? sdHead : SUS_SD[key]) * sure;
		z.rep *= SUS_SD.aim / sdAim;
		// the shooting counts up to 6 spreads each (aim under the usual takes a little off), all else together up to 6
		var CAP = { aim: 6, head: 6, rep: 4.5 }, shoot = 0, rest = 0, pts = {};
		for (var q in SUS_W) {
			pts[q] = SUS_W[q] * Math.min(CAP[q] || 4.5, Math.max(q === "aim" ? -1 : 0, z[q]));
			if (CAP[q]) shoot += pts[q]; else rest += pts[q];
		}
		// matches of a kind one in a thousand has: on several heroes that is no habit of playing one gun up close
		// (by their share: from a tenth of the matches on, in full from a half; a few such evenings happen to anyone)
		pts.wild = 7 * Math.min(1, Math.max(0, wild / n - 0.1) / 0.4) * (Object.keys(wildOn).length > 1 ? 1 : 0.3);
		z.wild = wild > 1 ? 9 : 0;
		// better than usual on nearly every one of very many heroes: people are good on the few they play. No proof: 1 in 20 of
		// those who play that many heroes shoot so too, so it stays under 70 alone
		function ramp(v, a, b) { return Math.max(0, Math.min(1, (v - a) / (b - a))); }
		var many = Object.keys(on).length;
		pts.wide = 6 * ramp(many, 11, 18) * ramp(up / n, 0.65, 0.83) * ramp(sumLn / n, 0.1, 0.2) * ramp(x.head, -0.08, 0.04);
		z.wide = pts.wide >= 1.5 ? 9 : 0;
		// both at once 1.4 times the usual for his heroes and rank: the shots that hit heroes and the headshots (1 player in 700)
		pts.both = 5 * ramp(hits / eHits, 1.3, 1.4) * ramp(heads / eHeads, 1.3, 1.4);
		z.both = pts.both >= 1.5 ? 9 : 0;
		// (kills, wins and damage back unusual shooting up; alone they are a strong player among weaker ones)
		var aimed = shoot + pts.wild + pts.wide + pts.both;
		var s = Math.round(100 / (1 + Math.exp((SUS_MID - aimed - Math.min(6, rest, 1.5 + Math.max(0, aimed))) / SUS_WIDE)));
		function p1(v) { return (v * 100).toFixed(1); }
		function p0(v) { return String(Math.round(v * 100)); }
		var says = {
			aim: [p1(hits / shots), p1(eHits / shots)], head: [p1(heads / Math.max(1, hits)), p1(eHeads / Math.max(1, hits))],
			wild: [String(wild), String(n)], wide: [p0(up / n), "50"], both: [(hits / eHits).toFixed(1) + " / " + (heads / Math.max(1, eHeads)).toFixed(1), "1 / 1"], rep: [p0(far / n), p0(SUS_REP)], kd: [(k / Math.max(1, d)).toFixed(2), eKd.toFixed(2)],
			dmg: [String(Math.round(dmg / mins)), String(Math.round(eDmg / mins))],
			wr: [p0(wins / Math.max(1, g)), "50"], jump: [(k1 / Math.max(1, d1)).toFixed(2), (k0 / Math.max(1, d0)).toFixed(2)]
		};
		// what stands out (over 1.3 of the usual spread), the most telling first
		var why = Object.keys(pts).filter(function (a) { return z[a] >= 1.3; }).sort(function (a, b) { return pts[b] - pts[a]; })
			.map(function (a) { return [a, says[a][0], says[a][1]]; });
		return { s: Math.min(99, s), n: n, w: why.slice(0, 7), v: SUS_V };
	}

	// deadlock-api's end numbers of a player's last matches (one request, about 20 KB), as suspicion() takes them; two
	// asking at once share it, and it is kept SUS_ROWS_MS (scored again once his history is here); fresh: past that
	var susAsked = {}, SUS_ROWS_MS = 10 * 60 * 1000;
	function susRows(acc, fresh) {
		var kept = susAsked[acc];
		if (kept && !(kept.susDone && (fresh || Date.now() - kept.susDone > SUS_ROWS_MS))) return kept;
		var p = susAsked[acc] = DLRPage.get("/v1/matches/metadata?account_ids=" + acc + "&only_filtered_players=true&include_player_final_stats=true&include_info=true" +
			"&match_mode=ranked,unranked&game_mode=normal&order_by=start_time&order_direction=desc&limit=" + SUS_N, "sus").catch(function (e) {
			// (404: no such matches)
			return /404/.test(String(e)) ? [] : Promise.reject(e);
		}).then(function (list) {
			return (list || []).map(function (m) {
				var p = (m.players || []).filter(function (x) { return String(x.account_id) === String(acc); })[0], f = p && p.final_stats;
				var c = (f && f.custom_user_stats) || {}, a = "Enemy Hero Accuracy##";
				return f ? [p.hero_id, m.duration_s || 0, num(f.kills), num(f.deaths), num(f.player_damage), num(c[a + "Shots"]), num(c[a + "Hits"]), num(c[a + "Headshots"])] : [0];
			});
		});
		p.then(function () { p.susDone = Date.now(); }, function () { delete susAsked[acc]; });
		return p;
	}
	// hist: his compact history (null: not here yet), badge: his rank when the history does not tell it
	function suspect(rows, hist, badge) {
		var ranked = (hist || []).filter(function (m) { return m[M.badge] > 0; })[0], b = ranked ? ranked[M.badge] : badge || 0;
		var d = suspicion(rows, hist, Math.floor(b / 10));
		// (h: 0, told without his history: to be told again with it)
		d.h = hist ? 1 : 0;
		return d;
	}
	// whether a score taken at (ms) still holds: this formula's, and nothing played since (deadlock-api takes a while to
	// have a match: within PLAYED_LAG_S of one the score is taken anew, but not more often than every SUS_AGAIN_MS)
	var SUS_AGAIN_MS = 45 * MIN;
	function susHolds(d, at, hist) {
		var m = hist && hist[0], end = m ? m[M.t] + m[M.dur] : 0, age = Date.now() - at;
		return !!d && d.v === SUS_V && age < PLAYED_MS && (at / 1000 > end + PLAYED_LAG_S || age < SUS_AGAIN_MS);
	}

	// ---------- teammates / opponents ----------

	// Steam names (and friends) of players: asked STEAM_CHUNK at a time (each answer carries every one's friends: one
	// for 60 players is ~0.5 MB, which a slow or cut line may never get whole), names kept (NAMES_KEY, NAMES_MAX, the
	// newest) so a failed answer still has the ones known before
	var STEAM_CHUNK = 15, NAMES_KEY = "dlr_pv_names", NAMES_MAX = 3000;
	// (failed(): some of the answers did not come)
	function steamProfiles(accs, failed) {
		if (!accs.length) return Promise.resolve({});
		var parts = [];
		for (var i = 0; i < accs.length; i += STEAM_CHUNK) parts.push(accs.slice(i, i + STEAM_CHUNK));
		return Promise.all(parts.map(function (ids) {
			return api("/v1/players/steam?account_ids=" + ids.join(",")).then(function (list) { return list || []; }, function () { if (failed) failed(); return []; });
		})).then(function (lists) {
			var known = (DLRPage.read(NAMES_KEY, 365 * DAYMS) || {}).m || {};
			var by = {}, got = 0;
			lists.forEach(function (list) {
				list.forEach(function (p) {
					by[p.account_id] = { n: p.personaname || "", f: (p.friends || []).map(function (x) { return x.account_id; }) };
					if (p.personaname) { known[p.account_id] = [p.personaname, Date.now()]; got++; }
				});
			});
			accs.forEach(function (a) { if (!(by[a] && by[a].n) && known[a]) by[a] = { n: known[a][0], f: by[a] ? by[a].f : [], old: 1 }; });
			if (got) {
				var keys = Object.keys(known);
				if (keys.length > NAMES_MAX) keys.sort(function (a, b) { return known[a][1] - known[b][1]; }).slice(0, keys.length - NAMES_MAX).forEach(function (k) { delete known[k]; });
				DLRPage.write(NAMES_KEY, { m: known });
			}
			return by;
		});
	}

	// { r: [[account, name, games, wins, last played together, friend]], s: [party games, party wins, solo games, solo
	// wins] (side "with") , b: [name, games, wins] best duo }
	function mates(acc, side, season, old) {
		var key = "dlr_pv_mt_2_" + acc + "_" + side + "_" + seasonKey(season);
		return untilPlayed(acc, key, 15 * MIN, function () {
			return loadMates(acc, side, season).then(function (d) {
				// (part of the matches did not come: a whole one from before beats it, as when nothing came)
				var c = d.lost ? DLRPage.read(key, PLAYED_MS) : null;
				delete d.lost;
				return c && c.d && !c.d.miss ? Promise.reject("part") : d;
			});
		}, old);
	}

	// Who queued together: deadlock-api only tells it of players whose Steam friends are public (same_party), so a
	// private profile looked as if every game was alone. The matches themselves tell too: someone met PARTY_MIN times
	// or more in the same team, (almost) never in the other one, and in matches right after one another (a pause of
	// PARTY_PAUSE_S at most), a fifth of them at least. (Against players with public friends: the same games, 1332 by
	// this and 1312 by the friends.)
	var PARTY_MIN = 4, PARTY_PAUSE_S = 45 * 60;
	function regulars(mates, enemies, mh) {
		var against = {}, at = {}, order = mh.slice().sort(function (a, b) { return a[M.t] - b[M.t]; });
		(enemies || []).forEach(function (x) { against[x.enemy_id] = x.matches_played; });
		order.forEach(function (m, i) { at[m[M.id]] = i; });
		return (mates || []).filter(function (x) {
			var n = x.matches_played, runs = 0, s;
			if (n < PARTY_MIN || n < 4 * (against[x.mate_id] || 0)) return false;
			s = (x.matches || []).map(function (id) { return at[id]; }).filter(function (i) { return i !== undefined; }).sort(function (a, b) { return a - b; });
			for (var i = 1; i < s.length; i++) {
				var p = order[s[i - 1]];
				if (s[i] === s[i - 1] + 1 && order[s[i]][M.t] - p[M.t] - p[M.dur] < PARTY_PAUSE_S) runs++;
			}
			return runs >= Math.max(2, n / 5);
		});
	}

	function loadMates(acc, side, season) {
		var q = rangeQuery(seasonRange(season)), path = "/v1/players/" + acc, miss = 0, lost = 0;
		// (part of it did not come: shown, but asked for again soon)
		function none() { miss = lost = 1; return []; }
		var mine = history(acc, false).catch(function () { return { d: none() }; });
		var req = side !== "with" ? api(path + "/enemy-stats?min_matches_played=2" + q) :
			Promise.all([api(path + "/mate-stats?same_party=true&min_matches_played=2" + q), api(path + "/mate-stats?min_matches_played=" + PARTY_MIN + q).catch(none),
				api(path + "/enemy-stats?min_matches_played=2" + q).catch(none), mine]).then(function (r) {
				var list = (r[0] || []).slice(), have = {};
				list.forEach(function (x) { have[x.mate_id] = 1; });
				return list.concat(regulars(r[1], r[2], r[3].d).filter(function (x) { return !have[x.mate_id]; }));
			});
		var load = req.then(function (list) {
			return (list || []).map(function (x) { return [side === "with" ? x.mate_id : x.enemy_id, x.matches_played, x.wins || 0, x.matches || []]; })
				.sort(function (a, b) { return b[1] - a[1]; });
		});
		return Promise.all([load, mine]).then(function (r) {
			// (every one counts for the games in a party, the 60 met most are listed)
			var whole = r[0], list = whole.slice(0, 60), mh = r[1].d, startOf = {};
			mh.forEach(function (m) { startOf[m[M.id]] = m[M.t]; });
			return steamProfiles([Number(acc)].concat(list.map(function (x) { return x[0]; })), function () { miss = 1; }).then(function (by) {
				var friends = {};
				((by[acc] || {}).f || []).forEach(function (id) { friends[id] = 1; });
				var rows = list.map(function (x) {
					var t = 0;
					x[3].forEach(function (id) { if (startOf[id] > t) t = startOf[id]; });
					return [x[0], ((by[x[0]] || {}).n || String(x[0])).slice(0, 32), x[1], x[2], t, friends[x[0]] ? 1 : 0];
				});
				var out = { r: rows, miss: miss, lost: lost };
				if (side === "with") {
					var r0 = seasonRange(season), party = {};
					whole.forEach(function (x) { x[3].forEach(function (id) { party[id] = 1; }); });
					var s = [0, 0, 0, 0];
					mh.forEach(function (m) {
						if (!counted(m) || (r0 && (m[M.t] < r0[0] || (r0[1] && m[M.t] >= r0[1])))) return;
						if (party[m[M.id]]) { s[0]++; s[1] += m[M.win]; } else { s[2]++; s[3] += m[M.win]; }
					});
					out.s = s;
					var best = rows.filter(function (x) { return x[2] >= 10; }).sort(function (a, b) { return b[3] / b[2] - a[3] / a[2]; })[0];
					// [name, games, wins, account]
					out.b = best ? [best[1], best[2], best[3], best[0]] : null;
				}
				return out;
			});
		});
	}

	// ---------- rank history ----------
	// one season's rank, match by match, for the profile's native chart: { s: season shown, ss: seasons with ranked
	// matches, p: [level after each match, oldest first] (level = (tier-1)*6 + subrank-1 + share of the subrank; at
	// most RH_MAX of them, evenly picked, the last always kept), b: [first badge, last badge] }
	var RH_MAX = 120;
	function rankHistory(acc, season) {
		return Promise.all([history(acc, false), DLRPage.loadSeasons()]).then(function (r) {
			var pts = [], seen = {};
			r[0].d.forEach(function (m) {
				if (m[M.mode] !== 4 || !(m[M.badge] > 0) || !m[M.t] || seen[m[M.id]]) return;
				seen[m[M.id]] = 1;
				pts.push([m[M.t], m[M.badge], m[M.delta] || 0]);
			});
			pts.sort(function (x, y) { return x[0] - y[0]; });
			var kept = typeof stored === "function" ? stored(acc) : null, g = kept && kept.g;
			var all = DLRPage.curve(pts, g ? [g[0], g[1]] : null), ss = [];
			all.forEach(function (x) { if (ss.indexOf(x[3]) < 0) ss.push(x[3]); });
			var cur = ss.indexOf(season) >= 0 ? season : ss[ss.length - 1] || 0;
			var mine = all.filter(function (x) { return x[3] === cur; }), step = Math.max(1, mine.length / RH_MAX), out = [];
			for (var i = 0; i < mine.length; i += step) out.push(mine[Math.floor(i)]);
			if (mine.length && out[out.length - 1] !== mine[mine.length - 1]) out.push(mine[mine.length - 1]);
			// the season's ranked numbers: [games, wins, kills, deaths, assists, rank points won in all, longest win streak,
			// rank points of the best match, longest loss streak, the streak now (+wins / -losses in a row)]
			var st = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], run = 0, lost = 0;
			r[0].d.filter(function (m) { return m[M.mode] === 4 && m[M.t] && DLRPage.seasonAt(m[M.t]).n === cur; })
				.sort(function (x, y) { return x[M.t] - y[M.t]; }).forEach(function (m) {
					st[0]++;
					if (m[M.win]) { st[1]++; run++; lost = 0; if (run > st[6]) st[6] = run; } else { lost++; run = 0; if (lost > st[8]) st[8] = lost; }
					st[9] = run ? run : -lost;
					st[2] += m[M.k] || 0; st[3] += m[M.d] || 0; st[4] += m[M.a] || 0;
					st[5] += m[M.delta] || 0;
					if ((m[M.delta] || 0) > st[7]) st[7] = m[M.delta];
				});
			// the chart's points (one per ranked match of the season, oldest first, as rank-history.html draws them) with
			// their matches: [match id, hero, win, rank points, k, d, a, badge after, placement, demotion protection used,
			// souls, start]
			var byT = {};
			r[0].d.forEach(function (m) { if (m[M.mode] === 4 && m[M.t]) byT[m[M.t]] = m; });
			var hm = mine.map(function (x) {
				var m = byT[x[0]];
				return m ? [m[M.id], m[M.hero], m[M.win], m[M.delta], m[M.k], m[M.d], m[M.a], x[2], m[M.cal], m[M.prot], m[M.nw], x[0]] :
					[0, 0, -1, null, 0, 0, 0, x[2], 0, 0, 0, x[0]];
			});
			return { s: cur, ss: ss, p: out.map(function (x) { return Math.round(x[1] * 100) / 100; }), b: out.length ? [out[0][2], out[out.length - 1][2]] : [0, 0], st: st, hm: hm };
		});
	}

	return { M: M, history: history, rankHistory: rankHistory, matches: matches, streaks: streaks, row: row, summary: summary, builds: builds, ahead: ahead, packItems: packItems, itemList: itemList, keptBuilds: keptBuilds, mvps: mvps, moreBuilds: moreBuilds, keepCap: keepCap, capOf: capOf, single: single, upload: upload, uploadDue: uploadDue, heroStats: heroStats,
		stats: stats, susRows: susRows, suspect: suspect, susHolds: susHolds, suspicion: suspicion, mates: mates, regulars: regulars, counted: counted, keepHistory: keepHistory, readKept: readKept,
		keepNatives: keepNatives, natives: natives, withNatives: withNatives, dayCounts: dayCounts,
		itemCards: itemCards, compactItem: compactItem };
})();
