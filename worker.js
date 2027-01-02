/* Steadfast Charts - alert watcher for Cloudflare Workers (free plan).
   The database and the timer are set in wrangler.jsonc. There are no secrets in this file.*/
const APP_KEY = "__KEY__"; // when no key is filled in, the first app that connects is paired with this checker
/* ---- shared by the app and the cloud watcher: price feeds + alert rules ---- */
const TFMS = { "1m": 6e4, "5m": 3e5, "15m": 9e5, "1h": 36e5, "4h": 144e5, "1d": 864e5, "1w": 6048e5 };
const COOL = 3e5; // "every time" alerts rest 5 minutes after firing
async function getJSON(url, opt) {
  const c = new AbortController(), k = setTimeout(() => c.abort(), 9000);
  try {
    const r = await fetch(url, { ...opt, signal: c.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally { clearTimeout(k); }
}
const hlPost = body => getJSON("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const mondayOf = t => Math.floor((t - 3456e5) / 6048e5) * 6048e5 + 3456e5;
function toWeeks(days) {
  const out = [];
  for (const d of days) {
    const t = mondayOf(d.t), w = out[out.length - 1];
    if (w && w.t === t) { w.h = Math.max(w.h, d.h); w.l = Math.min(w.l, d.l); w.c = d.c; w.v += d.v; }
    else out.push({ ...d, t });
  }
  return out;
}
/* feed = [source, coin]. bs = Binance spot, bf = Binance futures, hl = Hyperliquid. Returns bars that open before `end`. */
async function fetchBars(feed, tf, n, end) {
  const [src, coin] = feed;
  if (src === "hl") {
    const day = tf === "1w", itv = day ? "1d" : tf, e = end || Date.now() + 1000;
    let s = e - n * TFMS[tf]; if (day) s = mondayOf(s);
    const rows = await hlPost({ type: "candleSnapshot", req: { coin, interval: itv, startTime: Math.max(0, Math.floor(s)), endTime: Math.floor(e - 1) } });
    if (!Array.isArray(rows)) throw new Error("no data for " + coin);
    const bars = rows.map(r => ({ t: r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.v })).filter(b => b.t < e);
    return day ? toWeeks(bars) : bars;
  }
  const q = `symbol=${encodeURIComponent(coin)}&interval=${tf}&limit=${Math.min(n, 1000)}${end ? "&endTime=" + Math.floor(end - 1) : ""}`;
  const urls = src === "bf" ? ["https://fapi.binance.com/fapi/v1/klines?"] : ["https://data-api.binance.vision/api/v3/klines?", "https://api.binance.com/api/v3/klines?"];
  let err;
  for (const u of urls) {
    try { return (await getJSON(u + q)).map(r => ({ t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] })); }
    catch (e) { err = e; }
  }
  throw err;
}
/* A line is [t0,p0,t1,p1]; its level carries on to the right for ever. */
const levelAt = (L, t) => L[1] + (t - L[0]) / (L[2] - L[0]) * (L[3] - L[1]);
/* Walks 1-minute bars after `since` and returns {t, level, price} for the first hit, or null.
   Uses highs and lows, so a wick between two checks still counts. */
function checkAlert(al, bars, since, startPrice) {
  let prev = null;
  for (const b of bars) {
    if (b.t + 6e4 <= since) continue;
    let lo = b.l, hi = b.h;
    if (b.t < since) { // bar was already running when the alert was set: ignore its earlier wicks
      if (prev === null) prev = startPrice ?? b.c;
      lo = Math.min(prev, b.c); hi = Math.max(prev, b.c);
    } else if (prev === null) prev = startPrice ?? b.o;
    const mid = b.t + 3e4, A = levelAt(al.g.a, mid);
    let hit = false, level = A;
    if (!al.g.b) {
      const up = (prev < A && hi >= A) || (prev >= A && lo < A && b.c >= A);
      const dn = (prev > A && lo <= A) || (prev <= A && hi > A && b.c <= A);
      hit = al.cond === "up" ? up : al.cond === "down" ? dn : up || dn;
    } else {
      const Z = levelAt(al.g.b, mid), top = Math.max(A, Z), bot = Math.min(A, Z), inn = x => x <= top && x >= bot;
      const left = hi > top || lo < bot;
      if (al.cond === "exit") { hit = inn(prev) ? left : lo <= top && hi >= bot && !inn(b.c); level = b.c > (top + bot) / 2 ? top : bot; }
      else { hit = inn(prev) ? left && inn(b.c) : lo <= top && hi >= bot; level = prev > top ? top : bot; }
    }
    if (hit) return { t: b.t, level, price: b.c };
    prev = b.c;
  }
  return null;
}
const alertSince = a => a.fired && a.fired >= a.armed ? a.fired + COOL : a.armed;
const alertLive = (a, now) => !!a && !a.del && a.on && !(a.rep === "once" && a.fired >= a.armed) && now >= alertSince(a);
const fmtP = (p, dec) => Number(p).toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
function alertTitle(a, level) {
  const w = { cross: "crossed", up: "crossed up", down: "crossed down", enter: "entered zone at", exit: "left zone at" }[a.cond] || "hit";
  return `${a.name} ${w} ${fmtP(level, a.dec)}`;
}
async function pushover(p, title, message, url) {
  const b = { token: p.token, user: p.user, title, message, priority: String(p.priority), sound: p.sound };
  if (+p.priority === 2) { b.retry = "30"; b.expire = "1500"; }
  if (url) { b.url = url; b.url_title = "Open chart"; }
  return fetch("https://api.pushover.net/1/messages.json", { method: "POST", body: new URLSearchParams(b) });
}
/* ---- setup rules ---- */
const HTF = { "1m": "15m", "5m": "1h", "15m": "4h", "1h": "4h", "4h": "1d", "1d": "1w", "1w": null };
function atrOf(b, n = 14) { let s = 0, k = 0; for (let i = Math.max(1, b.length - n); i < b.length; i++) { s += Math.max(b[i].h, b[i - 1].c) - Math.min(b[i].l, b[i - 1].c); k++; } return k ? s / k : 0; }
function swingsOf(b, k = 2) {
  const H = [], L = [];
  for (let i = k; i < b.length - k; i++) {
    let h = true, l = true;
    for (let j = 1; j <= k; j++) { if (!(b[i].h > b[i - j].h && b[i].h >= b[i + j].h)) h = false; if (!(b[i].l < b[i - j].l && b[i].l <= b[i + j].l)) l = false; }
    if (h) H.push({ i, p: b[i].h }); if (l) L.push({ i, p: b[i].l });
  }
  return { H, L };
}
function emaArr(b, n) { const o = []; let e = 0; b.forEach((x, i) => { e = i ? x.c * 2 / (n + 1) + e * (1 - 2 / (n + 1)) : x.c; o.push(e); }); return o; }
const mir = x => ({ t: x.t, o: -x.o, h: -x.l, l: -x.h, c: -x.c, v: x.v });
function biasOf(b) {
  if (!b || b.length < 40) return { d: 0, why: "not enough candles" };
  const { H, L } = swingsOf(b, 2), e8 = emaArr(b, 8), e33 = emaArr(b, 33), n = b.length - 1, h = H.slice(-2), l = L.slice(-2);
  let d = 0, why = "";
  if (h.length === 2 && l.length === 2) {
    if (h[1].p > h[0].p && l[1].p > l[0].p) { d = 1; why = "higher highs and higher lows"; }
    else if (h[1].p < h[0].p && l[1].p < l[0].p) { d = -1; why = "lower highs and lower lows"; }
  }
  if (H.length && b[n].c > H.at(-1).p) { d = 1; why = "closed above its last swing high"; }
  else if (L.length && b[n].c < L.at(-1).p) { d = -1; why = "closed below its last swing low"; }
  if (!d) { d = e8[n] > e33[n] ? 1 : -1; why = "mixed structure, EMA 8 " + (d > 0 ? "above" : "below") + " EMA 33"; }
  return { d, why };
}
const PB = { cross: 8, away: 1, touch: .1, brk: .3, fresh: 4, far: 1.5, body: .25 }; // limits in candles or in ATR (average candle range)
function evalLong(b, hd, R) {
  const n = b.length, i = n - 1, e8 = emaArr(b, 8), e33 = emaArr(b, 33), atr = atrOf(b) || 1e-9, x = b[i], gap = e8[i] - e33[i];
  const no = [[], [], [], [], []], ok = (r, c, why) => { if (!c) no[r].push(why); return c; };
  // S1: trend
  ok(0, gap > 0, "the EMAs point the other way"); ok(0, e33[i] > e33[i - 8], "EMA 33 is flat or turning");
  // S2: clear of the last cross
  let since = 0; while (since < 200 && i - since >= 0 && e8[i - since] > e33[i - since]) since++;
  ok(1, since > PB.cross, since ? `crossed only ${since} candles ago` : "not crossed yet"); ok(1, gap >= .15 * atr, "the EMAs are too close");
  // S5: price first moves away from EMA 33 in the trend, then comes back to it and holds
  let away = -1; for (let k = i - 1; k > Math.max(0, i - 60); k--) if (b[k].c >= e33[k] + PB.away * atr) { away = k; break; }
  let touch = -1; if (away >= 0) for (let k = away + 1; k <= i; k++) if (b[k].l <= e33[k] + PB.touch * atr) { touch = k; break; }
  let thru = 0, deep = false; if (touch >= 0) for (let k = touch; k <= i; k++) if (b[k].c < e33[k]) { thru++; if (e33[k] - b[k].c > PB.brk * atr) deep = true; }
  if (ok(4, away >= 0 && away > i - since, "price has not moved away from EMA 33 since the cross") && ok(4, touch >= 0, "price has not come back to EMA 33")) {
    ok(4, i - touch <= PB.fresh, `price has been sitting at EMA 33 for ${i - touch} candles`); ok(4, thru < 2 && !deep, "a candle closed through EMA 33, so it did not hold");
  }
  // S3: a real rejection candle, close to EMA 33
  const conf = k => { const q = b[k], rg = q.h - q.l, up = q.c > q.o && q.c > e33[k] && q.c > b[k - 1].c; return { up, real: up && (q.c - q.o >= PB.body * atr || (rg >= .5 * atr && Math.min(q.o, q.c) - q.l >= .5 * rg && q.h - q.c <= .25 * rg)) }; };
  const cf = conf(i), dist = (x.c - e33[i]) / atr; ok(2, cf.up, "no confirming close yet");
  if (cf.up) { ok(2, cf.real, "the candle is too small to be a rejection"); ok(2, dist <= PB.far, `the close is already ${dist.toFixed(1)} average candles away from EMA 33`); }
  if (touch >= 0) for (let k = touch; k < i; k++) if (conf(k).real) { ok(2, false, "this pullback already gave its signal"); break; }
  const out = { t: x.t, e33: e33[i], e8: e8[i], gap, atr, since, dist, no, rules: [!no[0].length, !no[1].length, !no[2].length, hd == null ? null : hd === 1, !no[4].length] };
  out.ok = out.rules.every(r => r !== false);
  if (touch >= 0) {
    let lo = Infinity; for (let k = Math.max(0, touch - 1); k <= i; k++) lo = Math.min(lo, b[k].l);
    out.entry = x.c; out.sl = lo - .1 * atr; out.risk = out.entry - out.sl; out.tp = out.entry + R * out.risk; out.R = R; out.touchT = b[touch].t; out.awayT = b[away].t;
    if (!(out.risk > 0)) out.ok = false;
  } else out.ok = false;
  return out;
}
function flipR(o) { for (const k of ["e33", "e8", "entry", "sl", "tp"]) if (o[k] != null) o[k] = -o[k]; o.gap = -o.gap; return o; }
function rulesAt(b, hd, R) {
  const L = { ...evalLong(b, hd, R), dir: 1 }, S = { ...flipR(evalLong(b.map(mir), hd == null ? null : -hd, R)), dir: -1 };
  return L.ok ? L : S.ok ? S : L.rules[0] ? L : S; // when nothing qualifies, show the side the EMAs point to
}

/* ---- setup alerts: all rules checked once, when a candle closes ---- */
const lastClosed = (tf, now) => tf === "1w" ? mondayOf(now) - TFMS[tf] : Math.floor(now / TFMS[tf]) * TFMS[tf] - TFMS[tf];
/* null = the closed candle has not arrived yet. ok = tell the person now. */
async function setupSignal(a, now) {
  if (a.kind === "candle") return candleSignal(a, now);
  if (a.kind === "conf") return confSignal(a, now);
  const T = TFMS[a.tf], want = lastClosed(a.tf, now), H = HTF[a.tf]; let bars, feed, err;
  for (const f of a.feeds) { try { bars = await fetchBars(f, a.tf, 300); feed = f; if (bars.length >= 120) break; } catch (e) { err = e; } }
  if (!bars) throw err || new Error("no prices");
  if (bars.length < 120) throw new Error("not enough candles");
  const closed = bars.filter(b => b.t + T <= now); if (!closed.length || closed[closed.length - 1].t < want) return null;
  let d = null;
  if (H) {
    const hb = await fetchBars(feed, H, 300);
    if (a.dirm === "structure") d = biasOf(hb.filter(b => b.t + TFMS[H] <= now)).d;
    else if (hb.length < 40) d = 0;
    else { const x = emaArr(hb, 8), y = emaArr(hb, 33); d = Math.sign(x[x.length - 1] - y[y.length - 1]); }
  }
  const r = rulesAt(closed, d, a.R), price = bars[bars.length - 1].c, moved = r.ok ? (price - r.entry) * r.dir / r.risk : 0;
  return { t: want, price, d, sig: r.ok ? r : null, ok: r.ok && moved > -1 && moved <= .5 && now - want - T <= Math.min(T, 9e5) };
}
/* Candle alerts: the last closed candle finished above its open (bullish) or below it (bearish). */
async function candleSignal(a, now) {
  const T = TFMS[a.tf], want = lastClosed(a.tf, now); let bars, err;
  for (const f of a.feeds) { try { bars = await fetchBars(f, a.tf, 4); if (bars.length) break; } catch (e) { err = e; } }
  if (!bars) throw err || new Error("no prices");
  const b = bars.find(x => x.t === want); if (!b) return null;
  const dir = Math.sign(b.c - b.o);
  return { t: want, price: bars[bars.length - 1].c, candle: b, ok: dir === a.dir && now - want - T <= Math.min(T, 9e5) };
}
/* Confirmed entry: price comes to the area (hi..lo), then the first candle that closes in the plan's direction is the entry.
   Without a stop of its own, the plan uses the low (long) or high (short) made since the area was reached. */
function confLevels(a, close, ext) { const e = close, s = a.sl || ext, r = (e - s) * a.dir; return { e, s, t: a.tp || (r > 0 && a.tr ? +(e + a.dir * a.tr * r).toFixed(a.dec) : 0) }; }
async function confSignal(a, now) {
  const T = TFMS[a.tf], want = lastClosed(a.tf, now), f = a.feeds[0], n = Math.min(1000, Math.ceil((now - a.armed) / T) + 3), all = await fetchBars(f, a.tf, n);
  const bars = all.filter(b => b.t + T > a.armed && b.t + T <= now); if (!bars.length || bars[bars.length - 1].t < want) return null;
  let ref = a.p0, on = false, ext = 0;
  for (const b of bars) {
    let lo = b.l, hi = b.h;
    if (b.t < a.armed && lo <= a.hi && hi >= a.lo) { // this candle was already running when the plan was saved: look only at what came after
let x = []; const end = b.t + T; for (const q of T > 144e5 ? ["5m", "1h"] : ["1m", "15m"]) { const Z = TFMS[q]; x = (await fetchBars(f, q, Math.min(1000, Math.ceil((end - a.armed) / Z) + 1), end)).filter(y => y.t > a.armed - Z && y.t < end); if (x.length) break; }
      lo = Math.min(b.c, ...x.map(y => y.l)); hi = Math.max(b.c, ...x.map(y => y.h));
    } else if (b.t < a.armed) { lo = hi = b.c; }
    lo = Math.min(lo, ref); hi = Math.max(hi, ref); ref = b.c;
    if (!on && lo <= a.hi && hi >= a.lo) on = true; if (!on) continue;
    ext = a.dir > 0 ? Math.min(ext || lo, lo) : Math.max(ext, hi);
    if (a.sl && (a.dir > 0 ? lo <= a.sl : hi >= a.sl)) return { t: want, ok: false, dead: true };
    if (Math.sign(b.c - b.o) === a.dir) return { t: want, price: all[all.length - 1].c, candle: b, ...confLevels(a, b.c, ext), ok: b.t === want && now - want - T <= Math.min(T, 9e5) };
  }
  return { t: want, ok: false, touched: on };
}
const setupDone = a => a.rep === "once" && a.sig > 0 && a.sig + TFMS[a.tf] > a.armed; // an "once" alert that has already rung
function setupText(a, s) {
  if (a.kind === "conf") {
    const f = p => fmtP(p, a.dec), L = a.dir > 0;
    return { title: `${L ? "LONG" : "SHORT"} ${a.name} confirmed on ${a.tf}`, text: `Price came to your area and the ${a.tf} candle closed ${L ? "bullish" : "bearish"}.\nEntry near ${f(s.e)}\nStop ${f(s.s)}${a.sl ? "" : ` (${L ? "low" : "high"} made in your area)`}${s.t ? `\nTarget ${f(s.t)}${a.tp ? "" : ` (${a.tr}R)`}` : ""}\nPrice now ${f(s.price)}` };
  }
  if (a.kind === "candle") {
    const b = s.candle, f = p => fmtP(p, a.dec);
    return { title: `${a.name} ${a.tf} candle closed ${a.dir > 0 ? "BULLISH" : "BEARISH"}`, text: `Open ${f(b.o)}, close ${f(b.c)} (${b.c >= b.o ? "+" : ""}${((b.c / b.o - 1) * 100).toFixed(2)}%)\nHigh ${f(b.h)}, low ${f(b.l)}\nPrice now ${f(s.price)}` };
  }
  const g = s.sig, L = g.dir > 0, f = p => fmtP(p, a.dec), H = HTF[a.tf];
  return { title: `${L ? "BUY" : "SELL"} ${a.name} ${a.tf}: all setup rules met`, text: `Entry near ${f(g.entry)} (market)\nStop loss ${f(g.sl)}\nTake profit ${f(g.tp)} (${g.R}R)\nPrice now ${f(s.price)}\nSkip it if price is ${L ? "above" : "below"} ${f(g.entry + g.dir * .5 * g.risk)}${H ? `\n${H} is ${s.d > 0 ? "bullish" : "bearish"}` : ""}` };
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization,content-type", "Access-Control-Allow-Methods": "POST,OPTIONS", "Access-Control-Max-Age": "86400" };
const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function init(DB) {
  await DB.prepare("CREATE TABLE IF NOT EXISTS alerts(id TEXT PRIMARY KEY, j TEXT, u INTEGER, armed INTEGER, fired INTEGER DEFAULT 0, price REAL)").run();
  await DB.prepare("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)").run();
  await DB.prepare("CREATE TABLE IF NOT EXISTS setups(id TEXT PRIMARY KEY, j TEXT, u INTEGER, chk INTEGER DEFAULT 0, sig INTEGER DEFAULT 0, last TEXT)").run();
}
const getMeta = async (DB, k) => { const r = await DB.prepare("SELECT v FROM meta WHERE k=?").bind(k).first(); return r ? JSON.parse(r.v) : null; };
const setMeta = (DB, k, v) => DB.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, JSON.stringify(v)).run();
const rowsToAlerts = rows => rows.map(r => ({ ...JSON.parse(r.j), fired: r.fired || 0, fp: r.price }));

/* Claims the alert first, so the app and the watcher can never both push it. */
async function fire(DB, a, level, price) {
  const now = Date.now(), old = a.fired || 0;
  const c = await DB.prepare("UPDATE alerts SET fired=?, price=? WHERE id=? AND fired=?").bind(now, level, a.id, old).run();
  if (!c.meta.changes) return false;
  if (a.push === false) return true;
  const p = await getMeta(DB, "push");
  if (!p || !p.user || !p.token) throw new Error("Pushover keys missing");
  let r;
  try { r = await pushover(p, alertTitle(a, level), `Price ${fmtP(price, a.dec)}${a.note ? "\n" + a.note : ""}`, a.url); }
  catch (e) { r = { ok: false, status: 599 }; }
  if (!r.ok) {
    if (r.status >= 500) await DB.prepare("UPDATE alerts SET fired=? WHERE id=? AND fired=?").bind(old, a.id, now).run(); // try again next check
    throw new Error("Pushover HTTP " + r.status);
  }
  return true;
}
async function check(DB, errs) {
  const { results } = await DB.prepare("SELECT * FROM alerts").all();
  const now = Date.now(), groups = new Map();
  for (const a of rowsToAlerts(results)) if (alertLive(a, now)) { const k = JSON.stringify(a.feeds); groups.has(k) ? groups.get(k).push(a) : groups.set(k, [a]); }
  await Promise.all([...groups].slice(0, 20).map(async ([k, list]) => {
    let bars = null, e;
    for (const f of JSON.parse(k)) { try { bars = await fetchBars(f, "1m", 12); if (bars.length) break; } catch (x) { e = x; } }
    if (!bars || !bars.length) { errs.push(list[0].name + ": " + (e ? e.message : "no prices")); return; }
    for (const a of list) {
      const fresh = !(a.fired && a.fired >= a.armed);
      const hit = checkAlert(a, bars, alertSince(a), fresh ? a.armP : undefined);
      if (hit) try { await fire(DB, a, hit.level, bars[bars.length - 1].c); } catch (x) { errs.push(x.message); }
    }
  }));
  return { symbols: groups.size, alerts: [...groups.values()].reduce((n, l) => n + l.length, 0) };
}
/* Claims a setup signal, so the app and the watcher send it only once. */
async function signal(DB, a, sig, m) {
  const old = await DB.prepare("SELECT sig,last FROM setups WHERE id=?").bind(a.id).first();
  const c = await DB.prepare("UPDATE setups SET sig=?, last=? WHERE id=? AND sig<?").bind(sig, JSON.stringify(m), a.id, sig).run();
  if (!c.meta.changes) return false;
  if (a.push === false) return true;
  const p = await getMeta(DB, "push");
  if (!p || !p.user || !p.token) throw new Error("Pushover keys missing");
  let r; try { r = await pushover(p, m.title, m.text, a.url); } catch (e) { r = { ok: false, status: 599 }; }
  if (r.ok) return true;
  if (r.status >= 500) { await DB.prepare("UPDATE setups SET sig=?, last=? WHERE id=? AND sig=?").bind(old.sig, old.last, a.id, sig).run(); const e = new Error("Pushover HTTP " + r.status); e.again = true; throw e; }
  throw new Error("Pushover HTTP " + r.status);
}
/* Setup alerts: each is checked once per closed candle, two per pass to stay inside the free plan. */
async function checkSetups(DB, errs) {
  const { results } = await DB.prepare("SELECT * FROM setups").all(), now = Date.now();
  const on = results.map(r => ({ ...JSON.parse(r.j), chk: r.chk || 0, sig0: r.sig || 0, sig: r.sig || 0 })).filter(a => a.on && !a.del && !setupDone(a));
  const due = on.map(a => ({ a, want: lastClosed(a.tf, now), T: TFMS[a.tf] })).filter(x => x.want > x.a.chk && x.want + x.T > x.a.armed && now - x.want - x.T > 2000).sort((x, y) => x.a.chk - y.a.chk).slice(0, 2);
  for (const { a, want, T } of due) {
    let done = true;
    try {
      const s = await setupSignal(a, now);
      if (!s) done = now - want - T > 3e5;
      else if (s.ok && s.t > a.sig0) await signal(DB, a, s.t, { ...setupText(a, s), at: Date.now() });
    } catch (e) { errs.push(a.name + " " + a.tf + " setup: " + e.message); done = !e.again && /^Pushover/.test(e.message) || now - want - T > 6e5; }
    if (done) await DB.prepare("UPDATE setups SET chk=? WHERE id=?").bind(want, a.id).run();
  }
  return on.length;
}
async function allowed(req, DB) {
  const got = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
  if (!APP_KEY.startsWith("__")) return got === APP_KEY;
  if (got.length < 32) return false;
  await DB.prepare("INSERT INTO meta(k,v) VALUES('key',?) ON CONFLICT(k) DO NOTHING").bind(JSON.stringify(got)).run();
  return (await getMeta(DB, "key")) === got;
}
/* The locked-phone test: sent by the timer, not by the app, so it proves that the whole chain works. */
async function pocketTest(DB) {
  const t = await getMeta(DB, "test"); if (!t || Date.now() < t) return;
  await DB.prepare("DELETE FROM meta WHERE k='test'").run();
  const p = await getMeta(DB, "push"); let err = "";
  if (!p || !p.user || !p.token) err = "Pushover keys missing";
  else try { const r = await pushover(p, "Pocket test: it works", "Your alerts reach you with the phone locked and the app closed."); if (!r.ok) err = "Pushover said: " + (await r.text()).slice(0, 200); } catch (e) { err = e.message; }
  await setMeta(DB, "tested", { at: Date.now(), err });
}
async function run(env) {
  await init(env.DB);
  let passes = 1;
  for (let i = 0; i < passes; i++) {
    if (i) await sleep(19000);
    try { await pocketTest(env.DB); } catch (e) { }
    const errs = [], s = await check(env.DB, errs); let setups = 0;
    try { setups = await checkSetups(env.DB, errs); } catch (e) { errs.push("setup alerts: " + e.message); }
    passes = s.symbols > 6 ? 1 : setups && s.symbols > 3 ? 2 : 3; // stay inside the free plan's 50 requests per run
    await setMeta(env.DB, "status", { last: Date.now(), ...s, setups, err: errs.slice(0, 4).join("; ") });
  }
}
export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(run(env)); },
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (req.method !== "POST") return new Response("Steadfast Charts watcher is running.", { headers: CORS });
    if (!env.DB) return reply({ error: "Database missing. Add a D1 binding with the variable name DB." }, 500);
    try {
      await init(env.DB);
      if (!await allowed(req, env.DB)) return reply({ error: "This checker belongs to another device. On that device press Copy link for my other device, and paste that link here." }, 401);
      const b = await req.json(), path = new URL(req.url).pathname;
      if (path === "/sync") {
        if (b.push) await setMeta(env.DB, "push", b.push);
        if (b.alerts && b.alerts.length) await env.DB.prepare(
          "INSERT INTO alerts(id,j,u,armed) SELECT json_extract(value,'$.id'), value, json_extract(value,'$.u'), json_extract(value,'$.armed') FROM json_each(?) WHERE true ON CONFLICT(id) DO UPDATE SET j=excluded.j,u=excluded.u,armed=excluded.armed WHERE excluded.u>alerts.u").bind(JSON.stringify(b.alerts)).run();
        await env.DB.prepare("DELETE FROM alerts WHERE json_extract(j,'$.del')=1 AND u<?").bind(Date.now() - 60 * 864e5).run();
        if (b.setups && b.setups.length) await env.DB.prepare(
          "INSERT INTO setups(id,j,u,sig) SELECT json_extract(value,'$.id'), value, json_extract(value,'$.u'), coalesce(json_extract(value,'$.sig'),0) FROM json_each(?) WHERE true ON CONFLICT(id) DO UPDATE SET j=excluded.j,u=excluded.u,sig=max(setups.sig,excluded.sig) WHERE excluded.u>setups.u").bind(JSON.stringify(b.setups)).run();
        await env.DB.prepare("DELETE FROM setups WHERE json_extract(j,'$.del')=1 AND u<?").bind(Date.now() - 60 * 864e5).run();
        const su = (await env.DB.prepare("SELECT id,sig,last FROM setups WHERE sig>0 AND last IS NOT NULL").all()).results;
        const { results } = await env.DB.prepare("SELECT id,fired,price FROM alerts WHERE fired>0").all();
        return reply({ ok: true, v: 5, now: Date.now(), setups: su, state: results, status: await getMeta(env.DB, "status"), tested: await getMeta(env.DB, "tested") });
      }
      if (path === "/fire") {
        const r = await env.DB.prepare("SELECT * FROM alerts WHERE id=?").bind(String(b.id)).first();
        if (!r) return reply({ ok: true, known: false });
        const a = rowsToAlerts([r])[0];
        if (!alertLive(a, Date.now())) return reply({ ok: true, known: true, sent: false });
        return reply({ ok: true, known: true, sent: await fire(env.DB, a, +b.level, +b.price) });
      }
      if (path === "/signal") {
        const r = await env.DB.prepare("SELECT * FROM setups WHERE id=?").bind(String(b.id)).first();
        if (!r) return reply({ ok: true, known: false });
        return reply({ ok: true, known: true, sent: await signal(env.DB, JSON.parse(r.j), +b.sig, { title: String(b.last.title).slice(0, 200), text: String(b.last.text).slice(0, 800), at: Date.now() }) });
      }
      if (path === "/test" && b.pocket) { await setMeta(env.DB, "test", Date.now() + 15000); return reply({ ok: true, now: Date.now() }); }
      if (path === "/test") {
        const p = await getMeta(env.DB, "push");
        if (!p || !p.user || !p.token) return reply({ error: "Save your Pushover keys first." }, 400);
        const r = await pushover(p, "Steadfast Charts test", "The cloud watcher can reach your iPhone.");
        return r.ok ? reply({ ok: true }) : reply({ error: "Pushover said: " + (await r.text()).slice(0, 200) }, 502);
      }
      return reply({ error: "Unknown address" }, 404);
    } catch (e) { return reply({ error: e.message }, 500); }
  }
};
