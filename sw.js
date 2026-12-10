// 由 scripts/build.mjs 生成，勿手改；改这里请改 src/sw.js。
//
// 存在的理由：EdgeOne Pages 给静态资源的响应头是
//   Cache-Control: public, max-age=0, must-revalidate
// 也就是浏览器每次都得回源校验，而边缘一个来回就是 1~2 秒。
// 本站是纯静态同人站，没有个性化内容，所以用 CacheStorage 自己做一层缓存：
//   · 页面导航：先给缓存，后台顺手更新（下次进来就是新版）
//   · 静态资源（js/css/json/图片）：缓存优先
//   · /api/ 一律走网络，绝不缓存
//
// 预缓存不放在 install 里：那会让「装上」这个动作被 400KB 的下载拖住，
// 期间页面还不受控。这里改成 activate 之后在后台慢慢填——当前页先受控，
// 等它填完，之后切页就都是本地读取了。
const VERSION = 'a4f9af2009';
const CACHE = 'zjtt-' + VERSION;
// 用户主动「下载离线包」写进这里：独立命名、activate 时不清理，重装浏览器才没
const OFFLINE = 'zjtt-offline-v1';
// 图片单独一份、版本号固定：发版不清它（图片文件名基本不变，每次发版重下几百张是纯浪费），
// 跟本地存档一样「打开过一次就留在本机」。内容换了同名图时靠下面的「超过 7 天后台刷新」自愈。
const IMG = 'zjtt-img-v1';
const IMG_RE = /\.(?:webp|png|jpe?g|gif|svg|ico|avif|woff2?|ttf)$/i;
const IMG_FRESH_MS = 7 * 864e5;
const PRECACHE = [
  "index.html",
  "offline.html",
  "manifest.webmanifest",
  "assets/app/icon-192.png",
  "assets/app/icon-512.png",
  "data/boot.json"
];

// 只读接口的本地缓存。以前 /api/ 一律直连：首页要打 5 个接口（health / board /
// stats / ratings / reviews），边缘每个来回 1~2 秒，二次打开也一样慢。
// 这些响应都是「大家看同一份」的公共数据，没有个性化内容，缓存一份完全没问题；
// 点赞数、留言板、账号、后台一律不进这张表（下面 apiTtl 返回 0 就是直连）。
// 命名不带版本号：发版不清它，否则每次上线用户都得重新等一遍接口。
const API = 'zjtt-api-v1';
const API_MAX = 80;
const API_RULES = [
  [/^\/api\/health$/, 60e3],
  [/^\/api\/stats$/, 120e3],
  [/^\/api\/board$/, 180e3],
  [/^\/api\/home\/ratings$/, 60e3],
  [/^\/api\/home\/reviews$/, 120e3],
  [/^\/api\/llsongs$/, 300e3],
  [/^\/api\/puzzles$/, 60e3],
];
function apiTtl(pathname) {
  for (const [re, ttl] of API_RULES) if (re.test(pathname)) return ttl;
  return 0;
}

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    // 老版本的缓存删掉之前，先把里面的图片搬进持久图片缓存，免得升级后全部重下
    try {
      const img = await caches.open(IMG);
      for (const k of keys.filter((k) => k.startsWith('zjtt-') && k !== CACHE && k !== OFFLINE && k !== IMG && k !== API && !k.startsWith('zjtt-img') && !k.startsWith('zjtt-api'))) {
        const old = await caches.open(k);
        for (const rq of await old.keys()) {
          if (!IMG_RE.test(new URL(rq.url).pathname)) continue;
          const key = new URL(rq.url); const id = key.origin + key.pathname;
          if (await img.match(id)) continue;
          const r = await old.match(rq);
          if (r && r.ok) await img.put(id, stamp(r));
        }
      }
    } catch (e) { /* 搬不过去就算了，用到时再下 */ }
    await Promise.all(keys.filter((k) => k !== CACHE && k !== OFFLINE && k !== IMG && k !== API).map((k) => caches.delete(k)));
    await self.clients.claim();
    // 后台把各页面的 HTML 与打包脚本填进缓存，失败不影响已经能用的部分
    const cache = await caches.open(CACHE);
    await Promise.allSettled(PRECACHE.map(async (url) => {
      const hit = await cache.match(url);
      if (hit) return;
      const res = await fetch(url, { cache: 'reload' });
      if (res && res.ok) await cache.put(url, res);
    }));
  })());
});

const STATIC_RE = /\.(?:js|mjs|css|json|webp|png|jpe?g|svg|gif|ico|woff2?|ttf)$/i;
// 子项目：自己迭代、文件名不带指纹，缓存优先会让老访客一直卡在旧版本，所以走网络优先
const SUBS = ['/idle/', '/deathreport/', '/casefile/'];
const isSub = (p) => SUBS.some((x) => p.startsWith(x));

// 离线包命中：用户明确「下载」过这一份，就按这一份跑（更新由 offline.html 重新下载覆盖）
async function offlineHit(req) {
  try {
    const cache = await caches.open(OFFLINE);
    return await cache.match(req, { ignoreSearch: true });
  } catch (e) {
    return null;
  }
}

// 离线包是哪一版：offline.html 下完会在包里写一份 /__offline-meta，带构建戳。
// 跟当前戳对不上 = 用户下的是老包。以前这里无条件先用包，结果是「网站发了新版，
// 只要用户下过离线包，打开永远还是几个月前那一版」——在线也看不到新内容。
const PACK_META = '/__offline-meta';
const PACK_TTL = 1000;
let packMemo = null;      // { at, stamp }

async function packStamp() {
  const now = Date.now();
  if (packMemo && now - packMemo.at < PACK_TTL) return packMemo.stamp;
  let stamp = '';
  try {
    const cache = await caches.open(OFFLINE);
    const r = await cache.match(PACK_META);
    if (r) stamp = (await r.json()).stamp || '';
  } catch (e) { stamp = ''; }
  packMemo = { at: now, stamp };
  return stamp;
}

// 告诉页面「本机离线包是旧版」。导航请求的 event.source 是 null（那一刻页面还不存在），
// 所以只能广播给已开的窗口；每个窗口按 client.id 记一次，免得每张图都弹一条。
const staleSent = new Map();
function warnStale(event, stamp) {
  self.clients.matchAll({ type: 'window' }).then((cs) => {
    if (staleSent.size > 60) staleSent.clear();
    for (const c of cs) {
      if (staleSent.get(c.id) === stamp) continue;
      staleSent.set(c.id, stamp);
      c.postMessage({ type: 'offline-stale', stamp, build: VERSION });
    }
  }).catch(() => {});
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;

  // 站内跳转预热：页面在悬停链接时发一个带 X-Prefetch 的 GET，把那一页 HTML 提前
  // 写进导航缓存，点进去就是本地读取（否则每次跳页都要等 1~2 秒的边缘往返）。
  if (req.headers.get('x-prefetch') === '1') { event.respondWith(warmPage(url)); return; }

  // 只读接口走本地缓存（见上面的 API_RULES），其余接口（点赞、留言、账号、后台）必须实时
  if (url.pathname.startsWith('/api/')) {
    if (apiTtl(url.pathname)) { event.respondWith(apiFirst(req, event, url)); return; }
    return;
  }

  event.respondWith(route(req, event, url));
});

// 预热一页 HTML：已经缓存过就直接回 204（不重复下载），否则抓一份塞进导航缓存。
// 缓存键用不带 query 的 pathname，跟 navigate() 的 ignoreSearch 匹配方式对齐。
async function warmPage(url) {
  const key = url.origin + url.pathname;
  let cache;
  try { cache = await caches.open(CACHE); } catch (e) { return new Response('', { status: 204 }); }
  const hit = await cache.match(key, { ignoreSearch: true });
  if (hit) return new Response('', { status: 204 });
  try {
    const res = await fetch(key, { cache: 'reload' });
    if (res && res.ok) await cache.put(key, res.clone());
    return res || new Response('', { status: 204 });
  } catch (e) {
    return new Response('', { status: 204 });
  }
}

// 只读接口：缓存优先，超过 TTL 就在后台刷一次（这次先给旧的，用户感觉不到）。
// 没缓存过才真的等网络；网络也挂了就回 503，页面本来就有「上次的数字」兜底。
async function apiFirst(req, event, url) {
  const ttl = apiTtl(url.pathname);
  let cache;
  try { cache = await caches.open(API); } catch (e) { return fetch(req); }
  const key = url.origin + url.pathname + url.search;
  const refresh = () => fetch(req).then(async (res) => {
    if (res && res.ok) {
      try { await cache.put(key, await stamp(res.clone())); await trimApi(cache); } catch (e) { /* 配额满了就算了 */ }
    }
    return res;
  }).catch(() => null);

  const hit = await cache.match(key);
  if (hit) {
    const at = Number(hit.headers.get('x-cached-at')) || 0;
    if (Date.now() - at > ttl) event.waitUntil(refresh());
    return hit;
  }
  const res = await refresh();
  if (res) return res;
  return new Response(JSON.stringify({ ok: false, error: 'offline' }), {
    status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// 条目上限：只读接口的 query 组合（每个游戏一条 reviews）会慢慢堆积，超了就按入缓存时间删最旧的
async function trimApi(cache) {
  const keys = await cache.keys();
  if (keys.length <= API_MAX) return;
  const rows = [];
  for (const k of keys) {
    const r = await cache.match(k);
    rows.push([k, Number(r && r.headers.get('x-cached-at')) || 0]);
  }
  rows.sort((a, b) => a[1] - b[1]);
  for (const [k] of rows.slice(0, rows.length - API_MAX)) await cache.delete(k);
}

// 给响应打上入缓存时间（自定义头），之后才知道这张图放了多久
function stamp(res) {
  const h = new Headers(res.headers);
  h.set('x-cached-at', String(Date.now()));
  return res.blob().then((b) => new Response(b, { status: 200, statusText: 'OK', headers: h }));
}

// 图片：缓存优先，永不过期地留在本机；超过 7 天的在后台悄悄刷新一次（不拖慢当前这次显示）
async function imageFirst(req, event, url) {
  // 键里带上 ?v=（构建/资源版本号）：图集、立绘换过之后是一个全新的键，
  // 不会被 7 天缓存里那份旧图冒名顶替（否则名字对了、图标却是上一个人的 —— 就是这里来的）。
  const key = url.origin + url.pathname + url.search;
  let cache;
  try { cache = await caches.open(IMG); } catch (e) { return fetch(req); }
  const hit = await cache.match(key);
  const refresh = () => fetch(url.href, { cache: 'reload' }).then(async (res) => {
    if (res && res.status === 200) await cache.put(key, await stamp(res));
  }).catch(() => {});
  if (hit) {
    const at = Number(hit.headers.get('x-cached-at')) || 0;
    if (Date.now() - at > IMG_FRESH_MS) event.waitUntil(refresh());
    return hit;
  }
  const res = await fetch(req);
  if (res && res.status === 200 && !req.headers.has('range')) {
    const copy = res.clone();
    event.waitUntil(stamp(copy).then((s) => cache.put(key, s)).catch(() => {}));
  }
  return res;
}

async function route(req, event, url) {
  // 离线页下载/更新离线包时带 ?dl=<构建戳>：这些请求必须直连网络。
  // 两个原因：① 走 offlineHit 会拿包里那份旧文件冒充「刚下的」，
  // 「重新下载」等于原地转圈；② 每个文件再往 CACHE 里存一份，等于写两遍，慢一倍。
  if (url.searchParams.has('dl')) return fetch(req);

  const isOfflinePage = /\/offline\.html$/i.test(url.pathname);
  const st = await packStamp();               // '' = 用户没下过离线包
  const stale = !!st && st !== VERSION;
  const offline = self.navigator.onLine === false;
  if (stale) warnStale(event, st);

  // 版本对得上的包直接命中（这就是「离线版」的意义）；断网时老包也照用。
  // offline.html 自己永远不查包：它要拿最新的清单和逻辑。
  if (st && (!stale || offline) && !isOfflinePage) {
    const off = await offlineHit(req);
    if (off) return off;
  }

  // 老包 + 有网：走线上内容（顺手把新版写进缓存），线上拿不到再退回包里那份
  if (stale && !offline) {
    const old = isOfflinePage ? null : await offlineHit(req);
    try {
      const fresh = await onlineRoute(req, event, url);
      if (fresh && fresh.status < 500) return fresh;
      return old || fresh;
    } catch (e) {
      if (old) return old;
      throw e;
    }
  }

  return onlineRoute(req, event, url);
}

async function onlineRoute(req, event, url) {
  if (req.mode === 'navigate') {
    // 子项目（idle/ / deathreport/ / casefile/）是独立迭代的：页面外壳很小，走网络拿最新的，
    // 免得「先给缓存」让老访客一直看到旧界面。离线时才回落到缓存。
    if (isSub(url.pathname)) return networkFirst(req, event);
    return navigate(req, event);
  }
  if (IMG_RE.test(url.pathname)) return imageFirst(req, event, url);
  if (STATIC_RE.test(url.pathname)) {
    // 子项目的脚本 / 数据文件名不带指纹，缓存优先会让老访客一直卡在旧版本
    // （旧数据里的钥令在本地已经删掉，图标就只剩一个问号）。所以它跟页面一样走网络优先。
    return isSub(url.pathname) ? networkFirst(req, event) : staticFirst(req);
  }
  return fetch(req);
}

async function navigate(req, event) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req, { ignoreSearch: true });
  const fresh = fetch(req).then((res) => {
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  });

  if (hit) {
    // 先给旧的（快），同时在后台把新的写进缓存
    event.waitUntil(fresh.catch(() => {}));
    return hit;
  }
  const res = await fresh.catch(() => null);
  if (res) return res;
  const fallback = await cache.match('index.html', { ignoreSearch: true });
  return fallback || new Response('离线，且这一页还没缓存。', {
    status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

async function networkFirst(req, event) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    // 先回落到自己所在子项目的首页，再回落站点首页
    const seg = new URL(req.url).pathname.split('/')[1];
    if (seg) {
      const own = await cache.match(`/${seg}/index.html`, { ignoreSearch: true });
      if (own) return own;
    }
    const fallback = await cache.match('index.html', { ignoreSearch: true });
    if (fallback) return fallback;
    return new Response('离线，且这一页还没缓存。', {
      status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function staticFirst(req) {
  const url = new URL(req.url);
  const cache = await caches.open(CACHE);

  // 离线版「检查更新」会给 data/offline.json 挂一个 ?t= 时间戳来绕过 HTTP 缓存。
  // 这种请求必须直连网络：走缓存就等于永远读到旧清单，永远提示「已经是最新」。
  if (/\/data\/offline\.json$/.test(url.pathname)) {
    try {
      return await fetch(req);
    } catch (err) {
      const old = await cache.match(url.origin + url.pathname);
      return old || Response.error();
    }
  }

  // 其余静态资源拿「路径」当缓存键，忽略 ?v=构建戳。
  // 脚本引用一律是 js/b/xxx.js?v=<构建戳>，按原始 URL 存的话，同一份 cache
  // 里会为每次发版多存一整套脚本；归一化之后一个文件只有一份。
  const key = url.origin + url.pathname;
  const hit = await cache.match(key);
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res && res.status === 200 && (res.ok || res.type === 'opaque')) cache.put(key, res.clone());
    return res;
  } catch (err) {
    const alt = await cache.match(key, { ignoreSearch: true });
    if (alt) return alt;
    throw err;
  }
}
