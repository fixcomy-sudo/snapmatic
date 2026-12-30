// Service Worker Snapmatic: показывает уведомления в браузере (в т.ч. Android Chrome)
// и открывает нужную публикацию или обрабатывает кнопки звонка. Работает без сервера.
//
// Pulse Web (1.4.0): в браузере нет фонового сервиса, но есть Service Worker.
// Он умеет просыпаться по Periodic Background Sync (Chrome/Android, установленная
// PWA), иногда — по обычному событию push от браузера (если он когда-нибудь
// появится). По пробуждению SW берёт из IndexedDB локальный конфиг (ключ, друзья,
// курсор since), быстро подключается к релеям Nostr, проверяет подписи Schnorr,
// расшифровывает NIP-04, догоняет пропущенные звонки/сообщения и показывает
// уведомления. Ключ не покидает устройство и в сеть не отправляется.
self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });

// Fetch-обработчик нужен браузерам для установки сайта как приложения (PWA).
// Пропускаем запросы к сети без агрессивного кэша, чтобы обновления сайта
// подхватывались сразу, а свежие данные релеев и Blossom не устаревали.
//
// Зеркало на jsDelivr (для сетей, где GitHub Pages недоступен): CDN отдаёт
// .html как text/plain, поэтому навигацию оборачиваем в text/html и берём
// файлы мимо кэша браузера (на самом CDN кэш сбрасывается при публикации).
const PULSE_CDN_MIRROR = /(^|\.)jsdelivr\.net$/i.test(self.location.hostname || '');
function mirrorHtml(text) {
  return new Response(text, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
async function mirrorNavigate(url) {
  let base;
  try { base = new URL('./', self.registration.scope); } catch { base = new URL('./', self.location.href); }
  const path = url.pathname;
  const scopePath = base.pathname;
  const rel = path.startsWith(scopePath) ? path.slice(scopePath.length) : '';
  const indexUrl = new URL('./index.html', base).href;
  let target = indexUrl;
  // index.html, корень и pulse-shell.svg (стартовая ссылка зеркала) сразу
  // отдают приложение как HTML — даже если Service Worker уже активен.
  if (rel && !/^index\.html?$/i.test(rel) && !/^pulse-shell\.svg$/i.test(rel)) target = url.href;
  try {
    let res = await fetch(target, { cache: 'no-store' });
    // Неизвестный путь внутри приложения — отдаём index.html.
    if (!res.ok && target !== indexUrl) {
      target = indexUrl;
      res = await fetch(target, { cache: 'no-store' });
    }
    if (!res.ok) return res;
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    const isHtml = /\.html?$/i.test(new URL(target).pathname) || ct.includes('text/plain');
    if (!isHtml || ct.includes('text/html')) return res;
    return mirrorHtml(await res.text());
  } catch {
    return mirrorHtml('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Snapmatic</title><body style="font-family:system-ui,sans-serif;background:#0d1117;color:#f2f4f7;padding:32px;text-align:center"><h2>Snapmatic</h2><p>Нет сети для загрузки страницы. Проверьте подключение и обновите.</p><p><a style="color:#f08a24" href="./index.html">Повторить</a></p></body>');
  }
}
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  if (PULSE_CDN_MIRROR) {
    if (req.mode === 'navigate') { event.respondWith(mirrorNavigate(url)); return; }
    event.respondWith(fetch(req, { cache: 'no-store' }));
    return;
  }
  event.respondWith(fetch(req));
});

// ---------------------------------------------------------------------------
//  Web Push (если браузер когда-либо доставит push-событие)
// ---------------------------------------------------------------------------
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : '' }; }
  const title = String(data.title || 'Snapmatic').slice(0, 120);
  const body = String(data.body || '').slice(0, 300);
  const postId = /^[0-9a-f]{64}$/i.test(String(data.postId || '')) ? String(data.postId).toLowerCase() : '';
  event.waitUntil(self.registration.showNotification(title, {
    body,
    tag: String(data.tag || 'snapmatic').slice(0, 80),
    icon: './icon-192.png',
    badge: './icon-192.png',
    data: { postId },
  }));
});

// ---------------------------------------------------------------------------
//  Pulse Web: криптография Nostr на чистом JS (BigInt + WebCrypto AES/SHA)
// ---------------------------------------------------------------------------
const PULSE_DB = 'snapmatic-pulse';
const PULSE_D = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const PULSE_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const PULSE_GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
const PULSE_GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;
const PULSE_HEX = /^[0-9a-f]{64}$/;
const PULSE_CALL_ID = /^c?[A-Za-z0-9_.-]{1,128}$/;
const PULSE_SEEN_MAX = 600;
const PULSE_RACE = 3;
const PULSE_RACE_MS = 4200;
const PULSE_HOLD_MS = 1800;
const PULSE_FALLBACK_RELAYS = [
  'wss://nos.lol', 'wss://relay.snort.social', 'wss://relay.primal.net',
  'wss://offchain.pub', 'wss://140.f7z.io', 'wss://relay.qstr.app',
];

const pmod = (a, m = PULSE_D) => { const r = a % m; return r >= 0n ? r : r + m; };
const pb = (h) => BigInt('0x' + h);
function phex(n, len = 64) { let s = pmod(n).toString(16); while (s.length < len) s = '0' + s; return s; }
function pbytes(h) { const s = String(h || ''); const out = new Uint8Array(s.length >> 1); for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16); return out; }
function phexFromBytes(b) { let s = ''; for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0'); return s; }
function ppow(a, e, m = PULSE_D) { let r = 1n; a = pmod(a, m); while (e > 0n) { if (e & 1n) r = (r * a) % m; a = (a * a) % m; e >>= 1n; } return r; }
function pinv(a, m = PULSE_D) {
  let lm = 1n, hm = 0n, low = pmod(a, m), high = m;
  while (low > 1n) {
    const r = high / low;
    let nm = hm - lm * r; hm = lm; lm = nm;
    const nh = high - low * r; high = low; low = nh;
    if (low < 0n) { low = -low; lm = -lm; }
    lm = pmod(lm, m);
  }
  return lm;
}
function pAdd(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a[0] === b[0]) {
    if (pmod(a[1] + b[1]) === 0n) return null;
    const l = pmod((3n * a[0] * a[0]) * pinv(2n * a[1]));
    const x = pmod(l * l - 2n * a[0]);
    return [x, pmod(l * (a[0] - x) - a[1])];
  }
  const l = pmod((b[1] - a[1]) * pinv(b[0] - a[0]));
  const x = pmod(l * l - a[0] - b[0]);
  return [x, pmod(l * (a[0] - x) - a[1])];
}
function pMul(k, p) {
  let r = null; let a = p; let e = pmod(k, PULSE_N);
  while (e > 0n) { if (e & 1n) r = pAdd(r, a); a = pAdd(a, a); e >>= 1n; }
  return r;
}
function pLiftX(x) {
  if (x <= 0n || x >= PULSE_D) return null;
  const c = pmod(x * x * x + 7n);
  let y = ppow(c, (PULSE_D + 1n) >> 2n);
  if (pmod(y * y) !== c) return null;
  if (y & 1n) y = PULSE_D - y;
  return [x, y];
}

async function psha256(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return new Uint8Array(d);
}
async function pTaggedHash(tag, ...parts) {
  const th = await psha256(new TextEncoder().encode(tag));
  const buf = new Uint8Array(64 + parts.reduce((n, p) => n + p.length, 0));
  buf.set(th, 0); buf.set(th, 32);
  let off = 64;
  for (const p of parts) { buf.set(p, off); off += p.length; }
  return psha256(buf);
}
async function pSchnorrVerify(sigHex, msgBytes, pubHex) {
  try {
    if (!/^[0-9a-f]{128}$/.test(sigHex) || !PULSE_HEX.test(pubHex) || !msgBytes) return false;
    const r = pb(sigHex.slice(0, 64));
    const s = pb(sigHex.slice(64));
    const pk = pLiftX(pb(pubHex));
    if (r >= PULSE_D || s >= PULSE_N || !pk) return false;
    const e = pb(phexFromBytes(await pTaggedHash('BIP0340/challenge', pbytes(phex(r)), pbytes(pubHex), msgBytes))) % PULSE_N;
    const sG = pMul(s, [PULSE_GX, PULSE_GY]);
    const eP = pMul((PULSE_N - e) % PULSE_N, pk);
    const R = pAdd(sG, eP);
    if (!R || (R[1] & 1n) === 1n || R[0] !== r) return false;
    return true;
  } catch { return false; }
}
async function pVerifyEvent(ev) {
  try {
    if (!ev || typeof ev !== 'object' || ev.kind !== 4) return false;
    if (!PULSE_HEX.test(String(ev.pubkey || '').toLowerCase())) return false;
    if (!PULSE_HEX.test(String(ev.id || '').toLowerCase())) return false;
    if (!/^[0-9a-f]{128}$/i.test(String(ev.sig || ''))) return false;
    if (!Number.isFinite(Number(ev.created_at)) || typeof ev.content !== 'string' || ev.content.length > 100000) return false;
    if (!Array.isArray(ev.tags)) return false;
    const pre = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
    const id = phexFromBytes(await psha256(new TextEncoder().encode(pre)));
    if (id !== String(ev.id).toLowerCase()) return false;
    return await pSchnorrVerify(String(ev.sig).toLowerCase(), pbytes(id), String(ev.pubkey).toLowerCase());
  } catch { return false; }
}
function pEcdhX(privHex, pubHex) {
  try {
    const pk = pLiftX(pb(pubHex));
    if (!pk) return null;
    const R = pMul(pb(privHex), pk);
    if (!R) return null;
    return pbytes(phex(R[0]));
  } catch { return null; }
}
function pB64(s) {
  const bin = atob(String(s || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function pNip04Decrypt(privHex, pubHex, content) {
  try {
    const parts = String(content || '').split('?iv=');
    if (parts.length !== 2) return '';
    const iv = pB64(parts[1]);
    const ct = pB64(parts[0]);
    if (iv.length !== 16 || !ct.length || ct.length % 16 !== 0) return '';
    const shared = pEcdhX(privHex, pubHex);
    if (!shared) return '';
    const key = await crypto.subtle.importKey('raw', shared, { name: 'AES-CBC' }, false, ['decrypt']);
    const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, ct);
    return new TextDecoder().decode(plain);
  } catch { return ''; }
}

// ---------------------------------------------------------------------------
//  Pulse Web: IndexedDB-конфиг и уведомления
// ---------------------------------------------------------------------------
function pIdbOpen() {
  return new Promise((resolve, reject) => {
    let req;
    try { req = indexedDB.open(PULSE_DB, 1); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => { try { if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv'); } catch { /* ignore */ } };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb'));
  });
}
async function pIdbGet(key) {
  const db = await pIdbOpen();
  try {
    return await new Promise((resolve, reject) => {
      try {
        const tx = db.transaction('kv', 'readonly');
        const rq = tx.objectStore('kv').get(key);
        rq.onsuccess = () => resolve(rq.result);
        rq.onerror = () => reject(rq.error || new Error('get'));
      } catch (e) { reject(e); }
    });
  } finally { try { db.close(); } catch { /* ignore */ } }
}
async function pIdbPut(key, value) {
  const db = await pIdbOpen();
  try {
    await new Promise((resolve, reject) => {
      try {
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('put'));
        tx.onabort = () => reject(tx.error || new Error('abort'));
      } catch (e) { reject(e); }
    });
  } finally { try { db.close(); } catch { /* ignore */ } }
}

async function pRelayUrls(cfg) {
  const out = []; const seen = new Set();
  const add = (u) => {
    if (typeof u !== 'string' || !/^wss:\/\/[^\s]+$/i.test(u) || u.length > 140) return;
    const n = u.replace(/\/$/, '');
    if (!seen.has(n)) { seen.add(n); out.push(n); }
  };
  for (const u of Array.isArray(cfg.relays) ? cfg.relays : []) add(u);
  try {
    const r = await fetch('./relays.json', { cache: 'no-store' });
    if (r.ok) { const list = await r.json(); for (const u of Array.isArray(list) ? list : []) add(u); }
  } catch { /* офлайн-кэш / нет файла */ }
  for (const u of PULSE_FALLBACK_RELAYS) add(u);
  return out;
}

/**
 * Гонка релеев: одновременно открываем до PULSE_RACE кандидатов; первый, кто
 * ответил EOSE по нашей подписке, становится основным. Остальные закрываем.
 * Если он оборвался до конца удержания — берём следующего из очереди.
 */
async function pCollect(relayUrls, me, since, opts) {
  const budgetMs = Math.max(5000, Number(opts && opts.budgetMs) || 24000);
  const deadline = Date.now() + budgetMs;
  const seen = new Set();
  let relayCursor = 0;
  let relayBatches = 0;
  let best = { got: 0, lat: 0, url: '' };
  const filter = { kinds: [4], '#p': [me], since: Math.max(0, Number(since) || 0), limit: 120 };

  const tryBatch = async (urls, holdMs) => {
    if (!urls.length) return { ok: false, events: [], alive: false };
    return await new Promise((resolve) => {
      const racers = [];
      let finished = false;
      let winner = null;
      let holdTimer = null;
      let raceTimer = null;
      const cleanupLosers = (keep) => {
        for (const r of racers) {
          if (r === keep) continue;
          try { r.ws && r.ws.close(); } catch { /* ignore */ }
        }
      };
      const finish = (alive) => {
        if (finished) return;
        finished = true;
        clearTimeout(raceTimer); clearTimeout(holdTimer);
        if (winner) {
          const w = winner;
          setTimeout(() => { try { w.ws && w.ws.close(); } catch { /* ignore */ } }, 50);
          resolve({ ok: true, events: w.events, alive, url: w.url, openMs: w.openMs });
        } else {
          for (const r of racers) { try { r.ws && r.ws.close(); } catch { /* ignore */ } }
          resolve({ ok: false, events: [], alive: false });
        }
      };
      const startOne = (url) => {
        let ws;
        const r = { url, ws: null, events: [], openMs: 0, startedAt: Date.now(), failed: false };
        racers.push(r);
        try { ws = new WebSocket(url); } catch { r.failed = true; checkAllFailed(); return; }
        r.ws = ws;
        ws.onopen = () => {
          if (finished && winner !== r) { try { ws.close(); } catch { /* ignore */ } return; }
          r.openMs = Date.now() - r.startedAt;
          try { ws.send(JSON.stringify(['REQ', 'pulse', filter])); } catch { /* ignore */ }
        };
        ws.onmessage = (m) => {
          let msg;
          try { msg = JSON.parse(String(m.data)); } catch { return; }
          if (!Array.isArray(msg)) return;
          if (msg[0] === 'EVENT' && msg[1] === 'pulse' && msg[2]) {
            if (finished && winner !== r) return;
            r.events.push(msg[2]);
            if (!winner) {
              winner = r;
              cleanupLosers(r);
              clearTimeout(raceTimer);
              holdTimer = setTimeout(() => finish(true), holdMs);
            }
          } else if (msg[0] === 'EOSE' && msg[1] === 'pulse') {
            if (finished && winner !== r) return;
            if (!winner) {
              winner = r;
              cleanupLosers(r);
              clearTimeout(raceTimer);
            }
            if (winner === r) finish(true);
          } else if (msg[0] === 'CLOSED' && msg[1] === 'pulse') {
            r.failed = true;
            try { ws.close(); } catch { /* ignore */ }
            if (!winner) checkAllFailed();
          }
        };
        ws.onerror = () => { r.failed = true; if (!winner) checkAllFailed(); };
        ws.onclose = () => { r.failed = true; if (!winner) checkAllFailed(); };
      };
      const checkAllFailed = () => {
        if (finished) return;
        if (racers.length >= urls.length && racers.every((r) => r.failed)) finish(false);
      };
      const take = Math.min(PULSE_RACE, urls.length);
      for (let i = 0; i < take; i++) startOne(urls[i]);
      raceTimer = setTimeout(() => finish(false), PULSE_RACE_MS);
    });
  };

  while (Date.now() < deadline && seen.size < 400) {
    const urls = [];
    while (urls.length < PULSE_RACE && relayCursor < relayUrls.length) {
      const u = relayUrls[relayCursor++];
      if (u) urls.push(u);
    }
    if (!urls.length) break;
    const hold = Math.max(0, Math.min(PULSE_HOLD_MS, deadline - Date.now() - 800));
    const res = await tryBatch(urls, hold);
    relayBatches++;
    if (!res.ok) continue;
    best = { got: best.got + res.events.length, lat: res.openMs, url: res.url };
    for (const ev of res.events) {
      if (ev && typeof ev.id === 'string' && !seen.has(ev.id)) { seen.add(ev.id); opts.onEvent(ev); }
    }
    // Первый успешный релей уже дал историю; если событий мало — добираем
    // со следующей тройки, но не дольше трёх удачных троек за одно окно.
    if (res.alive && (res.events.length >= 8 || relayBatches >= 3)) break;
  }
  return { ...best, count: seen.size };
}

// ---------------------------------------------------------------------------
//  Pulse Web: обработка событий (звонки, сообщения)
// ---------------------------------------------------------------------------
const PULSE_TEXT = {
  ru: { photo: 'Фото', video: 'Видео', voice: 'Голосовое сообщение', call: 'Входящий звонок', msg: (n) => `${n} новых сообщений` },
  en: { photo: 'Photo', video: 'Video', voice: 'Voice message', call: 'Incoming call', msg: (n) => `${n} new messages` },
};

function pName(cfg, pk) {
  const n = cfg.names && cfg.names[pk] && cfg.names[pk].n;
  const clean = String(n || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').replace(/^@+/, '').trim().slice(0, 32);
  return '@' + (clean || (pk.slice(0, 8) + '…'));
}
function pPreview(T, data) {
  if (data.type === 'image') return T.photo;
  if (data.type === 'video') return T.video;
  if (data.type === 'voice') return T.voice;
  return String(data.text != null ? data.text : '').replace(/\s+/g, ' ').trim().slice(0, 140) || '…';
}

/**
 * Догоняет события с релеев и показывает уведомления. Если открыто видимое окно
 * приложения, уведомления не показываем (интерфейс сам обновит чат/звонок), но
 * курсор всё равно двигаем — после закрытия вкладки ничего не потеряется.
 */
async function pRun(mode) {
  let cfg;
  try { cfg = await pIdbGet('cfg'); } catch { return; }
  if (!cfg || cfg.off || !PULSE_HEX.test(String(cfg.me || '')) || !PULSE_HEX.test(String(cfg.sk || ''))) return;
  let windows = [];
  try { windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }); } catch { windows = []; }
  const visible = windows.some((c) => c.visibilityState === 'visible');
  const me = String(cfg.me).toLowerCase();
  const sk = String(cfg.sk).toLowerCase();
  const friends = new Set((Array.isArray(cfg.friends) ? cfg.friends : []).map((x) => String(x).toLowerCase()).filter((x) => PULSE_HEX.test(x)));
  const blocked = new Set((Array.isArray(cfg.blocked) ? cfg.blocked : []).map((x) => String(x).toLowerCase()));
  const banned = new Set((Array.isArray(cfg.banned) ? cfg.banned : []).map((x) => String(x).toLowerCase()));
  const seen = new Set((Array.isArray(cfg.seen) ? cfg.seen : []).filter((x) => PULSE_HEX.test(String(x))).slice(-PULSE_SEEN_MAX));
  if (banned.has(me)) return;
  const L = cfg.lang === 'en' ? PULSE_TEXT.en : PULSE_TEXT.ru;
  const now = Math.floor(Date.now() / 1000);
  const since = Math.max(0, Math.min(Number(cfg.since) || now - 3600, now + 60));
  const dmBurst = new Map(); // peer -> { items:[], timer, name }
  const pending = []; // уведомления, ждём короткую паузу на склейку сообщений
  let cursor = Number(cfg.since) || 0;
  const earlier = Date.now();
  const budgetMs = mode === 'warm' ? 60000 : 26000;

  const flushBurst = (peer) => {
    const b = dmBurst.get(peer);
    if (!b) return;
    dmBurst.delete(peer);
    if (!b.items.length) return;
    pending.push({
      title: b.name || pName(cfg, peer),
      body: b.items.length === 1 ? b.items[0] : L.msg(b.items.length),
      tag: 'snapmatic-dm-' + peer,
    });
  };

  const onEvent = (ev) => {
    // Вся тяжёлая проверка асинхронная; складываем в цепочку, чтобы сохранить порядок.
    chain = chain.then(async () => {
      try {
        const id = String(ev.id || '').toLowerCase();
        if (!PULSE_HEX.test(id) || seen.has(id)) return;
        const from = String(ev.pubkey || '').toLowerCase();
        if (!PULSE_HEX.test(from) || from === me) return;
        const created = Number(ev.created_at) || 0;
        if (created < since - 5 || created > now + 900) return;
        if (blocked.has(from) || banned.has(from)) return;
        const tags = Array.isArray(ev.tags) ? ev.tags : [];
        if (!tags.some((t) => Array.isArray(t) && t[0] === 'p' && String(t[1] || '').toLowerCase() === me)) return;
        if (!(await pVerifyEvent({ ...ev, pubkey: from, id }))) return;
        const plain = await pNip04Decrypt(sk, from, ev.content);
        if (!plain) return;
        let data;
        try { data = JSON.parse(plain); } catch { return; }
        if (!data || typeof data !== 'object') return;
        if (data.app === 'snapmatic-call' && Number(data.v) === 1) {
          if (!friends.has(from) || blocked.has(from) || banned.has(from)) return;
          const callId = PULSE_CALL_ID.test(String(data.callId || '')) ? String(data.callId) : '';
          const action = String(data.action || '');
          if (!callId || !['offer', 'decline', 'hangup', 'cancel'].includes(action)) return;
          // В seen попадают только принятые события от друзей: чужие и
          // мусорные не раздувают состояние и не двигают курсор.
          seen.add(id);
          if (created > cursor) cursor = created;
          if (action === 'offer') {
            if (created < now - 110) return;
            const entry = { kind: 'call', callId, from, created, name: pName(cfg, from), body: L.call };
            pending.push({
              kind: 'call', callId,
              title: entry.name,
              body: entry.body,
              tag: 'snapmatic-call-' + callId,
              data: { callAction: 'incoming', callId },
              requireInteraction: true,
              actions: [{ action: 'accept', title: cfg.lang === 'en' ? 'Accept' : 'Принять' }, { action: 'decline', title: cfg.lang === 'en' ? 'Decline' : 'Отклонить' }],
            });
            callOffers.set(callId, entry);
          } else {
            callOffers.delete(callId);
            pending.push({ kind: 'cancel-call', callId });
          }
          return;
        }
        if (data.app !== 'snapmatic' || Number(data.v) !== 1) return;
        if (blocked.has(from) || banned.has(from)) return;
        if (!friends.has(from)) return;
        const type = String(data.type || '');
        if (type === 'text' || type === 'image' || type === 'video' || type === 'voice') {
          seen.add(id);
          if (created > cursor) cursor = created;
          let b = dmBurst.get(from);
          if (!b) { b = { items: [], timer: null, name: pName(cfg, from) }; dmBurst.set(from, b); }
          b.items.push(pPreview(L, data));
          if (b.timer) clearTimeout(b.timer);
          b.timer = setTimeout(() => flushBurst(from), 900);
        }
      } catch { /* ignore */}
    });
  };
  let chain = Promise.resolve();
  const callOffers = new Map();

  try {
    const relayUrls = await pRelayUrls(cfg);
    if (relayUrls.length) await pCollect(relayUrls, me, since, { budgetMs, onEvent });
    await chain.catch(() => {});
    for (const peer of [...dmBurst.keys()]) {
      const b = dmBurst.get(peer);
      if (b && b.timer) clearTimeout(b.timer);
      flushBurst(peer);
    }
    if (!visible) {
      for (const n of pending) {
        try {
          if (n.kind === 'cancel-call') {
            try { await self.registration.getNotifications({ tag: 'snapmatic-call-' + n.callId }).then((l) => l.forEach((x) => x.close())); } catch { /* ignore */ }
            continue;
          }
          const opts = {
            body: String(n.body || '').slice(0, 240),
            tag: String(n.tag || 'snapmatic').slice(0, 80),
            icon: './icon-192.png',
            badge: './icon-192.png',
            data: n.data || {},
            renotify: false,
          };
          if (n.requireInteraction) opts.requireInteraction = true;
          if (n.actions) opts.actions = n.actions;
          await self.registration.showNotification(String(n.title || 'Snapmatic').slice(0, 120), opts);
        } catch { /* нет разрешения на уведомления */ }
      }
    }
  } catch { /* сеть недоступна — попробуем в следующий раз */ }

  try {
    const next = {
      ...cfg,
      since: Math.max(cursor || Number(cfg.since) || 0, now - 7 * 24 * 3600),
      seen: [...seen].slice(-PULSE_SEEN_MAX),
      lastCheckAt: Date.now(),
      lastMode: mode,
      lastLatency: 0,
      lastResult: 'ok',
    };
    await pIdbPut('cfg', next);
  } catch { /* ignore */ }
}

let pulseRunning = null;
let pulsePendingMode = '';
function pulseKick(mode) {
  if (pulseRunning) { pulsePendingMode = pulsePendingMode || mode; return pulseRunning; }
  pulseRunning = (async () => {
    let m = mode;
    for (let i = 0; i < 2 && m; i++) {
      const nextMode = m;
      m = '';
      try { await pRun(nextMode); } catch { /* ignore */ }
      if (pulsePendingMode) { m = pulsePendingMode; pulsePendingMode = ''; }
      else if (nextMode === 'warm' && pulseRunning) { /* остаёмся в цикле ожидания сообщений */ }
    }
  })().finally(() => { pulseRunning = null; });
  return pulseRunning;
}

// "Тёплое окно": пока страница открыта и видима, SW иногда поддерживает соединение
// с релеями, чтобы после сворачивания вкладки/экрана события уже были под рукой.
self.addEventListener('message', (event) => {
  const d = event.data || {};
  if (d.type === 'snapmatic-pulse-sync') {
    try { event.waitUntil(pulseKick('warm')); } catch { /* ignore */ }
  } else if (d.type === 'snapmatic-pulse-now') {
    try { event.waitUntil(pulseKick('now')); } catch { /* ignore */ }
  }
});

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'snapmatic-pulse') event.waitUntil(pulseKick('periodic'));
});

self.addEventListener('sync', (event) => {
  if (event.tag === 'snapmatic-pulse-sync') event.waitUntil(pulseKick('sync'));
});

// ---------------------------------------------------------------------------
//  Клик по уведомлению и кнопки звонка
// ---------------------------------------------------------------------------
self.addEventListener('notificationclick', (event) => {
  const notification = event.notification;
  const data = notification?.data || {};
  notification.close();
  const callId = PULSE_CALL_ID.test(String(data.callId || '')) ? String(data.callId) : '';
  if (data.callAction === 'incoming' && callId) {
    const action = event.action === 'accept' || event.action === 'decline' ? event.action : 'open';
    event.waitUntil((async () => {
      const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of all) {
        try {
          await client.focus();
          client.postMessage({ type: 'snapmatic-call-action', action, callId });
          return;
        } catch { /* пробуем следующее окно */ }
      }
      // Окна нет — открываем приложение; для «Принять»/«Отклонить» передаём
      // действие через адресную строку (main.js прочитает ?call=...&callId=...).
      let target = './';
      if (action !== 'open') {
        const u = new URL('./', self.registration.scope);
        u.searchParams.set('call', action);
        u.searchParams.set('callId', callId);
        target = u.href;
      }
      if (self.clients.openWindow) await self.clients.openWindow(target);
    })());
    return;
  }
  const postId = data.postId || '';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      try {
        await client.focus();
        client.postMessage({ type: 'snapmatic-notification-click', postId });
        return;
      } catch { /* пробуем следующее окно */ }
    }
    if (self.clients.openWindow) await self.clients.openWindow('./');
  })());
});
