// 战报侦探 后端 —— 腾讯 EdgeOne Pages 版（Edge Functions + Blob 存储，KV 可选但默认不用）
//
// 为什么有这个版本：站点已经部署在 EdgeOne Pages 上（自定义域名 + 免费 SSL），
// 而 Waifly / Cloudflare 那套要么只有 http（https 页面调用会被 mixed content 拦掉），
// 要么授权登不上。放在 EdgeOne 里，接口和页面同源同证书，跨域问题直接消失。
//
// 代价：EdgeOne 只给 KV（键值）和 Blob，没有 SQL。所以原来 D1 里的 5 张表要拆成键：
//
//   SQL 表                     KV 键
//   likes(puzzle, voter)  →   lk_{题目hash}_{身份hash}   = '1'（存在即点过，天然去重）
//   likes 的 COUNT(*)     →   cnt_{题目hash}             = 数字（赞数）
//   likes 的每日额度       →   q_{身份hash}_{yyyyMMdd}   = 数字
//   游客按 IP 兜底         →   gi_{IPhash}_{yyyyMMdd}     = 数字
//   accounts(uid)         →   acct_{uidhash}             = JSON {doc, ver, at}
//   puzzles(id)           →   pz_{题目hash}              = JSON {payload…}
//   puzzles 列表/排序      →   meta_idx                  = JSON [{id, at}]，新的在前
//   claims(author,puzzle) →   cl_{uidhash}_{题目hash}    = 数字（已折银芯的赞数）
//   sessions(thash)       →   sess_{tokenhash}           = JSON {uid, name, at}
//   home_ratings(game,voter) → hragg_{game}                = JSON {n, sum}（综合分只存这两个数）
//                              hrv_{game}_{身份hash}        = JSON {stars, text, at}（一人一游戏一条）
//   home_bugs(id)          →   bug_{编号去横线}            = JSON {game, text, contact, ver, ua, at}
//   home_bugs 索引         →   bug_idx                     = JSON [编号…]，最新在前，只留 500 条
//   站点浏览               →   pv                          = JSON {t 总浏览, d 今天, n 今天浏览}
//   登录过本站的账号       →   usr_{uidhash}               = JSON {uid, name, at, seen}；usr_n 是计数
//   管理员                 →   admin_uid                   = uid（第一次由显示名「姜酒」认领后钉死）
//   赠礼（管理员发放）     →   grant_{id} / grant_idx / gm_{uidhash}
//
// KV 的两个脾气，改数据模型时必须顺着它：
//   1. 最终一致（跨节点最长 60 秒才看到别人的写）。所以「赞数」用计数器而不是
//      数 key，同一节点读自己的写是立刻可见的，正常使用看不出延迟。
//   2. 没有原子自增，读改写之间可能撞车。点赞量级很小，偶尔少记一个赞比
//      维护分布式锁划算；作者结算用的是「只升不降」的最大值，不会重复发钱。
//
// 存储用 Blob（免审核、部署时平台自动注入凭据，线上已实测可写）：
//            a) 平台注入（部署时把 {{PAGES_BLOB_DEPLOY_CREDENTIAL}} 换掉，零配置）
//            b) 自己在「项目设置 → 环境变量」里配 ZJTT_BLOB_TOKEN + ZJTT_BLOB_PROJECT
//            Blob 只有 set/get/delete/list，没有原子自增，语义和 KV 一致，
//            下面套一层 blobKV 抹平差异；读默认强一致，显示用的赞数走边缘缓存。
// KV 仍然保留实现（控制台绑命名空间即可），但**默认不启用**：它要白名单审核，
// 而且与 Blob 的数据互不相通，中途换库会让所有赞数像被清零。要换必须显式
// 配 ZJTT_STORE=kv。详见 storeOf()。
//
// 部署路径：edge-functions/api/[[default]].js  →  线上 /api/*，下面会自己剥掉 /api 前缀。

import { getStore as blobGetStore } from './_lib/pages-blob.js';
// 看报站的留言板 / 爱的节奏榜 / 访问统计原来是外部 Waline（跑在 Vercel 上），
// 2026-11-27 那个部署因免费额度超额被平台暂停（全路径 402 DEPLOYMENT_DISABLED），
// 这里补一层 Waline 协议兼容的接口，数据落到本站同一份 Blob。
import { handleWaline } from './_lib/waline.js';

// 本地用不到 EdgeOne CLI，就手写一个 KV 兜底，方便 node 直接跑测试
const LIKE_MAX = 10;              // 每人每天最多点赞数
const GUEST_IP_MAX = 40;          // 游客同一 IP 每天上限
const SESSION_TTL = 7 * 86400e3;  // token 校验结果缓存 7 天
const MAX_BODY = 512 * 1024;      // 请求体上限
const IDX_MAX = 300;              // 题库索引最多记多少条（超出丢最旧的）
const IDX_CAP = 300;

const DEFAULT_ORIGINS = [
  'https://z769018860.github.io',
  'https://morimens.qingdengbuyi.top',
  // 看报站（qdby_chinese）的 apex 域，留言板/节奏榜的请求从这儿发出
  'https://qingdengbuyi.top',
  'https://morimens-sumon.edgeone.dev',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

// ------------------------------------------------------------------ 基础工具
const dayKey = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const dayKeyFlat = () => dayKey().replace(/-/g, ''); // key 统一只用字母数字下划线：Blob 与 KV 都这么写最稳

const str = (v, max) => String(v == null ? '' : v).slice(0, max);

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 各命名空间加前缀再散列，避免「同一个字符串在不同表里算出同一个 key」
const phash = (id) => sha256('p:' + id);
const vhash = (voter) => sha256('v:' + voter);
const uhash = (uid) => sha256('u:' + uid);
const ihash = (ip) => sha256('i:' + ip);
const thash = (token) => sha256('t:' + token);

class HttpError extends Error {
  constructor(status, code, detail) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

function corsHeaders(origin, env) {
  const allow = String((env && env.ALLOWED_ORIGINS) || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const list = allow.length ? allow : DEFAULT_ORIGINS;
  const h = {
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Dev-Id,X-Device',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  // 桌面版（Electron）的页面挂在 app://local 下，跨域来调接口时 Origin 就是这个。
  // 这个协议只有我们自己打包的客户端会发，外部网页伪造不出可用的 app:// 源，
  // 所以直接放行；不放行的话桌面版登录/云存档/榜单全是跨域失败。
  const desktop = /^app:\/\/[a-z0-9.\-]+$/i.test(origin);
  // 预览域每次部署都会换（xxx.edgeone.dev），按后缀放行，别让预览页调不通
  const preview = /^https:\/\/[a-z0-9-]+\.(edgeone\.dev|edgeone\.app|edgeone\.run)$/i.test(origin);
  // 自家域名（看报 qingdengbuyi.top / 小游戏 morimens.qingdengbuyi.top）无条件放行：
  // 否则一旦控制台配了 ALLOWED_ORIGINS，DEFAULT_ORIGINS 就被整份顶掉，留言板会静默跨域失败。
  // 同时认 http：EdgeOne 不做 http→https 跳转，从 http 进来的人否则一样加载不出留言。
  const own = /^https?:\/\/([a-z0-9-]+\.)?qingdengbuyi\.top$/i.test(origin);
  if (origin && (local || desktop || own || preview || list.includes('*') || list.includes(origin))) {
    h['Access-Control-Allow-Origin'] = origin;
  }
  return h;
}

function reply(payload, status, cors) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...cors,
    },
  });
}

async function readJson(request, limit = MAX_BODY) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > limit) throw new HttpError(413, 'too_large');
  const text = await request.text();
  if (text.length > limit) throw new HttpError(413, 'too_large');
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object') throw new Error('not object');
    return v;
  } catch {
    throw new HttpError(400, 'bad_json');
  }
}

// EdgeOne 会把客户端 IP 放进这两处之一，都取不到就退回空串
const clientIp = (request) =>
  str(request.headers.get('EO-Connecting-IP')
    || request.headers.get('CF-Connecting-IP')
    || (request.headers.get('X-Forwarded-For') || '').split(',')[0], 64).trim();

// ---------------------------------------------------------------- 存储：KV 或 Blob
// 统一成 { get(key, opt), put(key, value), delete(key) }。
// opt.type='json' 取对象；opt.weak=true 表示「显示用，可以吃缓存」。
function looksLikeKV(x) {
  return Boolean(x) && typeof x.get === 'function' && typeof x.put === 'function';
}

// 把 Blob Store 包成 KV 语义。
// 差异只有三处：set→put 改名、get 的 type 参数同构（text/json 都支持）、
// 另加一致性开关（Blob 默认走边缘缓存，强一致会回源）。
function blobKV(store) {
  const cons = (opt) => (opt && opt.weak ? 'eventual' : 'strong');
  return {
    __kind: 'blob',
    async get(key, opt) {
      const type = opt && opt.type === 'json' ? 'json' : 'text';
      const v = await store.get(String(key), { type, consistency: cons(opt) });
      return v === undefined ? null : v;
    },
    async put(key, value) {
      await store.set(String(key), typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      await store.delete(String(key));
    },
    // 前缀列举：管理员要「全部注册用户」，只能靠 list。limit 直接透给 COS 的 max-keys。
    async list(prefix, limit = 1000) {
      // 一页放不下时（COS 的 max-keys / 平台分页）顺着游标继续翻，最多 10 页：
      // 只取第一页的话，用户一多后台就只显示一部分（59 人只列出 33 人就是这么丢的）
      const out = [];
      let cursor;
      for (let page = 0; page < 10 && out.length < limit; page++) {
        const r = await store.list({ prefix: prefix || undefined, limit, ...(cursor ? { cursor } : {}) });
        for (const b of (r && r.blobs) || []) out.push(String(b.key));
        const next = r && (r.cursor || r.nextCursor || r.next_cursor || r.nextMarker);
        const done = !r || r.hasMore === false || r.complete === true || r.truncated === false || r.isTruncated === false;
        if (!next || next === cursor || done) break;
        cursor = next;
      }
      return out.slice(0, limit);
    },
  };
}

// 按控制台里的变量名取 Blob；取不到返回 null（不抛，让上层给可读错误）
function blobOf(env) {
  const e = env || {};
  const name = String(e.ZJTT_BLOB_STORE || e.BLOB_STORE || 'zjtt');
  const token = String(e.ZJTT_BLOB_TOKEN || e.BLOB_TOKEN || '');
  const project = String(e.ZJTT_BLOB_PROJECT || e.BLOB_PROJECT || e.PAGES_PROJECT_ID || '');
  try {
    // 显式凭据优先（可控、可测）；否则交给平台注入的 deployCredential
    const store = token && project
      ? blobGetStore({ name, projectId: project, token })
      : blobGetStore(name);
    return store ? blobKV(store) : null;
  } catch {
    return null;   // 没有凭据：MISSING_ENVIRONMENT
  }
}

// KV 绑定探测：控制台里变量名怎么填都可能，这里挨个认一遍。
// 注意 EdgeOne 的绑定是「注入同名全局变量」（官方示例直接 my_kv.put()），
// 不一定出现在 env 上，所以两边都找：先 env 再 globalThis。
function kvBinding(env) {
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  const hit = (env && (env.zjtt_kv || env.ZJTT_KV || env.KV || env.KV_STORE))
    || g.zjtt_kv || g.ZJTT_KV || g.KV || null;
  // 只认真正实现了存储接口的对象，别把 env 里别的配置当成存储
  return looksLikeKV(hit) ? hit : null;
}

// 主存储固定为 Blob。理由：
//   · KV 要白名单审核，Blob 免审核，部署时平台自动注入凭据，零配置就能写；
//   · 两套存储的数据互不相通，KV 哪天审核通过一绑，默认实现就会切到一个空库，
//     所有赞数像被清零 —— 这种「悄悄换库」比「没有 KV」危险得多。
// 所以默认只认 Blob。真要换回 KV，必须显式配 ZJTT_STORE=kv。
function storeOf(env) {
  const pin = String((env && env.ZJTT_STORE) || '').toLowerCase();
  const kv = kvBinding(env);

  if (pin === 'kv') {
    if (kv) return kv;
    throw new HttpError(500, 'no_store', '存储钉死为 KV（ZJTT_STORE=kv），但这套环境里没有绑定 KV 命名空间');
  }

  const blob = blobOf(env);
  if (blob) return blob;

  const why = pin ? `（ZJTT_STORE 钉死为 ${pin}）` : '';
  throw new HttpError(500, 'no_store',
    '没有可用的存储：Blob 没拿到凭据'
    + '（正常情况下部署时平台会自动注入；若报这个错，检查项目是否开通了 Blob 存储，'
    + '或在「项目设置 → 环境变量」里补 ZJTT_BLOB_TOKEN 与 ZJTT_BLOB_PROJECT）'
    + (kv ? '。注意：KV 已绑定但本服务默认不用 KV（两套数据不互通，换库会让赞数看起来清零），'
      + '确实要用就配 ZJTT_STORE=kv' : '')
    + why);
}

// 列键：Blob 封装返回字符串数组；真 KV（ZJTT_STORE=kv）的 list 要传对象、返回 { keys: [{ key }] }，这里抹平
async function listKeys(kv, prefix, limit = 1000) {
  let r = null;
  try { r = await kv.list(prefix, limit); } catch { r = null; }
  if (!Array.isArray(r) && !(r && Array.isArray(r.keys))) { try { r = await kv.list({ prefix, limit }); } catch { r = null; } }
  const arr = Array.isArray(r) ? r : (r && Array.isArray(r.keys) ? r.keys : []);
  return [...new Set(arr.map((x) => String(x && x.key != null ? x.key : x)))].filter((k) => k.startsWith(prefix));
}

// 有上限的并发：Blob 的每次强一致读都是一次源站请求，一口气发 120 个会被限流
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    for (;;) {
      const k = i++;
      if (k >= list.length) return;
      out[k] = await fn(list[k], k);
    }
  });
  await Promise.all(workers);
  return out;
}

// weak=true：显示用，允许吃边缘缓存（Blob 上能少一轮源站往返）
async function kvJson(kv, key, weak = false) {
  const raw = await kv.get(key, { type: 'json', weak });
  return raw || null;
}

async function kvNum(kv, key, weak = false) {
  const raw = await kv.get(key, { weak });
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

// ------------------------------------------------------------------ 身份
// 「本站用过这个账号」的名册。个人中心左上角要显示注册用户量、管理员页要列出全部用户，
// 都靠这份 usr_ 前缀的键。写得很省：只有第一次见到这个 uid 才落一条，昵称改了才补写一次。
// 注意别把它当 Waline 的注册表 —— 它记的是「登录过本站的账号」，没来过的 Waline 用户不在里面。
// ------------------------------------------------------------------ 用户索引（一份文档装下所有人）
// 后台概览和榜单原来每次请求都要「列出全部用户 + 每人读 2~3 个键」，Blob 一次读取要 1~3 秒，
// 59 个人就是几十秒，超过边缘函数的时限（报 545 / 读取超时）。现在改成「写时更新」：
// 谁的数据变了（登录、同步档案、上传挂机存档），就顺手把他那一行更新进 ix_users 这一份文档，
// 后台和榜单只读这一份，读取次数恒定为 1，不随用户数增长。
const IX_KEY = 'ix_users';
async function ixRead(kv, weak = true) {
  const d = await softly(() => kvJson(kv, IX_KEY, weak), null);
  return d && d.u && typeof d.u === 'object' ? d : { u: {} };
}
async function ixUpsert(kv, uh, patch) {
  await softly(async () => {
    const d = await ixRead(kv, false);
    d.u[uh] = { ...(d.u[uh] || {}), ...patch };
    d.at = Date.now();
    const body = JSON.stringify(d);
    if (body.length > 900 * 1024) return true;      // 用户多到装不下时宁可不更新，也不写坏
    await kv.put(IX_KEY, body);
    return true;
  }, false);
}
// 只放榜单 / 后台要显示的字段，别把整份档案塞进来
const ixAcct = (doc) => {
  const b = acctBrief(doc);
  if (!b) return null;
  const st = doc && doc.st && typeof doc.st === 'object' ? doc.st : {};
  return { ...b, bs: Number(doc.bs) || 0, best: Number(st.best) || 0 };
};

// 同一个边缘实例里的内存缓存：每个登录请求原来都要读一次 sess_（强一致）+ 一次 usr_，
// 一个页面打开就是十几个请求，全打在存储上，正是存储限流的来源。内存里记一份，一分钟内不再回读。
const MEM_TTL = 60 * 1000;
// 按存储对象分开记（WeakMap）：线上只有一个存储，测试里每个用例一个假存储，互不串。
const memByKv = new WeakMap();
function memOf(kv, which) {
  let m = memByKv.get(kv);
  if (!m) { m = { sess: new Map(), touched: new Map(), ix: new Map() }; memByKv.set(kv, m); }
  return m[which];
}
function memGet(map, key) {
  const v = map.get(key);
  if (v && Date.now() - v.at < MEM_TTL) return v;
  if (v) map.delete(key);
  return null;
}
function memPut(map, key, val) {
  if (map.size > 2000) map.clear();
  map.set(key, { ...val, at: Date.now() });
}

async function touchUser(kv, me) {
  if (!me || !me.uid) return;
  const seen = memGet(memOf(kv, 'touched'), String(me.uid));
  if (seen && seen.name === str(me.name, 40)) return;
  memPut(memOf(kv, 'touched'), String(me.uid), { name: str(me.name, 40) });
  const key = 'usr_' + (await uhash(me.uid));
  let raw = null;
  try { raw = await kv.get(key, { weak: true }); } catch { raw = null; }
  const name = str(me.name, 40);
  if (raw) {
    let old = null;
    try { old = JSON.parse(raw); } catch { old = null; }
    if (!old || old.name !== name) {
      const at0 = Number(old && old.at) || Date.now();
      await kv.put(key, JSON.stringify({ uid: String(me.uid), name, at: at0, seen: Date.now() }));
      await ixUpsert(kv, key.slice(4), { u: String(me.uid), n: name, at: at0, seen: Date.now() });
    } else {
      // 老用户第一次碰到索引（索引上线之前就注册的）：补一行名字，其余等他下次同步档案
      const ix = memOf(kv, 'ix');
      if (!ix.has(key)) { ix.set(key, 1); const d = await ixRead(kv); if (!d.u[key.slice(4)]) await ixUpsert(kv, key.slice(4), { u: String(me.uid), n: name, at: Number(old.at) || 0, seen: Date.now() }); }
    }
    return;
  }
  const atNew = Date.now();
  await kv.put(key, JSON.stringify({ uid: String(me.uid), name, at: atNew, seen: atNew }));
  await ixUpsert(kv, key.slice(4), { u: String(me.uid), n: name, at: atNew, seen: atNew });
  // 计数单独存：列表要扫全表，计数只要一次读
  const n = await kvNum(kv, 'usr_n');
  await kv.put('usr_n', String(n + 1));
}

// 本站 token 的格式（见 _lib/waline.js 的 signToken）：
//   base64url({"u":uid,"n":name,"e":过期毫秒}) + '.' + base64url(HMAC-SHA256)
// 密钥取 WALINE_JWT_SECRET，没配就用存储里那份随机值（键名 wt_secret，和兼容层同一份）。
const b64urlOf = (bytes) => btoa(String.fromCharCode(...bytes))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlToBytes = (text) => {
  const s = String(text).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
};

// 本地验票。老 Vercel Waline 签的票（无点、纯 hex）会在这里返回 null，交给回源兜底。
// allowExpired：签名对就认，不看 payload.e 里那个 90 天期限（见 whoami 里的说明）。
async function verifySiteToken(env, kv, token, allowExpired = false) {
  try {
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const body = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    if (!sig) return null;
    const secret = String((env && env.WALINE_JWT_SECRET) || '') || String((await kv.get('wt_secret')) || '');
    if (!secret) return null;
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const mac = b64urlOf(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))));
    if (mac.length !== sig.length) return null;
    // 定长比较，别用 === 提前 return（签名比对不该泄露前缀是否相同）
    let diff = 0;
    for (let i = 0; i < mac.length; i++) diff |= mac.charCodeAt(i) ^ sig.charCodeAt(i);
    if (diff) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(body)));
    if (!payload || !payload.u) return null;
    if (!allowExpired && Number(payload.e) && Number(payload.e) < Date.now()) return null;
    return { uid: String(payload.u), name: str(payload.n || '', 40), exp: Number(payload.e) || 0 };
  } catch {
    return null;
  }
}

// 前端把 Waline 登录得到的 token 放在 Authorization 里；这里回源验一次，验过缓存进 sess
async function whoami(request, env, kv) {
  const raw = String(request.headers.get('Authorization') || '');
  const m = raw.match(/^Bearer\s+(.+)$/i);
  const token = m ? m[1].trim() : '';
  if (!token) return null;

  const th = await thash(token);
  const mem = memGet(memOf(kv, 'sess'), th);
  if (mem) return { ...mem.me, token };
  const hit = await kvJson(kv, 'sess_' + th);
  if (hit && Date.now() - Number(hit.at) < SESSION_TTL) {
    const me = { uid: String(hit.uid), name: String(hit.name || ''), token };
    await touchUser(kv, me);
    memPut(memOf(kv, 'sess'), th, { me: { uid: me.uid, name: me.name } });
    return me;
  }

  // 先本地验票。以前这里唯一的路是「回头 fetch 自己域名的 GET /api/token」，
  // 而 EdgeOne 的边缘函数打不通自己的域名（实测 POST 登录拿到的票，回源验票永远拿不到
  // objectId，管理页于是永远停在「需要登录」，还要白等 2 秒）。票本来就是本站签的，
  // 密钥也在同一个 KV 里，直接验签就够了；下面保留回源，只为兼容别处签的老票。
  //
  // allowExpired：票里的 e 是 90 天期限，但**前端判断「有没有登录」只看 localStorage 里有没有票**，
  // 所以过了 90 天站点上看起来还是登录状态（头像、昵称都在），只有真去打接口的玩法
  // （世界 Boss、云存档、管理页）才突然 401 —— 玩家看到的就是「我明明登录了，它要我再登录一次」。
  // 这张票是我方 HMAC 签的，签名对就说明 uid 是真的，过期只是「很久没回来」而不是「票是假的」，
  // 所以这里不再按 e 拦：有效期只管签发时间，不管人还在不在。真要踢人得靠注销 / 换密钥。
  const local = await verifySiteToken(env, kv, token, true);
  if (local) {
    const me = { ...local, token };
    await kv.put('sess_' + th, JSON.stringify({ uid: me.uid, name: me.name, at: Date.now() }));
    await touchUser(kv, me);
    return me;
  }

  const base = String((env && env.WALINE_URL) || 'https://morimens.qingdengbuyi.top/api/waline').replace(/\/+$/, '');

  // 验身份打的是「带 Bearer 的 GET /api/token」，不是 GET /api/user。
  // Waline 的 /api/user 只有 POST(注册) / PUT(改资料) / DELETE(注销)，压根没有 GET ——
  // 打它固定回 500 {"errmsg":"(unknown path) …Cannot read properties of null"}。
  // 之前这里就是打 /api/user 的，于是 whoami 永远返回 null：
  //   · 管理页永远停在「需要登录」
  //   · /account 读写一律 401，云端档案从来没同步成功过（usr_n 一直是 0）
  // 而 GET /api/token 带有效 token 时回 {errno:0, data:{objectId, display_name, …}}，
  // 无效或缺 token 时回 {errno:0, data:{}} —— 用 data.objectId 判真假就够了。
  let data = null;
  try {
    const r = await fetch(`${base}/api/token`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    const j = await r.json().catch(() => null);
    data = (j && j.data) || null;
    // 老版本 Waline 若是只认 /api/user 的，再兜一次（同一个 token，代价一次往返）
    if ((!data || !data.objectId) && r.status === 404) {
      const r2 = await fetch(`${base}/api/user`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      });
      const j2 = await r2.json().catch(() => null);
      data = (j2 && j2.data) || null;
    }
  } catch {
    return null;
  }
  if (!data || !data.objectId) return null;

  const name = str(data.display_name || data.nick || '', 40);
  await kv.put('sess_' + th, JSON.stringify({ uid: String(data.objectId), name, at: Date.now() }));
  const me = { uid: String(data.objectId), name, token };
  await touchUser(kv, me);
  return me;
}

// 点赞身份：登录用户由服务端从 token 推出（前端伪造不了），游客用本机随机 id
function voterOf(me, request) {
  if (me) return 'u' + me.uid;
  const dev = str(request.headers.get('X-Dev-Id'), 32).replace(/[^A-Za-z0-9_-]/g, '');
  return dev ? 'd' + dev : null;
}

// ------------------------------------------------------------------ 点赞
async function countOf(kv, pid) {
  return kvNum(kv, 'cnt_' + (await phash(pid)));
}

async function usedToday(kv, voter, dayFlat) {
  return kvNum(kv, 'q_' + (await vhash(voter)) + '_' + dayFlat);
}

// GET /likes?ids=a,b,c
async function getLikes(request, env, kv, url, cors) {
  const ids = [...new Set(
    String(url.searchParams.get('ids') || '')
      .split(',').map((s) => s.trim()).filter(Boolean),
  )].slice(0, 60);

  const me = await whoami(request, env, kv);
  const voter = voterOf(me, request);
  const day = dayKeyFlat();

  const counts = {};
  const voted = {};
  const vh = voter ? await vhash(voter) : '';

  // 一次把 60 个题的赞数 / 是否点过并发读掉；串行会堆成一长串 RTT。
  // 赞数只用于显示，吃边缘缓存（weak）；「我点过没」必须准，走强一致。
  await mapLimit(ids, 10, async (id) => {
    const ph = await phash(id);
    const [c, hit] = await Promise.all([
      kvNum(kv, 'cnt_' + ph, true),
      vh ? kv.get(`lk_${ph}_${vh}`) : Promise.resolve(null),
    ]);
    counts[id] = c;
    if (hit) voted[id] = true;
  });

  // 并发读回来的顺序是完成顺序，这里按入参顺序重排，输出稳定（也方便前端 diff 和测试）
  const outCounts = {};
  const outVoted = {};
  for (const id of ids) {
    outCounts[id] = Number(counts[id]) || 0;
    if (voted[id]) outVoted[id] = true;
  }

  const left = voter ? Math.max(0, LIKE_MAX - (await usedToday(kv, voter, day))) : LIKE_MAX;

  return reply({ ok: true, counts: outCounts, voted: outVoted, left, day: dayKey() }, 200, cors);
}

// POST /like { puzzle }
async function postLike(request, env, kv, cors) {
  const b = await readJson(request, 8 * 1024);
  const pid = str(b.puzzle, 64).trim();
  if (!pid) throw new HttpError(400, 'bad_puzzle');

  const me = await whoami(request, env, kv);
  const voter = voterOf(me, request);
  if (!voter) throw new HttpError(400, 'no_voter');

  const day = dayKeyFlat();
  const ph = await phash(pid);
  const vh = await vhash(voter);

  // 自己的题不能自己刷赞
  if (me) {
    const own = await kvJson(kv, 'pz_' + ph);
    if (own && String(own.author || '') === me.uid) throw new HttpError(403, 'self');
  }

  const lkKey = `lk_${ph}_${vh}`;
  const dup = await kv.get(lkKey);
  if (dup) {
    return reply({
      ok: true, duplicate: true, count: await kvNum(kv, 'cnt_' + ph),
      left: Math.max(0, LIKE_MAX - (await usedToday(kv, voter, day))), voted: true,
    }, 200, cors);
  }

  const used = await usedToday(kv, voter, day);
  if (used >= LIKE_MAX) {
    return reply({ ok: false, error: 'quota', count: await kvNum(kv, 'cnt_' + ph), left: 0 }, 429, cors);
  }

  // 游客没有稳定身份，按 IP 兜一层，避免换 dev id 无限刷
  if (!me) {
    const ip = clientIp(request);
    if (ip) {
      const ipKey = 'gi_' + (await ihash(ip)) + '_' + day;
      const n = await kvNum(kv, ipKey);
      if (n >= GUEST_IP_MAX) {
        return reply({ ok: false, error: 'rate', left: Math.max(0, LIKE_MAX - used) }, 429, cors);
      }
      await kv.put(ipKey, String(n + 1));
    }
  }

  // 先写「点过」这条，再改计数：两个请求同时进来时，后到的会被上面的 dup 拦住
  await kv.put(lkKey, '1');
  const count = (await kvNum(kv, 'cnt_' + ph)) + 1;
  await kv.put('cnt_' + ph, String(count));
  await kv.put('q_' + vh + '_' + day, String(used + 1));

  return reply({ ok: true, count, left: Math.max(0, LIKE_MAX - (used + 1)), voted: true }, 200, cors);
}

// POST /claim { puzzles: [] } —— 作者把「还没折成银芯的赞」领走，服务端保证幂等
async function postClaim(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');

  const b = await readJson(request, 16 * 1024);
  const ids = [...new Set((Array.isArray(b.puzzles) ? b.puzzles : []).map((x) => str(x, 64)).filter(Boolean))].slice(0, 100);
  if (!ids.length) return reply({ ok: true, gain: 0, counts: {} }, 200, cors);

  const uh = await uhash(me.uid);
  const counts = {};
  let gain = 0;

  for (const pid of ids) {
    const ph = await phash(pid);
    const own = await kvJson(kv, 'pz_' + ph);
    // 只认服务端有归属记录、且作者就是本人的题。以前「没有记录的题」也允许结算，
    // 结果任何账号都能把官方题 / 随手编的 id 上的赞折成银芯领走。
    if (!own || !String(own.author || '') || String(own.author) !== me.uid) continue;

    const count = await kvNum(kv, 'cnt_' + ph);
    counts[pid] = count;

    const clKey = `cl_${uh}_${ph}`;
    const prev = Math.max(0, await kvNum(kv, clKey));
    if (count > prev) gain += count - prev;
    // 只升不降：并发或重复领取时不会二次发钱
    await kv.put(clKey, String(Math.max(prev, count)));
  }

  return reply({ ok: true, gain, counts }, 200, cors);
}

// ------------------------------------------------------------------ 账号档案
async function getAccount(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');

  const row = await kvJson(kv, 'acct_' + (await uhash(me.uid)));
  if (!row) return reply({ ok: true, doc: null, ver: 0, at: 0 }, 200, cors);
  return reply({ ok: true, doc: row.doc || null, ver: Number(row.ver) || 1, at: Number(row.at) || 0 }, 200, cors);
}

// PUT /account { doc, ver }
// ver 是客户端上次拿到的版本号：对不上说明别处已经写过，返回 409 + 服务端最新文档让前端合并重推
async function putAccount(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');

  const b = await readJson(request);
  if (!b.doc || typeof b.doc !== 'object') throw new HttpError(400, 'bad_doc');

  const key = 'acct_' + (await uhash(me.uid));
  const cur = await kvJson(kv, key);
  const curVer = Number(cur && cur.ver) || 0;
  const myVer = Number(b.ver) || 0;

  if (cur && myVer !== curVer) {
    return reply({ ok: false, error: 'conflict', doc: cur.doc || null, ver: curVer }, 409, cors);
  }

  const nextVer = curVer + 1;
  const at = Date.now();
  await kv.put(key, JSON.stringify({ doc: b.doc, ver: nextVer, at }));
  await ixUpsert(kv, key.slice(5), { u: String(me.uid), n: str(me.name, 40), a: ixAcct(b.doc), seen: at });
  return reply({ ok: true, ver: nextVer, at }, 200, cors);
}

// ------------------------------------------------------------------ 游戏存档（整份上云）
// 账号档案（/account）只放轻量的积分 / 解锁 / 最高分；挂机前夜这类「整份进度」是大对象，
// 单独一个键 sv_{uid哈希}_{游戏}，带版本号做乐观锁：版本对不上返回 409 + 云端的摘要，
// 由客户端决定用哪份（不会悄悄互相覆盖）。
const SAVE_GAMES = new Set(['idle', 'deathreport', 'binding', 'survivors', 'protocol', 'wolf', 'merge', 'bird', 'g2048', 'duel', 'reign', 'lovelive']);
const SAVE_MAX = 480 * 1024;
// 挂机前夜的大存档：客户端超过阈值就先 gzip，再以 "gz1:" + base64 上传（见 idle/src/core/cloud.js）。
// 这里只校验形状不做解压；读正文（管理员查看、榜单补阵容）走下面的 idleDoc。
const GZ_TAG = 'gz1:';
const GZ_RE = /^gz1:[A-Za-z0-9+/]+={0,2}$/;

/** 存档正文 → 对象：明文直接 parse，压缩包先解；解不出来返回 null */
async function idleDoc(text) {
  if (typeof text !== 'string' || !text) return null;
  if (!text.startsWith(GZ_TAG)) { try { return JSON.parse(text); } catch { return null; } }
  try {
    const bin = Uint8Array.from(atob(text.slice(GZ_TAG.length)), (c) => c.charCodeAt(0));
    const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'));
    return JSON.parse(await new Response(stream).text());
  } catch { return null; }
}

function saveGameOf(g) {
  const game = str(g, 24);
  if (!SAVE_GAMES.has(game)) throw new HttpError(400, 'bad_game');
  return game;
}

// 从挂机前夜存档正文里取主线出战阵容（slug / 等级 / 叠位）。老客户端传的摘要里没有 team，
// 榜单就靠这个从正文里补，不用等玩家升级客户端。
function teamOfIdle(doc) {
  const d = doc && typeof doc === 'object' ? doc : null;
  if (!d || !d.roster || typeof d.roster !== 'object') return [];
  const list = Array.isArray(d.team) && d.team.length ? d.team : Object.keys(d.roster).slice(0, 5);
  return list.slice(0, 5).map((s) => {
    const slug = str(s, 40).replace(/[^A-Za-z0-9_-]/g, '');
    const r = d.roster[s];
    return slug && r && typeof r === 'object' ? { s: slug, lv: Math.min(999, Number(r.lv) || 1), st: Math.min(99, Number(r.star) || 0) } : null;
  }).filter(Boolean);
}

// GET /save/:game[?meta=1] —— meta=1 只回摘要（版本 / 时间 / 进度），不带存档正文
async function getSave(request, env, kv, game, url, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  const row = await kvJson(kv, 'sv_' + (await uhash(me.uid)) + '_' + game);
  if (!row) return reply({ ok: true, save: null }, 200, cors);
  const out = { ver: Number(row.ver) || 1, at: Number(row.at) || 0, rev: Number(row.rev) || 0, meta: row.meta || null };
  if (url.searchParams.get('meta') !== '1') out.data = row.data;
  return reply({ ok: true, save: out }, 200, cors);
}

// PUT /save/:game { data, ver, rev, meta }
async function putSave(request, env, kv, game, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  const b = await readJson(request, SAVE_MAX + 8 * 1024);
  const data = typeof b.data === 'string' ? b.data : JSON.stringify(b.data || null);
  if (!data || data.length > SAVE_MAX) throw new HttpError(413, 'too_large');
  let parsed = null;
  // 挂机前夜的存档堆到几百 KB 之后客户端会先 gzip（"gz1:" + base64）再传，这里只校验格式，不当 JSON 解析；
  // 老的明文存档照旧解析。压缩包的大小上限按 SAVE_MAX 算，一直够用（25 万字节的存档压完约 30KB）。
  if (data.startsWith(GZ_TAG)) {
    if (!GZ_RE.test(data)) throw new HttpError(400, 'bad_save');
  } else {
    try { parsed = JSON.parse(data); } catch { parsed = null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'bad_save');
  }

  const key = 'sv_' + (await uhash(me.uid)) + '_' + game;
  const cur = await kvJson(kv, key);
  const curVer = Number(cur && cur.ver) || 0;
  if (cur && Number(b.ver) !== curVer) {
    return reply({ ok: false, error: 'conflict', ver: curVer, at: Number(cur.at) || 0, rev: Number(cur.rev) || 0, meta: cur.meta || null }, 409, cors);
  }
  const meta = b.meta && typeof b.meta === 'object' ? {
    maxStage: Number(b.meta.maxStage) || 0, roster: Number(b.meta.roster) || 0, play: Number(b.meta.play) || 0,
    gold: Number(b.meta.gold) || 0, lastSeen: Number(b.meta.lastSeen) || 0,
    // 通用游戏存档（js/gamecloud.js）：内容哈希 + 键数，客户端用哈希判断「两边其实一样」
    hash: str(b.meta.hash, 16).replace(/[^A-Za-z0-9]/g, ''), n: Number(b.meta.n) || 0,
    // 挂机前夜：主线出战阵容（榜单上展示「通关阵容」）。只收 slug + 等级 + 叠位，其它一律丢掉
    team: (Array.isArray(b.meta.team) ? b.meta.team : []).slice(0, 5).map((t) => ({
      s: str(t && t.s, 40).replace(/[^A-Za-z0-9_-]/g, ''), lv: Math.min(999, Number(t && t.lv) || 0), st: Math.min(99, Number(t && t.st) || 0),
    })).filter((t) => t.s),
  } : null;
  if (game === 'idle' && meta && !meta.team.length) meta.team = teamOfIdle(parsed);
  const ver = curVer + 1, at = Date.now();
  await kv.put(key, JSON.stringify({ data, ver, at, rev: Number(b.rev) || 0, meta }));
  if (game === 'idle' && meta) await ixUpsert(kv, key.slice(3).split('_')[0], { u: String(me.uid), n: str(me.name, 40), il: meta });
  return reply({ ok: true, ver, at }, 200, cors);
}

// ------------------------------------------------------------------ 世界 Boss（全服共享血池）
// 挂机前夜的世界 Boss：一周一只，全服打同一条血池，按本期累计伤害排名发奖。
// 语义上比存档简单，比点赞复杂一点：
//   · 血池是「读改写」：KV 没有原子自减，并发下偶尔少扣一点伤害 —— 比上分布式锁划算，
//     而且每个人自己的伤害记录是独立键，排名不受影响。
//   · 次数按 UTC 日切（客户端 dayKey 也是 UTC），一天 3 次，服务端说了算。
//   · 结算奖励只由服务端判定「名次 + 是否已领」，奖励内容由客户端按同一张表发；
//     这样服务端不用复制一份会漂移的奖励数值表。
//
// —— 防作弊（0.19.1）——
// 伤害是客户端算出来的，服务端没法复算（战斗引擎和几 MB 的数据表都在前端，搬过来不现实）。
// 所以不追求「验证这一刀是真的」，而是把「随便填个数」的收益压到最小：
//   1) 挑战票据：打之前先 POST /wboss/start 领一个**服务端随机**的 seed，同时扣一次次数；
//      上报必须带这个 seed，且一次性 —— 不能重放、不能并发双扣、不能自己挑种子反复重掷。
//   2) 单次上限：cap = min(绝对上限, 血池 × 20%)。绝对上限按 tools/wboss-bench.mjs 标定的
//      理论满配伤害（约 134 万）× 1.5 定成 200 万，作弊者一发最多打掉血池两成，
//      拿不到以前那种「一条 curl 清空血池」的效果。
//   3) 触顶记账：上报值 ≥ cap×0.98 时给个人记录累加 over，后台能捞出「每次都在上限」的号。
const WBOSS_DAILY = 3;
const WBOSS_ROUNDS = 12;            // 一次打 12 回合（客户端同一口径）
const WBOSS_HIT_ABS = 2e6;          // 单次伤害绝对上限（标定：满配 12 回合约 134 万）
const WBOSS_HIT_POOL = 0.2;         // 单次最多打掉血池的两成：再怎么作弊也秒不掉池子
const WBOSS_TICKET_TTL = 15 * 60e3; // 票据 15 分钟不用就作废（次数已扣，不退还）
// 血池按「上周参与人数」伸缩，夹在 800 万 ~ 6000 万。
// 固定值在两种极端下都不对：只有两个高配玩家时一周打空两次（击杀奖励白送），
// 来了三十个新人时打一周还剩九成（完全看不出进度）。上周没人参与就按下限开。
const WBOSS_HP_MIN = 8e6;
const WBOSS_HP_MAX = 6e7;
const WBOSS_HP_UNIT = 6e5;          // ≈ 一个大部队玩家打满一周（21 次）的量，见 tools/wboss-bench.mjs
const WBOSS_TOP = 20;               // 排行榜返回前多少名
const WBOSS_CLOSED_DAYS = 21;       // 多久以前的周不再允许结算（防止翻旧账）

/** 单次上报的上限：绝对上限与「血池两成」取小，且不低于 10 万（血池很小时别把伤害砍到离谱） */
const wbCap = (hpMax) => Math.max(1e5, Math.min(WBOSS_HIT_ABS, Math.round((Number(hpMax) || WBOSS_HP_MIN) * WBOSS_HIT_POOL)));
/** 挑战种子：服务端随机，客户端拿它跑战斗，所以「挑一个暴击多的种子」这条路被堵死了 */
const wbSeed = () => {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return (a[0] % 0x7fffffff) || 1;
};

const wbDay = () => new Date().toISOString().slice(0, 10);
function wbWeekId(d = new Date()) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const n = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - n);
  const y = t.getUTCFullYear();
  const w = Math.ceil(((t - Date.UTC(y, 0, 1)) / 86400000 + 1) / 7);
  return `${y}-W${String(w).padStart(2, '0')}`;
}
const WBOSS_RE = /^\d{4}-W\d{2}$/;
const wbKeyOf = (week) => 'wb_' + String(week).replace(/[^A-Za-z0-9]/g, '_');
const wbUserKey = (week, uh) => wbKeyOf(week) + '_u_' + uh;
const wbAggKey = (week) => wbKeyOf(week) + '_agg';
const wbCache = new Map();          // 同一节点 6 秒内的排行快照：血池页每次刷新都扫全部人太贵

/* 本期血池开多大：读上一期的参与人数，夹在 [下限, 上限] 之间。
   只在「本期第一次有人碰」时算一次（写进 row.hpMax），之后整周不变 ——
   中途重算会让已经打掉的进度条突然跳一下，玩家会以为扣错了。 */
async function wbPoolMax(kv) {
  const lw = wbWeekId(new Date(Date.now() - 7 * 86400e3));
  const row = await kvJson(kv, wbKeyOf(lw), true);
  const n = Math.max(0, Math.floor(Number(row && row.players) || 0));
  const basis = n > 0 ? n : 10;      // 第一周没有参考：按 10 个人开
  return Math.round(Math.min(WBOSS_HP_MAX, Math.max(WBOSS_HP_MIN, basis * WBOSS_HP_UNIT)));
}

async function wbLoad(kv, week) {
  const key = wbKeyOf(week);
  let row = await kvJson(kv, key);
  if (!row) {
    const hpMax = await wbPoolMax(kv);
    row = { week, hpMax, hp: hpMax, at: Date.now(), killed: false, closed: false, players: 0 };
    await kv.put(key, JSON.stringify(row));
  }
  return row;
}

/** 本期所有参与者（伤害 > 0），按伤害降序 */
async function wbEntries(kv, week) {
  const keys = await listKeys(kv, wbKeyOf(week) + '_u_', 1000);
  const rows = await mapLimit(keys, 6, async (k) => {
    const r = await kvJson(kv, k, true);
    return r && Number(r.dmg) > 0 ? { u: String(r.u || ''), n: str(r.n, 40), dmg: Math.max(0, Math.round(Number(r.dmg) || 0)), at: Number(r.at) || 0 } : null;
  });
  return rows.filter(Boolean).sort((a, b) => b.dmg - a.dmg || (a.u < b.u ? -1 : 1));
}

/* 排行快照：每次 GET 都「列出全部参与者 + 每人一次强一致读」在 Blob 上是十几秒的事（边缘函数会超时），
   所以维护一份聚合文档 wb_{week}_agg：伤害上报时顺手更新，GET 只读这一份。
   代价是并发读改写偶尔会少记别人一条（下一个人上报就会补回来）；
   真正发奖的 claim 仍然扫个人键，名次以那份为准。 */
async function wbAggList(kv, week) {
  const c = wbCache.get(week);
  if (c && Date.now() - c.at < 6000) return c.list;
  let doc = await kvJson(kv, wbAggKey(week), true);
  if (!doc || !Array.isArray(doc.list)) {
    doc = { at: Date.now(), list: await wbEntries(kv, week) };
    await kv.put(wbAggKey(week), JSON.stringify(doc));
  }
  const list = doc.list.filter((x) => x && Number(x.dmg) > 0).sort((a, b) => b.dmg - a.dmg || (String(a.u) < String(b.u) ? -1 : 1));
  wbCache.set(week, { at: Date.now(), list });
  return list;
}

/** 上报之后把这一条写进聚合文档（强一致读，尽量少丢别人的并发写） */
async function wbAggPut(kv, week, uid, name, dmg) {
  const doc = (await kvJson(kv, wbAggKey(week), false)) || { list: [] };
  const list = Array.isArray(doc.list) ? doc.list.filter((x) => x && x.u !== uid) : [];
  if (dmg > 0) list.push({ u: uid, n: name, dmg: Math.round(dmg) });
  await kv.put(wbAggKey(week), JSON.stringify({ at: Date.now(), list }));
  wbCache.delete(week);
}

const rankIn = (list, uid) => {
  const i = list.findIndex((x) => x.u === uid);
  return i < 0 ? 0 : i + 1;
};

// GET /wboss —— 本期血池 / 排行榜 / 我的名次；另外带上一期的结算信息（可以领奖）
async function getWboss(request, env, kv, cors) {
  const week = wbWeekId();
  const row = await wbLoad(kv, week);
  const hasTok = /^Bearer\s+\S+/i.test(String(request.headers.get('Authorization') || ''));
  const me = hasTok ? await whoami(request, env, kv) : null;
  const list = await wbAggList(kv, week);
  const players = list.length;
  let mine = null;
  if (me) {
    const uh = await uhash(me.uid);
    const r = await kvJson(kv, wbUserKey(week, uh));
    if (r) {
      mine = {
        dmg: Math.max(0, Math.round(Number(r.dmg) || 0)),
        best: Math.max(0, Math.round(Number(r.best) || 0)),
        runs: Math.max(0, Math.floor(Number(r.runs) || 0)),
        day: String(r.day || ''), tries: Math.max(0, Math.min(WBOSS_DAILY, Number(r.tries) || 0)),
        rank: rankIn(list, me.uid),
      };
    } else {
      mine = { dmg: 0, best: 0, runs: 0, day: wbDay(), tries: WBOSS_DAILY, rank: 0 };
    }
  }
  // 上一期：只在「上一周确实有记录」时返回，玩家可以补领
  const lastWeek = wbWeekId(new Date(Date.now() - 7 * 86400e3));
  const lastRow = await kvJson(kv, wbKeyOf(lastWeek));
  let last = null;
  if (lastRow) {
    const lastList = await wbAggList(kv, lastWeek);
    const uid = me ? me.uid : '';
    const my = uid ? lastList.find((x) => x.u === uid) : null;
    last = {
      week: lastWeek, hp: Math.max(0, Number(lastRow.hp) || 0), hpMax: Number(lastRow.hpMax) || WBOSS_HP_MIN,
      killed: !!lastRow.killed, players: lastList.length,
      myDmg: my ? my.dmg : 0, myRank: my ? rankIn(lastList, uid) : 0, claimed: false,
    };
    // claimed 存在个人记录里，单独读一次（上面的排行只带了轻量字段）
    if (me) {
      const rr = await kvJson(kv, wbUserKey(lastWeek, await uhash(me.uid)));
      last.claimed = !!(rr && rr.claimed);
    }
  }
  const hpMax = Number(row.hpMax) || WBOSS_HP_MIN;
  return reply({
    ok: true, week, hpMax, hp: Math.max(0, Math.round(Number(row.hp) || 0)),
    killed: !!row.killed, closed: !!row.closed, players,
    // cap 是公开信息：让玩家知道「单次超过多少会被按上限记」，而不是莫名其妙少了一截
    cap: wbCap(hpMax), rounds: WBOSS_ROUNDS,
    me: mine,
    top: list.slice(0, WBOSS_TOP).map((x, i) => ({ rank: i + 1, name: x.n || '旅人', dmg: x.dmg })),
    last,
  }, 200, cors);
}

// POST /wboss/start {} —— 领一次挑战：扣一次当日次数，返回服务端随机的 seed（客户端用它跑战斗）
async function postWbossStart(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');

  const week = wbWeekId();
  const row = await wbLoad(kv, week);
  const hp = Math.max(0, Math.round(Number(row.hp) || 0));
  if (row.closed || hp <= 0) return reply({ ok: false, error: 'over', week, hp: 0 }, 409, cors);

  const uh = await uhash(me.uid);
  const key = wbUserKey(week, uh);
  const cur = (await kvJson(kv, key)) || { u: me.uid, n: me.name, dmg: 0, best: 0, runs: 0, day: '', tries: WBOSS_DAILY, claimed: false, at: 0 };
  if (cur.day !== wbDay()) { cur.day = wbDay(); cur.tries = WBOSS_DAILY; }
  if ((Number(cur.tries) || 0) <= 0) {
    return reply({
      ok: false, error: 'no_tries', week, hp,
      me: { dmg: Math.max(0, Number(cur.dmg) || 0), best: Math.max(0, Number(cur.best) || 0), runs: Math.max(0, Number(cur.runs) || 0), day: cur.day, tries: 0 },
    }, 409, cors);
  }

  // 次数在「领票」这一步就扣掉，而不是等上报：否则并发两个 hit 都能通过次数检查。
  // 上一张没用的票直接作废（次数不退），保证同一时刻只有一张有效票。
  cur.day = wbDay();
  cur.tries = Math.max(0, (Number(cur.tries) || 0) - 1);
  cur.tk = { s: wbSeed(), at: Date.now(), used: false };
  cur.n = me.name;
  await kv.put(key, JSON.stringify(cur));

  const hpMax = Number(row.hpMax) || WBOSS_HP_MIN;
  return reply({
    ok: true, week, seed: cur.tk.s, rounds: WBOSS_ROUNDS, cap: wbCap(hpMax), hp, hpMax,
    me: { dmg: Math.max(0, Math.round(Number(cur.dmg) || 0)), best: Math.max(0, Math.round(Number(cur.best) || 0)), runs: Math.max(0, Number(cur.runs) || 0), day: cur.day, tries: cur.tries },
  }, 200, cors);
}

// POST /wboss/hit { seed, dmg } —— 上报一次伤害：验票、夹上限、扣血池
async function postWbossHit(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  const b = await readJson(request, 8 * 1024);
  const seed = Math.floor(Number(b.seed)) >>> 0;
  // 没带 seed 的基本都是没刷新的老页面：明确让客户端更新，别静默按 0 记
  if (!seed) throw new HttpError(400, 'need_update');
  const raw = Math.round(Number(b.dmg) || 0);
  if (!(raw > 0)) throw new HttpError(400, 'bad_dmg');

  const week = wbWeekId();
  const row = await wbLoad(kv, week);
  const hp = Math.max(0, Math.round(Number(row.hp) || 0));
  if (row.closed || hp <= 0) return reply({ ok: false, error: 'over', week, hp: 0 }, 409, cors);

  const uh = await uhash(me.uid);
  const key = wbUserKey(week, uh);
  const cur = await kvJson(kv, key);
  if (!cur) throw new HttpError(403, 'bad_ticket');
  const tk = cur.tk;
  // 票必须是「这一张、还没用过、没过期」——重放、猜种子、拿上一张票再打都会被挡
  if (!tk || tk.used || (Number(tk.s) >>> 0) !== seed) throw new HttpError(403, 'bad_ticket');
  if (Date.now() - (Number(tk.at) || 0) > WBOSS_TICKET_TTL) throw new HttpError(403, 'ticket_expired');

  const cap = wbCap(row.hpMax);
  const dmg = Math.min(cap, raw);
  const over = raw >= cap * 0.98;      // 触顶记账：正常玩家偶尔能打到上限，每次都触顶就值得看一眼

  // 血池只扣「实际还能扣」的部分：最后一个打死它的人不会把溢出伤害算进个人成绩
  const applied = Math.min(dmg, hp);
  row.hp = hp - applied;
  row.at = Date.now();
  if (row.hp <= 0) { row.hp = 0; row.killed = true; row.closed = true; }

  tk.used = true;
  cur.dmg = Math.max(0, Math.round(Number(cur.dmg) || 0) + applied);
  cur.best = Math.max(Math.round(Number(cur.best) || 0), applied);
  cur.runs = Math.max(0, Math.floor(Number(cur.runs) || 0) + 1);
  if (over) cur.over = Math.max(0, Math.floor(Number(cur.over) || 0) + 1);
  cur.n = me.name; cur.at = Date.now();

  // 先落个人记录（票已消费）再落血池：反过来的话，个人写失败会让同一张票还能再用一次。
  // 代价是极端情况下「伤害记了、血池没扣」，比「血池扣了但次数没扣」安全得多。
  await kv.put(key, JSON.stringify(cur));
  await wbAggPut(kv, week, me.uid, me.name, cur.dmg);
  const list = await wbAggList(kv, week);
  // 参与人数写回血池文档：下一周开池时按它决定血量
  row.players = list.length;
  await kv.put(wbKeyOf(week), JSON.stringify(row));

  return reply({
    ok: true, week, hp: row.hp, hpMax: Number(row.hpMax) || WBOSS_HP_MIN, killed: !!row.killed, applied,
    capped: raw > cap, cap,
    me: { dmg: cur.dmg, best: cur.best, runs: cur.runs, day: cur.day, tries: Math.max(0, Number(cur.tries) || 0), rank: rankIn(list, me.uid) },
    players: list.length,
  }, 200, cors);
}

// POST /wboss/claim { week } —— 结算一期：判定名次、标记已领（幂等）
async function postWbossClaim(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  const b = await readJson(request, 8 * 1024);
  const week = str(b.week, 12);
  if (!WBOSS_RE.test(week)) throw new HttpError(400, 'bad_week');
  const nowWeek = wbWeekId();
  if (week > nowWeek) throw new HttpError(400, 'future_week');
  // 太旧的期不结算：KV 里那些记录没人清理，一直能领会让奖励无限刷
  if (week < wbWeekId(new Date(Date.now() - WBOSS_CLOSED_DAYS * 86400e3))) throw new HttpError(400, 'too_old');

  const row = await kvJson(kv, wbKeyOf(week));
  if (!row) throw new HttpError(404, 'no_week');
  const over = !!row.closed || week < nowWeek;
  if (!over) throw new HttpError(409, 'not_over');

  const uh = await uhash(me.uid);
  const key = wbUserKey(week, uh);
  const cur = (await kvJson(kv, key)) || null;
  if (!cur || !(Number(cur.dmg) > 0)) throw new HttpError(400, 'no_damage');
  // 结算要按「真实名次」发奖，所以这里扫全量个人键（不用聚合文档的缓存）；
  // listKeys 一次最多 1000 条，参与者超过 1000 人时名次会在第 1000 名之后失真——
  // 现在的规模远到不了，真要到了得改成按伤害分桶存。
  const list = await wbEntries(kv, week);
  const rank = rankIn(list, me.uid);
  const killed = !!row.killed;
  if (cur.claimed) return reply({ ok: true, week, rank, dmg: cur.dmg, players: list.length, killed, claimed: true }, 200, cors);

  cur.claimed = true; cur.claimedAt = Date.now();
  await kv.put(key, JSON.stringify(cur));
  wbCache.delete(week);
  return reply({ ok: true, week, rank, dmg: Math.round(Number(cur.dmg) || 0), players: list.length, killed, claimed: true }, 200, cors);
}

// ------------------------------------------------------------------ 工坊题库
// 索引就一份文档：新题 unshift 到最前，读的时候再按赞数排（题量小，够用）
async function readIndex(kv) {
  const raw = await kvJson(kv, 'meta_idx');
  return Array.isArray(raw) ? raw : [];
}

async function writeIndex(kv, list) {
  await kv.put('meta_idx', JSON.stringify(list.slice(0, IDX_CAP)));
}

async function postPuzzle(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');

  const b = await readJson(request);
  const payload = b.payload && typeof b.payload === 'object' ? b.payload : null;
  if (!payload || !Array.isArray(payload.team)) throw new HttpError(400, 'bad_puzzle');

  let id = str(b.id || payload.id, 64).trim();
  if (!id) id = 'w-' + Math.random().toString(36).slice(2, 10);

  const ph = await phash(id);
  const cur = await kvJson(kv, 'pz_' + ph);
  if (cur && String(cur.author || '') && String(cur.author) !== me.uid) {
    // id 撞了别人的题：让前端换个 id 重试，不要悄悄覆盖
    throw new HttpError(409, 'dup_id');
  }

  const now = Date.now();
  const title = str(b.title || payload.title || '', 80);
  const at = Number(cur && cur.at) || now;

  const rec = {
    id, author: me.uid, authorName: me.name, title,
    // 单值上限 1MB，正常题目几十 KB，超了就是前端把不该带的带上了
    payload, at, updatedAt: now,
  };
  const body = JSON.stringify(rec);
  if (body.length > 900 * 1024) throw new HttpError(413, 'too_large');

  await kv.put('pz_' + ph, body);

  const idx = (await readIndex(kv)).filter((x) => String(x && x.id) !== id);
  idx.unshift({ id, at });
  await writeIndex(kv, idx);

  return reply({ ok: true, id, likes: await kvNum(kv, 'cnt_' + ph) }, 200, cors);
}

async function getPuzzle(env, kv, id, cors) {
  const ph = await phash(id);
  const row = await kvJson(kv, 'pz_' + ph);
  if (!row) throw new HttpError(404, 'not_found');

  return reply({
    ok: true,
    id: row.id,
    author: row.author || '',
    authorName: row.authorName || '',
    title: row.title || '',
    at: Number(row.at) || 0,
    updatedAt: Number(row.updatedAt) || 0,
    likes: await kvNum(kv, 'cnt_' + ph),
    puzzle: row.payload || null,
  }, 200, cors);
}

async function listPuzzles(request, env, kv, url, cors) {
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
  const author = str(url.searchParams.get('author'), 64).trim();
  const sort = url.searchParams.get('sort') === 'likes' ? 'likes' : 'new';

  // 索引只存 id 与时间，正文和赞数按需再读（列表一页最多 50 条）
  let idx = (await readIndex(kv)).filter((x) => x && x.id);
  if (author) {
    // 按作者筛需要正文里的 author，先把候选的 pz 读出来
    const own = [];
    for (const x of idx) {
      const row = await kvJson(kv, 'pz_' + (await phash(x.id)));
      if (row && String(row.author || '') === author) own.push(x);
    }
    idx = own;
  }

  const total = idx.length;

  if (sort === 'likes') {
    const scored = await Promise.all(idx.map(async (x) => ({
      x, likes: await kvNum(kv, 'cnt_' + (await phash(x.id))),
    })));
    scored.sort((a, b) => (b.likes - a.likes) || (Number(b.x.at) - Number(a.x.at)));
    idx = scored.map((s) => s.x);
  }

  const page = idx.slice(offset, offset + limit);
  const items = [];
  for (const x of page) {
    const ph = await phash(x.id);
    const row = await kvJson(kv, 'pz_' + ph);
    if (!row) continue; // 索引里残留的旧键，跳过就好
    items.push({
      id: row.id,
      author: row.author || '',
      authorName: row.authorName || '',
      title: row.title || '',
      at: Number(row.at) || 0,
      updatedAt: Number(row.updatedAt) || 0,
      likes: await kvNum(kv, 'cnt_' + ph),
    });
  }

  return reply({ ok: true, items, total, limit, offset }, 200, cors);
}

async function deletePuzzle(request, env, kv, id, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');

  const ph = await phash(id);
  const row = await kvJson(kv, 'pz_' + ph);
  if (!row) throw new HttpError(404, 'not_found');
  if (String(row.author || '') !== me.uid) throw new HttpError(403, 'not_author');

  await kv.delete('pz_' + ph);
  // 赞数一并清掉：否则别人拿同一个 id 重新上传会白捡这道题的赞（再配合结算就是银芯）
  await kv.put('cnt_' + ph, '0');
  const idx = (await readIndex(kv)).filter((x) => String(x && x.id) !== id);
  await writeIndex(kv, idx);
  return reply({ ok: true }, 200, cors);
}


// ------------------------------------------------------------------ lovelive 云端曲库
// 只收谱面（时间 + 轨道），**不收音频**：公开仓库/公开服务不分发唱片，
// 玩家发布的是「怎么打」，音频各自本机配（客户端会校验时长差）。
// 索引 ll_idx 只放 { id, at }，正文 ll_<hash> 单独一份，和工坊题库一样的套路。
const LL_MAX = 900 * 1024;
const LL_NOTES_MAX = 4000;

async function llIndex(kv) {
  const raw = await kvJson(kv, 'll_idx');
  return Array.isArray(raw) ? raw : [];
}
async function llWriteIndex(kv, list) {
  await kv.put('ll_idx', JSON.stringify(list.slice(0, 600)));
}

// 谱面清洗：只认 [t, lane, kind, tail, s]，越界的一律丢掉，最多 4000 个
function llNotes(arr) {
  if (!Array.isArray(arr)) throw new HttpError(400, 'bad_notes');
  const out = [];
  for (const a of arr.slice(0, LL_NOTES_MAX)) {
    if (!Array.isArray(a)) continue;
    const t = Number(a[0]);
    const lane = Number(a[1]) | 0;
    if (!isFinite(t) || t < 0 || t > 3600) continue;
    if (lane < 0 || lane > 8) continue;
    const kind = a[2] ? 1 : 0;
    const tail = kind ? Math.max(0, Number(a[3]) || 0) : 0;
    const sv = Number(a[4]);
    out.push([
      Math.round(t * 1000) / 1000, lane, kind,
      Math.round(tail * 1000) / 1000,
      isFinite(sv) ? Math.round(Math.min(1, Math.max(0, sv)) * 100) / 100 : 0.6,
    ]);
  }
  out.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  return out;
}

async function postLlSong(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');

  const b = await readJson(request, LL_MAX + 8 * 1024);
  const notes = llNotes(b.notes);
  if (notes.length < 20) throw new HttpError(400, 'too_few_notes');
  const dur = Math.round((Number(b.dur) || 0) * 10) / 10;
  if (!(dur > 5) || dur > 3600) throw new HttpError(400, 'bad_dur');

  let id = str(b.id, 64).trim();
  if (!id) id = 'll-' + Math.random().toString(36).slice(2, 10);
  const ph = await phash(id);
  const cur = await kvJson(kv, 'll_' + ph);
  if (cur && String(cur.author || '') && String(cur.author) !== me.uid) throw new HttpError(409, 'dup_id');

  const rec = {
    id,
    author: me.uid,
    authorName: me.name || '',
    title: str(b.title || '', 40) || '未命名曲目',
    artist: str(b.artist || '', 24),
    dur,
    count: notes.length,
    notes,
    at: Number(cur && cur.at) || Date.now(),
    updatedAt: Date.now(),
  };
  const body = JSON.stringify(rec);
  if (body.length > LL_MAX) throw new HttpError(413, 'too_large');
  await kv.put('ll_' + ph, body);

  const idx = (await llIndex(kv)).filter((x) => String(x && x.id) !== id);
  idx.unshift({ id, at: rec.at });
  await llWriteIndex(kv, idx);
  return reply({ ok: true, id, count: notes.length }, 200, cors);
}

async function listLlSongs(env, kv, url, cors) {
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 30));
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
  const idx = (await llIndex(kv)).filter((x) => x && x.id);
  const page = idx.slice(offset, offset + limit);
  const items = [];
  for (const x of page) {
    const row = await kvJson(kv, 'll_' + (await phash(x.id)));
    if (!row) continue;
    items.push({
      id: row.id, title: row.title || '', artist: row.artist || '',
      authorName: row.authorName || '', dur: row.dur || 0, count: row.count || 0,
      at: row.at || 0, updatedAt: row.updatedAt || 0,
    });
  }
  return reply({ ok: true, items, total: idx.length, limit, offset }, 200, cors);
}

async function getLlSong(env, kv, id, cors) {
  const row = await kvJson(kv, 'll_' + (await phash(id)));
  if (!row) throw new HttpError(404, 'not_found');
  return reply({
    ok: true, id: row.id, title: row.title || '', artist: row.artist || '',
    authorName: row.authorName || '', dur: row.dur || 0, count: row.count || 0,
    at: row.at || 0, notes: row.notes || [],
  }, 200, cors);
}

async function deleteLlSong(request, env, kv, id, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  const ph = await phash(id);
  const row = await kvJson(kv, 'll_' + ph);
  if (!row) throw new HttpError(404, 'not_found');
  if (String(row.author || '') !== me.uid) throw new HttpError(403, 'not_author');
  await kv.delete('ll_' + ph);
  await llWriteIndex(kv, (await llIndex(kv)).filter((x) => String(x && x.id) !== id));
  return reply({ ok: true }, 200, cors);
}

// 按 IP 的每日限额（评分 / BUG / 浏览打点用）：X-Device 之类的身份头是客户端自己报的，
// 光靠它防不住刷。拿不到 IP 就不限（本地测试），拿得到就按天计数。
const HOME_IP_MAX = { rate: 40, bug: 10, visit: 600 };
async function ipLimit(kv, request, tag) {
  const ip = clientIp(request);
  if (!ip) return;
  const key = 'hl_' + tag + '_' + (await ihash(ip)) + '_' + dayKeyFlat();
  const n = await kvNum(kv, key);
  if (n >= HOME_IP_MAX[tag]) throw new HttpError(429, 'rate');
  await kv.put(key, String(n + 1));
}

// ------------------------------------------------------------------ 首页评分 / BUG 反馈
// 表结构（KV）：
//   hragg_{game}           = JSON {n, sum}     综合分：人数与总星数
//   hrv_{game}_{voterhash} = JSON {stars, at, text}  一个人对一个游戏只有一条，重复提交是改分
//   bug_{id}               = JSON {game, text, contact, ver, ua, at}
//   bug_idx                = JSON [id...]      最新的在前，只留 500 条给作者看
// 为什么不做严格去重/防刷：这是同人站的评分，量级小、收益低。
// 但 agg 用「读改写」会有并发丢失，所以写入时用 after-write 重算兜底（见 postHomeRate）。
const HOME_GAMES = new Set(['detective', 'merge', 'bird', 'binding', 'idle', 'survivors', 'protocol', 'wolf', 'deathreport', 'g2048', 'duel', 'reign', 'lovelive', 'keeper', 'roulette', 'bugfight', 'bazaar', 'fake', 'block', 'dadimao']);
const BUG_IDX_MAX = 500;

// 评分身份：登录用 uid，没登录用本机随机 id（前端 X-Device），都没有就不给投
async function homeVoter(request, env, kv) {
  const me = await whoami(request, env, kv);
  if (me && me.uid) return 'u:' + me.uid;
  const dev = str(request.headers.get('X-Device'), 40).replace(/[^A-Za-z0-9_-]/g, '');
  return dev ? 'd:' + dev : '';
}

// 显示名：登录用户用昵称，游客不留名（评分详情里显示「匿名玩家」）
async function homeName(request, env, kv) {
  const me = await whoami(request, env, kv);
  return me && me.name ? str(me.name, 20) : '';
}

// 评分详情索引：hri_{game} = [{v, s, t, at, n}]，新的在前，最多 200 条。
// v 是投票人哈希的前 12 位（只用来判断「这条是不是我的」，不可逆），s 星数，t 短评，n 昵称。
const REVIEW_MAX = 200;
async function readReviews(kv, game, weak = false) {
  const raw = await kvJson(kv, 'hri_' + game, weak);
  return Array.isArray(raw) ? raw : null;
}
async function saveReview(kv, game, vh, stars, text, name) {
  const list = (await readReviews(kv, game)) || [];
  const v = vh.slice(0, 12);
  const at = Date.now();
  const rest = list.filter((x) => x && x.v !== v);
  rest.unshift({ v, s: stars, t: text, at, n: name });
  await kv.put('hri_' + game, JSON.stringify(rest.slice(0, REVIEW_MAX)));
}

// GET /home/reviews?game=x&limit=50 —— 一个游戏的评分详情：综合分、各星人数分布、最近的短评
async function getHomeReviews(request, env, kv, url, cors) {
  const game = str(url.searchParams.get('game'), 32).trim();
  if (!HOME_GAMES.has(game)) throw new HttpError(400, 'bad_game');
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  const agg = await kvJson(kv, 'hragg_' + game, true);
  const n = Number(agg && agg.n) || 0;
  const sum = Number(agg && agg.sum) || 0;

  let list = await readReviews(kv, game);
  // 老数据（详情索引上线之前的评分）：存储支持列举时，第一次来看详情就补建一次
  if (!list && n > 0 && typeof kv.list === 'function') {
    try {
      const keys = (await kv.list('hrv_' + game + '_', 300)).slice(0, 300);
      const rows = await mapLimit(keys, 6, async (k) => {
        const r = await kvJson(kv, k);
        return r && r.stars ? { v: String(k).slice(('hrv_' + game + '_').length, ('hrv_' + game + '_').length + 12), s: Number(r.stars) || 0, t: str(r.text, 120), at: Number(r.at) || 0, n: '' } : null;
      });
      list = rows.filter(Boolean).sort((a, b) => b.at - a.at).slice(0, REVIEW_MAX);
      await kv.put('hri_' + game, JSON.stringify(list));
    } catch { list = null; }
  }
  list = list || [];

  const voter = await homeVoter(request, env, kv);
  const mineV = voter ? (await vhash(voter)).slice(0, 12) : '';
  const dist = [0, 0, 0, 0, 0];
  for (const x of list) if (x.s >= 1 && x.s <= 5) dist[x.s - 1] += 1;
  const items = list.slice(0, limit).map((x) => ({
    s: x.s, t: x.t || '', at: x.at || 0, n: x.n || '', mine: !!mineV && x.v === mineV,
  }));
  return reply({
    ok: true, game, n, sum, avg: n ? Math.round((sum / n) * 10) / 10 : 0,
    dist, sample: list.length, items,
  }, 200, cors);
}

// GET /home/ratings?games=a,b
async function getHomeRatings(request, env, kv, url, cors) {
  const games = [...new Set(String(url.searchParams.get('games') || '')
    .split(',').map((x) => x.trim()).filter((g) => HOME_GAMES.has(g)))].slice(0, 20);

  const voter = await homeVoter(request, env, kv);
  const vh = voter ? await vhash(voter) : '';
  const items = {};
  const mine = {};

  await Promise.all(games.map(async (g) => {
    const agg = await kvJson(kv, 'hragg_' + g, true);
    const n = Number(agg && agg.n) || 0;
    const sum = Number(agg && agg.sum) || 0;
    items[g] = { n, sum, avg: n ? Math.round((sum / n) * 10) / 10 : 0 };
    if (vh) {
      const own = await kvJson(kv, 'hrv_' + g + '_' + vh);
      if (own && own.stars) mine[g] = { stars: Number(own.stars) || 0, text: String(own.text || '') };
    }
  }));

  return reply({ ok: true, items, mine, canVote: Boolean(voter) }, 200, cors);
}

// POST /home/rate { game, stars, text }
async function postHomeRate(request, env, kv, cors) {
  const b = await readJson(request, 4 * 1024);
  const game = str(b.game, 32).trim();
  const stars = Math.round(Number(b.stars));
  if (!HOME_GAMES.has(game)) throw new HttpError(400, 'bad_game');
  if (!(stars >= 1 && stars <= 5)) throw new HttpError(400, 'bad_stars');

  const voter = await homeVoter(request, env, kv);
  if (!voter) throw new HttpError(401, 'need_device');
  await ipLimit(kv, request, 'rate');
  const vh = await vhash(voter);

  const key = 'hrv_' + game + '_' + vh;
  const old = await kvJson(kv, key);
  const prev = old && old.stars ? Number(old.stars) : 0;

  const agg = await kvJson(kv, 'hragg_' + game);
  const n0 = Number(agg && agg.n) || 0;
  const sum0 = Number(agg && agg.sum) || 0;
  // 第一次投：人数 +1；改分：人数不变，只换星数
  const n = prev ? n0 : n0 + 1;
  const sum = Math.max(0, sum0 - prev + stars);

  await kv.put(key, JSON.stringify({ stars, text: str(b.text, 120), at: Date.now() }));
  await kv.put('hragg_' + game, JSON.stringify({ n, sum }));
  await saveReview(kv, game, vh, stars, str(b.text, 120), await homeName(request, env, kv));

  return reply({
    ok: true,
    item: { n, sum, avg: n ? Math.round((sum / n) * 10) / 10 : 0 },
    mine: { stars, text: str(b.text, 120) },
  }, 200, cors);
}

// POST /home/bug { game, text, contact, ver, ua }
async function postHomeBug(request, env, kv, cors) {
  const b = await readJson(request, 16 * 1024);
  const text = str(b.text, 1200).trim();
  if (text.length < 8) throw new HttpError(400, 'too_short');
  await ipLimit(kv, request, 'bug');

  const game = HOME_GAMES.has(str(b.game, 32)) ? str(b.game, 32) : 'home';
  // 编号好念一点：B-日期后六位-三位随机
  const id = 'B-' + Date.now().toString(36).slice(-6).toUpperCase() + '-' +
    Math.random().toString(36).slice(2, 5).toUpperCase();

  // key 命名统一只用字母数字下划线（真 KV 会拒掉短横线，Blob 也别指望它能转义），编号里的 - 抹掉再当 key
  await kv.put('bug_' + id.replace(/-/g, ''), JSON.stringify({
    id, game, text,
    contact: str(b.contact, 80),
    ver: str(b.ver, 16),
    ua: str(b.ua || request.headers.get('User-Agent'), 300),
    at: Date.now(),
  }));
  const idx = await kvJson(kv, 'bug_idx') || [];
  idx.unshift(id);
  await kv.put('bug_idx', JSON.stringify(idx.slice(0, BUG_IDX_MAX)));

  return reply({ ok: true, id }, 200, cors);
}

// ------------------------------------------------------------------ 站点统计（注册用户 / 今日浏览 / 总浏览）
// 存储只有两个键，读一次写一次，别为了「好看」拆成四个：
//   pv  = { t: 总浏览, d: 'YYYY-MM-DD', n: 当天浏览 }
//   usr_n = 登录过本站的账号数（touchUser 里维护）
// 为什么不做 UV / 来源分析：Blob 没有自增也没有查询，量级小的时候多记一个维度就是多一次写入。
const ADMIN_NAME = '姜酒';       // 首次认领用显示名，认领后钉死 uid（见 isAdmin）

async function getStats(request, env, kv, cors) {
  // 强读：这两个数（尤其总浏览）是要拿去对账的，吃一次旧缓存就会显示成更小的数
  const pv = await kvJson(kv, 'pv');
  const day = dayKey();
  const total = Number(pv && pv.t) || 0;
  const today = pv && pv.d === day ? (Number(pv.n) || 0) : 0;
  const users = await kvNum(kv, 'usr_n', true);
  return reply({ ok: true, users, today, total, day }, 200, cors);
}

// POST /visit { p } —— 页面自己打点。不做去重：PV 本来就是「看了几次」。
// 以前每次打点都是「读 IP 计数 + 写 IP 计数 + 强一致读 pv + 写 pv」四次存储操作，还全砸在同一个 pv 键上：
// 访问一多就是存储限流的头号来源（也会互相覆盖丢计数）。现在：自己站点的打点不限流、不按 IP 记账；
// 计数先攒在边缘实例的内存里，每 10 秒才合并写一次存储（实例回收时最多丢这 10 秒的零头，PV 不需要精确到个位）。
let pvPending = 0;
let pvFlushAt = 0;
let pvCache = null;
const PV_FLUSH_MS = 10 * 1000;
async function postVisit(request, env, kv, cors) {
  const day = dayKey();
  pvPending++;
  const now = Date.now();
  if (!pvCache || now - pvFlushAt >= PV_FLUSH_MS) {
    const add = pvPending;
    pvPending = 0;
    pvFlushAt = now;
    try {
      const pv = await kvJson(kv, 'pv');
      const seenT = Number(pv && pv.t) || 0;
      const seenN = pv && pv.d === day ? (Number(pv.n) || 0) : 0;
      // 边缘存储偶尔会回一份旧副本（弱一致）。本实例见过的最大值要记住：
      // 拿旧值 + add 写回去，会把总浏览直接写小一截（看报那边 1800 → 28 就是这么来的）。
      const baseT = pvCache ? Math.max(seenT, Number(pvCache.t) || 0) : seenT;
      const baseN = pvCache && pvCache.d === day ? Math.max(seenN, Number(pvCache.n) || 0) : seenN;
      pvCache = { t: baseT + add, d: day, n: baseN + add };
      await kv.put('pv', JSON.stringify(pvCache));
    } catch {
      pvPending += add;      // 这次没写成，下一次一起补
    }
  } else if (pvCache.d !== day) {
    pvCache = { t: pvCache.t, d: day, n: 0 };
  }
  const base = pvCache || { t: 0, n: 0 };
  // 跨过零点时把昨天的 n 当今天用会让「今日浏览」直接跳成昨天的数
  const todayNow = (base.d === day ? (Number(base.n) || 0) : 0) + pvPending;
  const users = await kvNum(kv, 'usr_n', true);
  return reply({ ok: true, users, today: todayNow, total: (Number(base.t) || 0) + pvPending, day }, 200, cors);
}

// ------------------------------------------------------------------ 管理员
// 「仅姜酒可见」怎么保证：先看 kv 里钉住的 admin_uid；没有钉的时候，
// 显示名必须是「姜酒」的那次登录才能认领，认领后 uid 写死，
// 别人把昵称改成「姜酒」也进不来（昵称可以重名、可以随时改，拿它当钥匙是不安全的）。
// 也可以在环境变量里配 ZJTT_ADMIN_UIDS（逗号分隔）直接指定，省掉认领这一步。
function adminPinned(env) {
  return String((env && env.ZJTT_ADMIN_UIDS) || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
}

// 昵称里常有首尾空格、全角空格、零宽字符；比较前先归一化，否则「姜酒 」认领不了
const normName = (s) => String(s || '').replace(/[\s\u3000\u200b-\u200d\ufeff]/g, '').toLowerCase();

async function isAdmin(env, kv, me) {
  if (!me || !me.uid) return false;
  const fixed = adminPinned(env);
  if (fixed.length) return fixed.includes(String(me.uid));
  const pin = await kv.get('admin_uid');
  if (pin) return String(pin) === String(me.uid);
  if (normName(me.name) === normName(ADMIN_NAME)) {
    await kv.put('admin_uid', String(me.uid));
    return true;
  }
  return false;
}

// 403 时把「为什么不是」一起回给前端。不给的话管理页只能写「你不是站长」，
// 站长本人看到了也没法判断是昵称不对、还是这个位置已经被别人的账号占了。
async function adminWhy(env, kv, me) {
  const name = (me && me.name) || '';
  const uid = (me && me.uid) || '';
  const fixed = adminPinned(env);
  if (fixed.length) {
    return { name, uid, pinned: null, reason: 'allowlist',
      hint: '服务端配了 ZJTT_ADMIN_UIDS，只认名单里的 uid。把下面这个 uid 加进去再重新部署。' };
  }
  const pin = await kv.get('admin_uid');
  if (pin) {
    const same = String(pin) === String(uid);
    return { name, uid, pinned: String(pin), reason: same ? 'ok' : 'pinned',
      hint: same ? '' : 'admin_uid 已经被另一个账号占住了（可能是同名的另一个人先登录过）。删掉这个键，或改用 ZJTT_ADMIN_UIDS 指定。' };
  }
  return { name, uid, pinned: null, reason: 'name',
    hint: `当前显示名是「${name}」，第一次认领要求正好是「${ADMIN_NAME}」（不区分首尾空格）。` };
}

// 403 的原因给前端看，但不带站长的 uid
const publicWhy = (w) => { if (w && typeof w === 'object') { const { pinned, ...rest } = w; return rest; } return w; };

// 从账号档案里挑出「数据情况」——只取概览用的几个数，别把整份文档甩给列表
function acctBrief(doc) {
  const d = doc && typeof doc === 'object' ? doc : null;
  if (!d) return null;
  const st = d.st && typeof d.st === 'object' ? d.st : {};
  return {
    cr: Number(d.cr) || 0,
    played: Number(st.played) || 0,
    won: Number(st.won) || 0,
    cg: Array.isArray(d.cg) ? d.cg.length : 0,
    mb: Number(d.mb) || 0,
    bb: Number(d.bb) || 0,
    hi: Array.isArray(d.hi) ? d.hi.length : 0,
    at: Number(d.at) || 0,
    // 九个游戏的进度摘要（前端 js/gamestats.js 的 digest）：原样透传，后台按固定顺序读。
    // 老档案没有这个字段 → null，后台显示「还没上报」，不是 0。
    gd: (d.gd && typeof d.gd === 'object' && !Array.isArray(d.gd)) ? d.gd : null,
  };
}

// GET /admin/overview
// 读一次失败就再试一次，还不行给默认值：后台概览一口气读几百个键，Blob 偶尔限流，
// 不能因为某一个键读挂就整页 500
async function softly(fn, dflt) {
  for (let i = 0; i < 3; i++) {
    try { return await fn(); } catch { /* 限流多半是瞬时的：退一小步再试 */ }
    await new Promise((res) => setTimeout(res, 150 * (i + 1) * (i + 1)));
  }
  return dflt;
}

// 用户名册快照：后台概览 / 批量发放都要「所有用户」，原来每次都把几十上百个 usr_ 键各读一遍。
// 现在合成一份 usr_dir 快照存着，10 分钟内（或人数没变）直接用；点后台的「刷新」才强制重建。
const DIR_TTL = 10 * 60 * 1000;
async function loadDirectory(kv, fresh = false) {
  const cur = await softly(() => kvJson(kv, 'usr_dir'), null);
  const count = await softly(() => kvNum(kv, 'usr_n'), 0);
  const stale = !cur || !Array.isArray(cur.users) || Date.now() - Number(cur.at) > DIR_TTL;
  const short = cur && Array.isArray(cur.users) && count > cur.users.length;   // 有新注册的人：快照落后了
  if (!fresh && !stale && !short) return { users: cur.users, failed: 0, listed: cur.users.length, cached: true };
  const keys = (await softly(() => listKeys(kv, 'usr_', 1000), [])).filter((k) => k !== 'usr_n' && k !== 'usr_dir').slice(0, 800);
  const old = new Map(((cur && cur.users) || []).map((u) => [u.k, u]));
  let failed = 0;
  const rows = await mapLimit(keys, 3, async (k) => {
    const raw = await softly(() => kv.get(k, { weak: true }), undefined);
    if (raw === undefined) { failed++; return old.get(k) || null; }     // 读不出来就沿用上次快照里的这个人
    try { const u = JSON.parse(raw || 'null'); return u && u.uid ? { k, uid: String(u.uid), name: String(u.name || ''), at: Number(u.at) || 0, seen: Number(u.seen) || 0 } : null; } catch { return null; }
  });
  const users = rows.filter(Boolean);
  if (users.length) { try { await kv.put('usr_dir', JSON.stringify({ at: Date.now(), users })); } catch { /* 写不进也能用这一次的结果 */ } }
  return { users, failed, listed: keys.length, cached: false };
}

async function getAdminOverview(request, env, kv, cors, url) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  if (!(await isAdmin(env, kv, me))) throw new HttpError(403, 'not_admin', publicWhy(await adminWhy(env, kv, me)));

  // 只读一份用户索引（见 ixUpsert），不再逐人读键
  const ix = await ixRead(kv, false);
  const users = Object.values(ix.u).filter((e) => e && e.u).map((e) => ({
    uid: String(e.u), name: String(e.n || ''), at: Number(e.at) || 0, seen: Number(e.seen) || 0, acct: e.a || null,
  })).sort((a, b) => (b.seen || b.at) - (a.seen || a.at));
  const pv = await softly(() => kvJson(kv, 'pv'), null);
  const day = dayKey();
  const bugs = await softly(() => kvJson(kv, 'bug_idx', true), null);
  const usrN = await softly(() => kvNum(kv, 'usr_n', true), 0);
  void url;

  return reply({
    ok: true,
    me: { uid: me.uid, name: me.name },
    stats: {
      users: Number(usrN) || users.length,
      today: pv && pv.d === day ? (Number(pv.n) || 0) : 0,
      total: Number(pv && pv.t) || 0,
      bugs: Array.isArray(bugs) ? bugs.length : 0,
      synced: users.filter((u) => u.acct).length,
      indexed: users.length, listed: users.length, failed: 0,
    },
    users,
  }, 200, cors);
}

// GET /admin/idle-save?uid=… —— 管理员查看某个账号的挂机前夜云存档摘要（只读，不回存档正文）。
// 账号档案里的 gd 只在个人中心等页面同步时才更新，可能是旧的；这里读的是挂机前夜自己上传的那份云存档，
// 并给出几条一眼能看出异常的对照。
async function getAdminIdleSave(request, env, kv, url, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  if (!(await isAdmin(env, kv, me))) throw new HttpError(403, 'not_admin', publicWhy(await adminWhy(env, kv, me)));
  const uid = str(url.searchParams.get('uid'), 64).trim();
  if (!uid) throw new HttpError(400, 'bad_uid');
  const row = await kvJson(kv, 'sv_' + (await uhash(uid)) + '_idle');
  if (!row) return reply({ ok: true, found: false }, 200, cors);
  const d = await idleDoc(row.data);
  if (!d || typeof d !== 'object') return reply({ ok: true, found: true, broken: true, ver: row.ver, at: row.at }, 200, cors);
  const num = (x) => Math.round(Number(x) || 0);
  const stats = d.stats && typeof d.stats === 'object' ? d.stats : {};
  const roster = d.roster && typeof d.roster === 'object' ? Object.entries(d.roster) : [];
  // od = 超限层数。直升券的问题落在超限上（站长口径），摘要里不带 od 就根本看不出谁被旧券改过。
  const top = roster.map(([slug, r]) => ({ slug, lv: num(r && r.lv), star: num(r && r.star), brk: num(r && r.brk), od: num(r && r.od) }))
    .sort((a, b) => b.lv - a.lv || b.star - a.star).slice(0, 12);
  // 旧版直升券（0.15.x ~ 0.16.2）的签名：超限满 99（站长确认券的改动落在超限上；叠位只作参考）。
  // 命中的账号说明还没被处理过 —— 一进 0.17.0 就会被本地定向修正/旧回档碰到。这里只读，不动存档。
  const directHit = roster
    .filter(([, r]) => r && num(r.od) >= 99)
    .map(([slug, r]) => ({ slug, star: num(r.star), od: num(r.od) }));
  const play = num(d.play), battles = num(stats.battles), wins = num(stats.wins), maxStage = num(d.maxStage);
  const wall = num(d.lastSeen) && num(d.created) ? Math.round((num(d.lastSeen) - num(d.created)) / 1000) : 0;
  const flags = [];
  // 每场战斗约 25 秒；游玩时长明显短于「打过的场数 × 25 秒」→ 数据对不上
  if (battles && play < battles * 25 * 0.5) flags.push(`游玩 ${play} 秒，却记了 ${battles} 场战斗（按每场约 25 秒至少要 ${Math.round(battles * 12.5)} 秒）`);
  // 推到第 N 关至少要赢过差不多 N 场
  if (maxStage > 5 && wins < maxStage * 0.5) flags.push(`最高 ${maxStage} 关，累计胜场只有 ${wins}`);
  if (maxStage > 5 && play < maxStage * 6) flags.push(`最高 ${maxStage} 关，游玩只有 ${play} 秒（约 ${Math.round(play / 60)} 分钟）`);
  const star99 = top.filter((t) => t.star >= 99).length;
  if (star99 >= 3 && play < 36000) flags.push(`${star99} 位唤醒体已叠满 99，游玩却不到 10 小时`);
  if (directHit.length) flags.push(`${directHit.length} 位唤醒体超限满 99：用过旧版直升券，还没被处理过`);
  return reply({
    ok: true, found: true, ver: num(row.ver), cloudAt: num(row.at), rev: num(row.rev), meta: row.meta || null,
    summary: {
      created: num(d.created), lastSeen: num(d.lastSeen), play, wallSeconds: wall, maxStage, stage: num(d.stage),
      gold: num(d.gold), tickets: num(d.tickets), cores: num(d.cores), coresBase: d.coresBase == null ? null : num(d.coresBase),
      battles, wins, pulls: num(stats.pulls), kills: num(stats.kills), goldEarned: num(stats.gold), coresSpent: num(stats.coresSpent),
      roster: roster.length, giftIds: Array.isArray(d.giftIds) ? d.giftIds.length : 0, ach: d.ach && typeof d.ach === 'object' ? Object.keys(d.ach).length : 0,
    },
    top, flags,
    // 存档版本：v < 4 = 还没进过 0.17.0，回档还没在本地跑过
    saveVersion: num(d.v),
    // directFix.hit > 0 = 还带着旧券签名，等着自动回档；fixed = 本地一次性修复标记（新版新档也是 1，不能当「已回档」用）
    directFix: { hit: directHit.length, chars: directHit.slice(0, 20), fixed: num(d.fix && d.fix.direct), vouchers: num(d.vouchers && d.vouchers.direct) },
  }, 200, cors);
}

// 补全索引（索引上线之前就注册的老用户还没有那一行）：前端先 GET 键名清单，再每次 POST 几个键，
// 每次请求只读十来个键、写一次索引，不会超时。
async function getReindexKeys(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  if (!(await isAdmin(env, kv, me))) throw new HttpError(403, 'not_admin', publicWhy(await adminWhy(env, kv, me)));
  const keys = (await listKeys(kv, 'usr_', 1000)).filter((k) => /^usr_[A-Za-z0-9]+$/.test(k) && k !== 'usr_n' && k !== 'usr_dir');
  return reply({ ok: true, keys }, 200, cors);
}
async function postReindex(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  if (!(await isAdmin(env, kv, me))) throw new HttpError(403, 'not_admin', publicWhy(await adminWhy(env, kv, me)));
  const b = await readJson(request, 8 * 1024);
  const keys = (Array.isArray(b.keys) ? b.keys : []).map((k) => str(k, 80)).filter((k) => /^usr_[A-Za-z0-9]+$/.test(k)).slice(0, 10);
  const patches = await mapLimit(keys, 4, async (k) => {
    const raw = await softly(() => kv.get(k, { weak: true }), null);
    let u = null;
    try { u = JSON.parse(raw || 'null'); } catch { u = null; }
    if (!u || !u.uid) return null;
    const uh = k.slice(4);
    const a = await softly(() => kvJson(kv, 'acct_' + uh, true), null);
    const sv = await softly(() => kvJson(kv, 'sv_' + uh + '_idle', true), null);
    let il = sv && sv.meta ? { ...sv.meta } : null;
    if (sv && il && !(Array.isArray(il.team) && il.team.length) && typeof sv.data === 'string') {
      il.team = teamOfIdle(await idleDoc(sv.data));   // 正文坏了 / 解不开就没有阵容
    }
    return [uh, { u: String(u.uid), n: String(u.name || ''), at: Number(u.at) || 0, seen: Number(u.seen) || 0, ...(a && a.doc ? { a: ixAcct(a.doc) } : {}), ...(il ? { il } : {}) }];
  });
  const ok = patches.filter(Boolean);
  if (ok.length) {
    await softly(async () => {
      const d = await ixRead(kv, false);
      for (const [uh, pt] of ok) d.u[uh] = { ...(d.u[uh] || {}), ...pt };
      d.at = Date.now();
      await kv.put(IX_KEY, JSON.stringify(d));
      return true;
    }, false);
  }
  return reply({ ok: true, done: ok.length, asked: keys.length }, 200, cors);
}

// 赠礼记录：银芯 amount、挂机前夜唤醒体 awk（slug 列表）、免费回溯券 rw（张）。三样可以只发一样。
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
function cleanAwk(v) {
  const list = Array.isArray(v) ? v : [];
  return [...new Set(list.map((x) => str(x, 40).trim()).filter((x) => SLUG_RE.test(x)))].slice(0, 20);
}
// 免费回溯券：一张 = 一次角色 / 装备回溯不花银芯。单条赠礼最多 99 张，够发全服补偿了
function cleanRw(v) {
  const n = Math.floor(Number(v) || 0);
  return n > 0 ? Math.min(99, n) : 0;
}
// 挂机前夜的其他赠礼道具：召唤券（tk，每条最多 9999 张）、金币（gold，每条最多 10 亿；后期一小时就几百万，再大没意义）
function cleanTk(v) {
  const n = Math.floor(Number(v) || 0);
  return n > 0 ? Math.min(9999, n) : 0;
}
function cleanGold(v) {
  const n = Math.floor(Number(v) || 0);
  return n > 0 ? Math.min(1e9, n) : 0;
}

// 赠礼存成一份文档 gx_idx（最近 100 条，每条自带收件范围）：
//   · 发给所有人：rec.all = true，一次写入，不管有多少账号；
//   · 发给指定的人：rec.to = [uhash...]，同样一次写入。
// 原来是「每个收件人各写一份 gm_<uhash> 列表」（读 + 改 + 写，N 个人 = 3N 次存储操作），
// 一个站有几十上百个账号就会撞上存储限流、整批失败（发放显示 0/60 就是这个）。
// 现在发放永远只有「读一份索引 + 写一份索引」两次存储操作，领取时用户读这一份（内存缓存 20 秒）。
const GX_KEY = 'gx_idx';
async function putGrantDoc(kv, rec) {
  const ok = await softly(async () => {
    const cur = await kvJson(kv, GX_KEY);
    const list = Array.isArray(cur) ? cur : [];
    list.unshift(rec);
    await kv.put(GX_KEY, JSON.stringify(list.slice(0, 100)));
    return true;
  }, false);
  if (!ok) throw new HttpError(503, 'store_busy', '存储暂时写不进去（多半是限流），稍等几秒再发一次；这次没有发出去。');
  gxCache.delete(kv);
}
const gxCache = new WeakMap();
async function readGrantDoc(kv) {
  const hit = gxCache.get(kv);
  if (hit && Date.now() - hit.at < 20 * 1000) return hit.list;
  const cur = await softly(() => kvJson(kv, GX_KEY, true), null);
  const list = Array.isArray(cur) ? cur : [];
  gxCache.set(kv, { at: Date.now(), list });
  return list;
}
function grantRecord(b, me, to) {
  const amount = Math.round(Number(b.amount) || 0);
  const awk = cleanAwk(b.awk);
  const rw = cleanRw(b.rw);
  const tk = cleanTk(b.tk);
  const gold = cleanGold(b.gold);
  const note = str(b.note, 120).trim();
  if (!(amount >= 0 && amount <= 100000)) throw new HttpError(400, 'bad_amount');
  if (!amount && !awk.length && !rw && !tk && !gold) throw new HttpError(400, 'bad_amount');
  const id = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const rec = { id, amount, note, at: Date.now(), by: me.name || me.uid };
  if (awk.length) rec.awk = awk;
  if (rw) rec.rw = rw;
  if (tk) rec.tk = tk;
  if (gold) rec.gold = gold;
  if (to != null) rec.to = to;
  return rec;
}

// GET /admin/bugs?limit=100 —— 管理员看 BUG 反馈详情（以前只统计了条数，正文写进去却没有任何读取入口）。
// bug_idx 是编号索引（最新在前），正文各存一个 bug_<编号>；一次最多读 100 条，读不出来的编号跳过。
async function getAdminBugs(request, env, kv, url, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  if (!(await isAdmin(env, kv, me))) throw new HttpError(403, 'not_admin', publicWhy(await adminWhy(env, kv, me)));
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  const idx = await softly(() => kvJson(kv, 'bug_idx', true), null);
  const ids = Array.isArray(idx) ? idx : [];
  const items = [];
  for (let i = 0; i < ids.length && items.length < limit; i += 8) {
    const part = ids.slice(i, i + 8);
    const rows = await Promise.all(part.map((id) => softly(() => kvJson(kv, 'bug_' + String(id).replace(/-/g, ''), true), null)));
    for (const r of rows) if (r && r.text && items.length < limit) items.push({ id: String(r.id || ''), game: String(r.game || ''), text: String(r.text), contact: String(r.contact || ''), ver: String(r.ver || ''), ua: String(r.ua || ''), at: Number(r.at) || 0 });
  }
  return reply({ ok: true, total: ids.length, items }, 200, cors);
}

// POST /admin/grant { uid, amount, awk?, note }
// 走「赠礼」而不是直接改别人的档案：账号档案有版本号乐观锁，管理员硬写会和
// 用户那次同步撞车。赠礼是追加式记录，用户下次同步时幂等领取（js/account.js 的 claimGrants）。
async function postAdminGrant(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  if (!(await isAdmin(env, kv, me))) throw new HttpError(403, 'not_admin', publicWhy(await adminWhy(env, kv, me)));

  const b = await readJson(request, 4 * 1024);
  const uid = str(b.uid, 64).trim();
  if (!uid) throw new HttpError(400, 'bad_uid');
  const rec = grantRecord(b, me, null);
  rec.to = [await uhash(uid)];
  await putGrantDoc(kv, rec);
  return reply({ ok: true, id: rec.id, amount: rec.amount, awk: rec.awk || [], rw: rec.rw || 0, tk: rec.tk || 0, gold: rec.gold || 0, uid, note: rec.note }, 200, cors);
}

// POST /admin/grant-batch { uids?: string[], all?: boolean, amount, awk?, note }
// 一次发给多人（或所有登录过本站的账号）。同一条赠礼共用一个 id：每个账号在自己本机各领一次。
async function postAdminGrantBatch(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) throw new HttpError(401, 'need_login');
  if (!(await isAdmin(env, kv, me))) throw new HttpError(403, 'not_admin', publicWhy(await adminWhy(env, kv, me)));

  const b = await readJson(request, 32 * 1024);
  let rec, total;
  if (b.all === true) {
    // 所有账号：一条记录，领取时按「是不是 all」匹配；人数只用来给后台显示
    total = Math.max(await softly(() => kvNum(kv, 'usr_n'), 0), 0);
    rec = grantRecord(b, me, total);
    rec.all = true;
  } else {
    const uids = [...new Set((Array.isArray(b.uids) ? b.uids : []).map((x) => str(x, 64).trim()).filter(Boolean))].slice(0, 500);
    if (!uids.length) throw new HttpError(400, 'bad_uid');
    total = uids.length;
    rec = grantRecord(b, me, total);
    rec.to = await Promise.all(uids.map((u) => uhash(u)));
  }
  await putGrantDoc(kv, rec);
  return reply({ ok: true, id: rec.id, amount: rec.amount, awk: rec.awk || [], rw: rec.rw || 0, tk: rec.tk || 0, gold: rec.gold || 0, sent: total, total, failed: 0, failedUids: [], note: rec.note }, 200, cors);
}

// ------------------------------------------------------------------ 榜单
// GET /board —— 各游戏榜单（公开）。数据全来自玩家自己的云端档案摘要（gd）与挂机云存档的摘要，
// 没登录 / 没同步过的人不会上榜。每次重算要读几百个键，所以缓存 3 分钟。
const BOARD_TTL = 60 * 1000;
// [游戏键, gd 键, 取分的下标, 说明, 副标]
// 唤醒王：决斗链接 / 弥萨格轮盘的九个段位名（榜单副标用）。改段位名时和 js/duel/tiers.js 的 TIERS 一起改。
// 必须和 js/duel/tiers.js 的 TIERS 逐项一致（后端读不到前端模块，只能抄一份；scripts/test_edge_api.mjs 会对一遍）。
// 以前只抄了前 9 段，12096 分（至尊唤醒王）的段位名是空的——榜单上只剩「58 胜 17 负」。
const DUEL_TIERS = ['见习守密人', '铜钥级', '银钥级', '金印级', '白夜级', '命轮师', '界域传说', '唤醒大师', '唤醒王', '唤醒王SS', '唤醒王SSS', '至尊唤醒王', '弥萨格校猫'];

const BOARD_SPEC = [
  // 战报侦探：按答对的题数排，副标写正确率；答对数相同时正确率高的在前
  { k: 'dr', gd: 'dr', i: 1, unit: '题', label: '答对题数',
    sub: (v) => (Number(v[0]) > 0 ? `正确率 ${Math.round((Number(v[1]) || 0) / Number(v[0]) * 100)}% · 共答 ${Number(v[0])} 题` : ''),
    tb: (v) => (Number(v[0]) > 0 ? (Number(v[1]) || 0) / Number(v[0]) : 0) },
  { k: 'mg', gd: 'mg', i: 0, unit: '分', label: '最高分' },
  { k: 'bd', gd: 'bd', i: 1, unit: '分', label: '最高分', sub: (v) => (v[0] ? `最深 ${Number(v[0])} 层` : '') },
  { k: 'bn', gd: 'bn', i: 0, unit: '层', label: '最深楼层', sub: (v) => (v[1] ? `通关 ${Number(v[1])} 次` : '') },
  { k: 'sv', gd: 'sv', i: 0, unit: '分', label: '最高分' },
  // 忘却协议：按无尽关最深波次排（gd.pf = [标准最远波次, 标准最高分, 守住次数, 无尽最深, 无尽最高分, 总对局]）。
  // 标准模式封顶十二波，永远比不过无尽关；2026-11 之前的老档案没有 v[3]，按 0 垫底。
  // 同波数比那一趟的分数（tb），再往后交给总对局数，不会出现完全并列。
  { k: 'pf', gd: 'pf', i: 3, unit: '波', label: '无尽最深',
    sub: (v) => [Number(v[4]) > 0 ? `无尽 ${Number(v[4])} 分` : '',
      Number(v[3]) > 0 && Number(v[0]) > 0 ? `标准第 ${Number(v[0])} 波` : ''].filter(Boolean).join(' · '),
    tb: (v) => Number(v[4]) || 0 },
  { k: 'wf', gd: 'wf', i: 1, unit: '胜', label: '胜场', sub: (v) => (v[0] ? `共 ${Number(v[0])} 局` : '') },
  // 弥萨格大逃杀：按确认的报告数排，副标写提交数与正确率；老档案（还没有这两项）退回按已复原记录数
  { k: 'dt', gd: 'dt', i: 4, unit: '份', label: '确认报告',
    alt: (v) => ({ score: Number(v[0]) || 0, unit: '条', sub: '已复原记录（暂无报告数据）' }),
    sub: (v) => (Number(v[3]) > 0 ? `提交 ${Number(v[3])} 份 · 正确率 ${Math.round((Number(v[4]) || 0) / Number(v[3]) * 100)}%` : ''),
    tb: (v) => (Number(v[3]) > 0 ? (Number(v[4]) || 0) / Number(v[3]) : 0) },
  // 忘却 2048：按显影分排，副标写最高合到的块
  { k: 'g2', gd: 'g2', i: 0, unit: '分', label: '最高分',
    sub: (v) => (Number(v[1]) > 1 ? `最高块 ${Number(v[1])}` : '') },
  // 唤醒王：决斗链接：按段位分排（只增不减，见 js/duel/rank.js），副标写段位名 + 人机战绩。
  // 段位名要和 js/duel/rank.js 的 TIERS 保持一致——后端读不到前端模块，只能抄一份在这。
  // 弥萨格王权：按结局数排（0~30，每个结局只能拿一次，刷不动），同数比最长任期天数；没有门槛
  { k: 'rg', gd: 'rg', i: 0, unit: '个结局', label: '结局数',
    sub: (v) => [Number(v[1]) > 0 ? `最长任期第 ${Number(v[1])} 天` : '', Number(v[2]) > 0 ? `当过 ${Number(v[2])} 任` : ''].filter(Boolean).join(' · '),
    tb: (v) => Number(v[1]) || 0 },
  // 杀死守密人：按已解锁结局数排（0~126，一格只能点亮一次，刷不动），
  // 同分时比见过的形态数（见 tb）
  { k: 'kp', gd: 'kp', i: 0, unit: '个结局', label: '结局数',
    sub: (v) => [Number(v[1]) > 0 ? `见过 ${Number(v[1])} 种形态` : '', Number(v[2]) > 0 ? `下过 ${Number(v[2])} 趟钥冢` : ''].filter(Boolean).join(' · '),
    tb: (v) => Number(v[1]) || 0 },
  // 电子斗蛐蛐：按最高荷包排（开局 1000），副标写夺冠桌数与总桌数；同分比夺冠桌数
  // lovelive！mori⭐mens！：按全谱最高单曲分排，副标写最长连击与玩过几张谱面（js/gamestats.js 的 out.ll = [最高分, 最长连击, 玩过的谱面数]）。
  // 之前前端的榜单页签、云端摘要都有 ll，唯独这里的 BOARD_SPEC 漏了它——所以榜单永远是空的，跟有没有人打完无关。
  { k: 'll', gd: 'll', i: 0, unit: '分', label: '最高分',
    sub: (v) => [Number(v[1]) > 0 ? `最长连击 ${Number(v[1])}` : '', Number(v[2]) > 0 ? `玩过 ${Number(v[2])} 张谱面` : ''].filter(Boolean).join(' · '),
    tb: (v) => Number(v[1]) || 0 },
  { k: 'bf', gd: 'bf', i: 0, unit: '筹码', label: '最高荷包',
    sub: (v) => (Number(v[2]) > 0 ? `夺冠 ${Number(v[1]) || 0} 桌 · 共 ${Number(v[2])} 桌` : ''),
    tb: (v) => Number(v[1]) || 0 },
  // 大巴扎：银钥：按「摊子分」排（js/gamestats.js 的 out.bz = [最高分, 最远第几天, 开摊次数, 打穿次数]），
  // 副标写走到第几天与通关次数；同分比谁走得远
  { k: 'bz', gd: 'bz', i: 0, unit: '分', label: '最高分',
    sub: (v) => [Number(v[1]) > 0 ? `最远第 ${Number(v[1])} 天` : '',
      Number(v[3]) > 0 ? `通关 ${Number(v[3])} 次` : ''].filter(Boolean).join(' · '),
    tb: (v) => Number(v[1]) || 0 },
  // 寻找伪人：Morimens：按最高分排（gd.fk = [最高分, 走到第几天, 结局数]），同分比活得更久
  { k: 'fk', gd: 'fk', i: 0, unit: '分', label: '最高分',
    sub: (v) => [Number(v[1]) > 0 ? `走到第 ${Number(v[1])} 天` : '', Number(v[2]) > 0 ? `结局 ${Number(v[2])} 种` : ''].filter(Boolean).join(' · '),
    tb: (v) => Number(v[1]) || 0 },
  // 蚀界方块：按「无尽关最高分」排（gd.bk = [无尽最高分, 那一趟消的行数, 已过关卡数]）。
  // 普通关是按评级过关，分高不代表什么；能无限比下去的只有无尽关，所以榜单只认它。
  { k: 'bk', gd: 'bk', i: 0, unit: '分', label: '无尽关最高分',
    sub: (v) => [Number(v[1]) > 0 ? `消 ${Number(v[1])} 行` : '',
      Number(v[2]) > 0 ? `过 ${Number(v[2])} 关` : ''].filter(Boolean).join(' · '),
    tb: (v) => Number(v[1]) || 0 },
  { k: 'dl', gd: 'dl', i: 0, unit: '分', label: '段位分',
    sub: (v) => {
      const t = Number(v[3]) || 0;
      const name = DUEL_TIERS[t] || '';
      const w = Number(v[1]) || 0, l = Number(v[2]) || 0;
      return [name, w + l > 0 ? `${w} 胜 ${l} 负` : ''].filter(Boolean).join(' · ');
    } },
  // 弥萨格轮盘：和决斗完全同构（段位分 + 胜负 + 段位下标），段位名共用同一张表
  { k: 'rl', gd: 'rl', i: 0, unit: '分', label: '段位分',
    sub: (v) => {
      const t = Number(v[3]) || 0;
      const name = DUEL_TIERS[t] || '';
      const w = Number(v[1]) || 0, l = Number(v[2]) || 0;
      return [name, w + l > 0 ? `${w} 胜 ${l} 负` : ''].filter(Boolean).join(' · ');
    } },
];
// 账号档案里除了 gd（九个游戏的摘要）还有几个老字段：合成最高分 mb、鸟弟 bb/bs、侦探 st。
// 老客户端只有这些、没有 gd，或者 gd 比它们旧——两边逐项取大，免得有人明明有上万分却上不了榜。
function mergeGd(doc) {
  const d = doc && typeof doc === 'object' ? doc : null;
  if (!d) return null;
  const gd = d.gd && typeof d.gd === 'object' && !Array.isArray(d.gd) ? { ...d.gd } : {};
  const num = (x) => Math.max(0, Math.round(Number(x) || 0));
  const vec = (k) => (Array.isArray(gd[k]) ? gd[k].map(num) : []);
  const mx = (a, i, v) => { a[i] = Math.max(num(a[i]), num(v)); return a; };
  const st = d.st && typeof d.st === 'object' ? d.st : {};
  gd.mg = mx(vec('mg'), 0, d.mb);
  gd.bd = mx(mx(vec('bd'), 0, d.bb), 1, d.bs);
  gd.dr = mx(mx(mx(vec('dr'), 0, st.played), 1, st.won), 2, st.best);
  return gd;
}
async function buildBoard(kv) {
  const ix = await ixRead(kv, false);
  const rows = Object.values(ix.u).filter((e) => e && e.u && e.n).map((e) => {
    const a = e.a || null;
    const gd = a ? mergeGd({ mb: a.mb, bb: a.bb, bs: a.bs, st: { played: a.played, won: a.won, best: a.best }, gd: a.gd }) : null;
    return { name: String(e.n).slice(0, 24), gd, il: e.il || null };
  });
  const users = rows.filter(Boolean);
  const out = {};
  for (const sp of BOARD_SPEC) {
    const list = [];
    for (const u of users) {
      const v = u.gd && Array.isArray(u.gd[sp.gd]) ? u.gd[sp.gd] : null;
      let score = v ? Math.round(Number(v[sp.i]) || 0) : 0;
      let sub = v && sp.sub ? sp.sub(v) : '', unit = '';
      if (!score && v && sp.alt && !(Number(v[3]) > 0)) { const a = sp.alt(v); score = a.score; sub = a.sub; unit = a.unit; }
      if (score > 0) list.push({ name: u.name, score, sub, ...(unit ? { unit } : {}), tb: sp.tb && v ? sp.tb(v) : 0 });
    }
    list.sort((a, b) => b.score - a.score || b.tb - a.tb);
    out[sp.k] = { label: sp.label, unit: sp.unit, items: list.slice(0, 20).map(({ tb, ...it }) => it) };
  }
  // 挂机前夜：主线通关进度 + 通关阵容（云存档摘要里的 team），没上传云存档的退回档案里的最高关卡
  const il = [];
  for (const u of users) {
    const m = u.il, g = u.gd && Array.isArray(u.gd.il) ? u.gd.il : null;
    const stage = Math.max(Number(m && m.maxStage) || 0, Number(g && g[2]) || 0);
    if (stage > 0) il.push({ name: u.name, score: stage, team: m && Array.isArray(m.team) ? m.team : [] });
  }
  il.sort((a, b) => b.score - a.score);
  out.il = { label: '主线通关', unit: '关', items: il.slice(0, 20) };
  return out;
}
async function getBoard(request, env, kv, cors) {
  const cur = await kvJson(kv, 'board_cache', true);
  if (cur && Date.now() - Number(cur.at) < BOARD_TTL && cur.games) return reply({ ok: true, at: cur.at, games: cur.games }, 200, cors);
  const games = await buildBoard(kv);
  const at = Date.now();
  try { await kv.put('board_cache', JSON.stringify({ at, games })); } catch { /* 缓存写失败也要给结果 */ }
  return reply({ ok: true, at, games }, 200, cors);
}

// GET /grants/mine —— 登录用户拉自己还没领的赠礼（前端按已领 id 过滤，天然幂等）
async function getMyGrants(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) return reply({ ok: true, items: [] }, 200, cors);
  const uh = await uhash(me.uid);
  const legacy = await softly(() => kvJson(kv, 'gm_' + uh, true), null);      // 老版本按人存的赠礼，继续认
  const doc = await readGrantDoc(kv);
  // 「发给所有人」只发给发放那一刻已经注册的账号：之后才来的新用户不该白捡一份旧赠礼
  let regAt = 0;
  if (doc.some((g) => g && g.all === true)) {
    const raw = await softly(() => kv.get('usr_' + uh, { weak: true }), null);
    try { regAt = Number(JSON.parse(raw || 'null').at) || 0; } catch { regAt = 0; }
  }
  const mineDoc = doc.filter((g) => g && ((g.all === true && regAt > 0 && regAt <= Number(g.at)) || (Array.isArray(g.to) && g.to.includes(uh))));
  const all = [...(Array.isArray(legacy) ? legacy : []), ...mineDoc];
  const seen = new Set();
  return reply({
    ok: true,
    items: all.map((g) => ({
      id: String(g.id || ''), amount: Number(g.amount) || 0, note: String(g.note || ''), at: Number(g.at) || 0,
      awk: cleanAwk(g.awk), rw: cleanRw(g.rw), tk: cleanTk(g.tk), gold: cleanGold(g.gold),
    })).filter((g) => g.id && (g.amount > 0 || g.awk.length || g.rw > 0 || g.tk > 0 || g.gold > 0) && !seen.has(g.id) && seen.add(g.id)),
  }, 200, cors);
}

// GET /whoami —— 前端用来判断「我是不是管理员」（只回名字与 flag，不回 uid）
async function getWhoami(request, env, kv, cors) {
  const me = await whoami(request, env, kv);
  if (!me) return reply({ ok: true, logged: false, admin: false }, 200, cors);
  const admin = await isAdmin(env, kv, me);
  const why = admin ? {} : await adminWhy(env, kv, me);
  // pinned 是站长的 uid，不能发给别的账号；hint 里本来也不含它
  if (why && 'pinned' in why) delete why.pinned;
  return reply({ ok: true, logged: true, name: me.name, uid: me.uid, admin, ...why }, 200, cors);
}

// ------------------------------------------------------------------ 路由
export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const cors = corsHeaders(request.headers.get('Origin') || '', env);

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  // 挂在 /api/[[default]] 下，先把 /api 前缀剥掉，后面按原来的路径分发
  let path = url.pathname;
  if (path === '/api' || path === '/api/') path = '/';
  else if (path.startsWith('/api/')) path = path.slice(4);
  path = path.replace(/\/+$/, '') || '/';

  const method = request.method;

  try {
    // /health 先于存储检查：存储不可用时也要能答话，否则探活永远是 500 说不清原因
    if (path === '/health' || path === '/') {
      let store = null;
      let why = null;
      try { store = storeOf(env); } catch (e) { store = null; why = (e && e.detail) || null; }
      const kind = store ? (store.__kind || 'kv') : null;
      const pin = String((env && env.ZJTT_STORE) || '').toLowerCase() || null;

      // ?self=1 才做：边缘函数能不能 fetch 自己的域名。
      // whoami 的回源验票就卡在这一步（拿不到身份、还白等 2 秒），
      // 但那里只能静默降级；留这个开关，下次再遇到「回源失败」能一眼看出是 DNS、
      // 是 4xx，还是响应体不对。
      let self = null;
      if (url.searchParams.get('self')) {
        const sbase = String((env && env.WALINE_URL) || 'https://morimens.qingdengbuyi.top/api/waline').replace(/\/+$/, '');
        const at = sbase + '/api/token';
        const t0 = Date.now();
        try {
          const r = await fetch(at, { headers: { Accept: 'application/json' } });
          const txt = await r.text();
          self = { url: at, status: r.status, ms: Date.now() - t0, len: txt.length, head: txt.slice(0, 80) };
        } catch (e) {
          self = { url: at, ms: Date.now() - t0, error: String((e && e.message) || e).slice(0, 160) };
        }
      }
      return reply({
        // v 是接口版本，不是代码版本：v2 只有点赞/档案/题库，
        // v3 才有 /stats /whoami /admin/*（管理页靠它判断要不要提示「重新部署」），
        // v4 修好 whoami 的验票地址（GET /api/token），管理页与云端档案才真正能用，
        // v8 多了 /board（各游戏榜单）与 /admin/grant-batch（批量发银芯 / 唤醒体）；
        // v7 多了 /save/:game（整份游戏存档上云，挂机前夜用），
        // v6 多了 /home/reviews（评分详情：分布 + 短评），
        // v5 档案里多了 gd（九个游戏的进度摘要），管理页能看全部游戏 + 挂机时长/角色数
        // v10 榜单多了唤醒王：决斗链接（段位分），见 BOARD_SPEC 的 dl；
        // v11 多了 /llsongs（lovelive 云端曲库：只收谱面，不收音频）
        // v12 榜单多了杀死守密人（已解锁结局数），见 BOARD_SPEC 的 kp
        // v13 赠礼支持 rw（免费回溯券，挂机前夜的「回溯券」），/grants/mine 会带回来
        // v18 挂机存档摘要补上「超限 od」与旧版直升券签名（directFix.hit / saveVersion），后台可扫回档名单
        // v17 评分 / BUG 反馈的游戏白名单补上 大巴扎（bazaar）、寻找伪人（fake）、蚀界方块（block）：之前这三个的评分会被 400 拒掉，BUG 会被记成「首页」
        // v16 榜单的决斗 / 轮盘段位名补齐到 13 段（原来只有 9 段，高段位显示空白）
        // v15 榜单补上 lovelive（BOARD_SPEC 的 ll，之前漏了，榜单一直是空的）
        // v14 赠礼再加 tk（召唤券）/ gold（金币）；多了 GET /admin/bugs（后台看 BUG 反馈详情）
        // v19 多了 /wboss /wboss/hit /wboss/claim（挂机前夜的世界 Boss：全服共享血池 + 周结算排名）
        // v20 世界 Boss 加了 /wboss/start（挑战票据，防伪造上报）与单次伤害上限、血池按人数伸缩
        // v21 多了 /waline/*（Waline 协议兼容层：看报站的留言板、爱的节奏榜、访问统计从 Vercel 迁进来）
        // v22 兼容层适配真实 Waline v3 客户端（双层 /api 归一、ISO 时间、time 字段），跨域放行自家域名，导入端点加 purge
        // v23 /health 多 envSet（只报环境变量有没有配上，不报值），用来判断「改了变量但没点部署」
        // v24 密码校验同时支持 bcrypt（历史 Waline 库的 $2a$）与 phpass（新注册的 $P$）
        // v25 评论区表情图不再被 HTML 转义（<img class="wl-emoji"> 原样放行）、旧域名表情地址压成站点相对路径、
        //     评论头像补兜底（Waline v3 只在 avatar 非空时画头像，迁移后全空导致一个头像都不显示）
        // v26 whoami 改成本地验票（不再回源 fetch 自己的域名 —— 那条路在 EdgeOne 上拿不到身份，
        //     管理页因此永远「需要登录」）；/health?self=1 可诊断回源到底卡在哪
        // v27 留言板的「全站最新」滤掉机器写入（云档案 ZJ1D:、/zjtt/ 下的内部记录），
        //     写入侧也不再把这些塞进 recent
        // v28 补上 Waline 客户端要的 PUT/DELETE /comment/:id（点评论的赞、删自己的留言），
        //     评论写入时记 wci_ 索引；POST /reindex-comments 给迁移导入的老评论补索引
        // v29 CORS 放行 app:// 源（桌面版 Electron 的页面在 app://local 下）
        // v30 重放评论索引改成 2 并发 + 单键重试：8 并发写 Blob 会被 COS 网关 502 打回，
        //     整批 abort 导致一条索引都补不上；现在失败只记账，重放是幂等的
        // v31 站点访问计数（看报首页 今日/总访问）改成单文档攒批写，并靠每日明细自愈：
        //     v30 之前走 /article 的「强读 → +1 → 写回」，读失败被吞成 0 就把总访问清零了
        // v32 总访问加回历史基数（2026-09-20 上线到 12-01 的每日之和 = 20416）：
        //     每日键一直是完整的，被清零的只有 total 那一个键（详见 waline.js 的 SV_BASE）
        ok: Boolean(store), service: 'zjtt', v: 32, runtime: 'edgeone',
        store: kind, pin, storeOk: Boolean(store),
        // KV 是否绑上单独报：默认不用 KV，绑了也不影响（除非 ZJTT_STORE=kv）
        kvBound: Boolean(kvBinding(env)), day: dayKey(),
        // 环境变量只报「有没有」，不报值：EdgeOne 的环境变量改完必须在
        // 「环境变量与密钥」里单独点一次部署，否则边缘函数读到的还是旧快照，
        // 症状是 /waline/import 回 import_disabled，怎么改代码都没用。
        envSet: {
          waImport: Boolean(env && env.WALINE_IMPORT_TOKEN),
          waJwt: Boolean(env && env.WALINE_JWT_SECRET),
          origins: Boolean(env && env.ALLOWED_ORIGINS),
        },
        ...(self ? { self } : {}),
        ...(store ? {} : {
          error: 'no_store',
          detail: why || 'Blob 没拿到凭据（项目设置 → 环境变量，配 ZJTT_BLOB_TOKEN 与 ZJTT_BLOB_PROJECT）',
        }),
      }, store ? 200 : 503, cors);
    }

    const kv = storeOf(env);

    // 看报站的 Waline 兼容层（/api/waline/*）：评论、赞踩、访问计数
    if (path === '/waline' || path.startsWith('/waline/')) {
      return await handleWaline(request, env, kv, url, cors, path);
    }

    if (path === '/likes' && method === 'GET') return await getLikes(request, env, kv, url, cors);
    if (path === '/like' && method === 'POST') return await postLike(request, env, kv, cors);
    if (path === '/claim' && method === 'POST') return await postClaim(request, env, kv, cors);

    if (path === '/home/ratings' && method === 'GET') return await getHomeRatings(request, env, kv, url, cors);
    if (path === '/home/rate' && method === 'POST') return await postHomeRate(request, env, kv, cors);
    if (path === '/home/reviews' && method === 'GET') return await getHomeReviews(request, env, kv, url, cors);
    if (path === '/home/bug' && method === 'POST') return await postHomeBug(request, env, kv, cors);

    // 站点统计 / 赠礼 / 管理员
    if (path === '/stats' && method === 'GET') return await getStats(request, env, kv, cors);
    if (path === '/visit' && method === 'POST') return await postVisit(request, env, kv, cors);
    if (path === '/whoami' && method === 'GET') return await getWhoami(request, env, kv, cors);
    if (path === '/grants/mine' && method === 'GET') return await getMyGrants(request, env, kv, cors);
    if (path === '/admin/overview' && method === 'GET') return await getAdminOverview(request, env, kv, cors, url);
    if (path === '/admin/bugs' && method === 'GET') return await getAdminBugs(request, env, kv, url, cors);
    if (path === '/admin/grant' && method === 'POST') return await postAdminGrant(request, env, kv, cors);
    if (path === '/admin/grant-batch' && method === 'POST') return await postAdminGrantBatch(request, env, kv, cors);
    if (path === '/board' && method === 'GET') return await getBoard(request, env, kv, cors);
    if (path === '/admin/idle-save' && method === 'GET') return await getAdminIdleSave(request, env, kv, url, cors);
    if (path === '/admin/reindex-keys' && method === 'GET') return await getReindexKeys(request, env, kv, cors);
    if (path === '/admin/reindex' && method === 'POST') return await postReindex(request, env, kv, cors);

    const sv = path.match(/^\/save\/([^/]+)$/);
    if (sv) {
      const game = saveGameOf(decodeURIComponent(sv[1]));
      if (method === 'GET') return await getSave(request, env, kv, game, url, cors);
      if (method === 'PUT') return await putSave(request, env, kv, game, cors);
    }

    if (path === '/wboss' && method === 'GET') return await getWboss(request, env, kv, cors);
    if (path === '/wboss/start' && method === 'POST') return await postWbossStart(request, env, kv, cors);
    if (path === '/wboss/hit' && method === 'POST') return await postWbossHit(request, env, kv, cors);
    if (path === '/wboss/claim' && method === 'POST') return await postWbossClaim(request, env, kv, cors);

    if (path === '/account' && method === 'GET') return await getAccount(request, env, kv, cors);
    if (path === '/account' && method === 'PUT') return await putAccount(request, env, kv, cors);

    if (path === '/puzzles' && method === 'GET') return await listPuzzles(request, env, kv, url, cors);
    if (path === '/puzzle' && method === 'POST') return await postPuzzle(request, env, kv, cors);

    const one = path.match(/^\/puzzle\/([^/]+)$/);
    if (one) {
      const id = decodeURIComponent(one[1]);
      if (method === 'GET') return await getPuzzle(env, kv, id, cors);
      if (method === 'DELETE') return await deletePuzzle(request, env, kv, id, cors);
    }

    // lovelive 云端曲库：谱面（不含音频）
    if (path === '/llsongs' && method === 'GET') return await listLlSongs(env, kv, url, cors);
    if (path === '/llsongs' && method === 'POST') return await postLlSong(request, env, kv, cors);
    const ll = path.match(/^\/llsongs\/([^/]+)$/);
    if (ll) {
      const id = decodeURIComponent(ll[1]);
      if (method === 'GET') return await getLlSong(env, kv, id, cors);
      if (method === 'DELETE') return await deleteLlSong(request, env, kv, id, cors);
    }

    throw new HttpError(404, 'not_found');
  } catch (e) {
    if (e instanceof HttpError) {
      return reply({ ok: false, error: e.code, detail: e.detail || null }, e.status, cors);
    }
    return reply({ ok: false, error: 'server', detail: String((e && e.message) || e) }, 500, cors);
  }
}

// 本地测试用：不部署也能验证 Blob 适配层的语义（get/put/delete + 一致性开关）
export { blobKV };
