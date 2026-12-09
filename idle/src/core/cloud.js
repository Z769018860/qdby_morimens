// 云端存档（挂机前夜整份进度上云，同账号换设备接着玩）。
//
// 为什么要有这个：个人中心的「云端档案」只同步积分 / 解锁 / 最高分和各游戏的进度摘要，
// 挂机前夜的真实存档一直只在本机，换设备登录也是从头开始。这里把整份存档存到后端
// （edge-functions 的 /save/idle），登录了本站账号就自动同步。
//
// 版本规则（乐观锁）：云端每次写入 ver+1；本机记下「上次同步时云端的 ver 和本机的 rev」。
//   · 云端 ver 没变、本机改过   → 推上去
//   · 云端 ver 变了、本机没改   → 直接拉下来
//   · 两边都改过 / 新设备上两边都有进度 → 冲突，让玩家选（不悄悄覆盖任何一边）
// 纯逻辑（plan / isFresh）和网络分开，plan 可以直接单测。

export const EDGE_API = 'https://morimens.qingdengbuyi.top/api';
const SYNC_KEY = 'morimens-idle-cloud';     // { acct, ver, rev, at }
const CFG_KEY = 'morimens-idle-cloud-cfg';  // { auto }
const GAME = 'idle';

const lsGet = (k) => { try { return globalThis.localStorage?.getItem(k) ?? null; } catch { return null; } };
const lsSet = (k, v) => { try { globalThis.localStorage?.setItem(k, v); } catch { /* 无痕模式 */ } };
const readJson = (k, d) => { const v = lsGet(k); if (v == null) return d; try { return JSON.parse(v); } catch { return d; } };

// ---------- 登录状态：和首页 / 个人中心同源，直接读它们存的 token ----------
/* 只认「token 在」就算登录，昵称只用来显示（拿不到就是空字符串，服务端那边有真名）。
   以前要求「token 和 authUser 都齐、还能拼出名字」才算登录，于是这几种浏览器会被判成没登录：
     · authUser 被清掉 / 只写了一半 —— localStorage 配额满时 store.set 是静默失败的，
       而本站同源下堆着十几个游戏的存档，这种情况真的会碰上；
     · 老版本 / 别的页面把 token 存成了没包引号的裸字符串，JSON.parse 失败 → authUser 也读不出来。
   世界 Boss 那一页原来就靠这个返回值决定「登录后参与」能不能点，误判就等于永远进不去。 */
export function account() {
  const raw = readJson('zjtt:authToken', '') || lsGet('zjtt:authToken') || '';
  const token = String(raw).replace(/^"+|"+$/g, '').trim();
  if (!token) return null;
  const u = readJson('zjtt:authUser', null) || {};
  const n = u.name || u.display_name || u.nick || u.username || u.email || '';
  const name = String(n).replace(/@zjtt\.local$/i, '').trim();
  return { name, token };
}

/** 拿本机这张票去问一次服务端「还认不认」，顺带刷新昵称。
    世界 Boss / 云存档偶尔会吃到 401，多数不是票坏了，而是服务端那边的会话缓存过期（7 天）
    或者换了边缘节点。这种情况让玩家重新输密码太冤：核一次票就能接着用。
    返回 { name, token }；票是真的废了（签名不对 / 账号没了）就返回 null。 */
export async function recheck(opt) {
  const acct = account();
  if (!acct) return null;
  try {
    const r = await call('GET', '/waline/token', null, { ...opt, anon: true });
    const u = (r.ok && r.json && r.json.data) || null;
    if (!u || !u.objectId) return null;
    const name = String(u.display_name || u.nick || '').replace(/@zjtt\.local$/i, '').trim() || acct.name;
    const old = readJson('zjtt:authUser', {}) || {};
    lsSet('zjtt:authUser', JSON.stringify({
      ...old, id: u.objectId, name,
      mail: u.email || old.mail || '', avatar: u.avatar || old.avatar || '',
      url: u.url || old.url || '', token: acct.token,
    }));
    return { name, token: acct.token };
  } catch {
    return null;
  }
}

// ---------- 在游戏里登录 / 注册 ----------
/* 世界 Boss 打的是全服共享的血池，必须登录；可它以前只显示一句「登录后参与」，
   玩家得自己回首页或跑去个人中心登录再进来 —— 手机上这一跳基本等于「这个功能打不开」。
   这里把首页那套「用户名 → <name>@zjtt.local 伪邮箱」搬一份就近登录，写的是完全相同的那两个
   localStorage 键（js/auth.js 的 persist()、src/pages/index.html 的内联版，改这里要三处一起改）。 */
const DOMAIN = 'zjtt.local';
const NAME_RE = /^[\p{L}\p{N}_\-·]+$/u;
export const normalizeName = (raw) => String(raw == null ? '' : raw)
  .normalize('NFKC')
  .replace(/[\u00AD\u200B-\u200F\u2028\u2029\u2060\uFEFF]/g, '')
  .replace(/[\u0000-\u001F\u007F]/g, '')
  .trim();
const mailOf = (name) => { const s = normalizeName(name); return s.includes('@') ? s : `${s.toLowerCase()}@${DOMAIN}`; };
const NAME_ERR = { tooShort: '用户名至少 2 个字', tooLong: '用户名最多 20 个字', badChar: '用户名只能用中文、字母、数字和 _ - ·' };

function checkName(name) {
  const s = normalizeName(name);
  if (s.length < 2) return NAME_ERR.tooShort;
  if (s.length > 20) return NAME_ERR.tooLong;
  if (!NAME_RE.test(s)) return NAME_ERR.badChar;
  return '';
}
const fail = (code, zh) => { const e = new Error(code); e.code = code; e.zh = zh; return e; };

function persistAccount(u) {
  const clean = {
    id: u.objectId, token: u.token, mail: u.email,
    name: u.display_name || String(u.email || '').replace(new RegExp(`@${DOMAIN}$`, 'i'), ''),
    avatar: u.avatar || '', url: u.url || '', created: u.createdAt || '',
  };
  if (!clean.token) throw fail('bad_reply', '服务端没给票据，稍后再试');
  lsSet('zjtt:authToken', JSON.stringify(clean.token));
  lsSet('zjtt:authUser', JSON.stringify(clean));
  return clean;
}

/** 登录：成功后 token 与昵称写进和首页同一对键，云存档 / 排行榜立刻跟着生效 */
export async function loginWith(name, pass) {
  const bad = checkName(name);
  if (bad) throw fail('bad_name', bad);
  if (String(pass || '').length < 6) throw fail('shortPass', '密码至少 6 位');
  const r = await call('POST', '/waline/token', { email: mailOf(name), password: pass }, { anon: true });
  const j = (r && r.json) || {};
  if (!j || j.errno) throw fail(String(j && j.errmsg) || 'bad_auth', '用户名或密码不对');
  return persistAccount(j.data || {});
}

/** 注册并登录：同名由服务端的唯一约束挡住，不会出现两个一样的名字 */
export async function registerWith(name, pass) {
  const bad = checkName(name);
  if (bad) throw fail('bad_name', bad);
  if (String(pass || '').length < 6) throw fail('shortPass', '密码至少 6 位');
  const clean = normalizeName(name);
  const r = await call('POST', '/waline/user', { email: mailOf(clean), password: pass, name: clean, url: '' }, { anon: true });
  const j = (r && r.json) || {};
  if (!j || j.errno) throw fail(String(j && j.errmsg) || 'bad_user', /USER_EXIST/i.test(String(j && j.errmsg))
    ? '这个名字已经有人用了，换个名字或直接登录'
    : '注册失败，换个名字再试');
  return loginWith(clean, pass);
}

export const config = () => ({ auto: true, ...(readJson(CFG_KEY, {}) || {}) });
export const setConfig = (c) => lsSet(CFG_KEY, JSON.stringify({ ...config(), ...c }));
export const syncRecord = () => readJson(SYNC_KEY, null);
const setSyncRecord = (r) => lsSet(SYNC_KEY, JSON.stringify(r));
export const clearSyncRecord = () => { try { globalThis.localStorage?.removeItem(SYNC_KEY); } catch { /* ignore */ } };

// ---------- 纯逻辑 ----------
/** 「新档」：刚开始玩、没什么进度，可以放心被云端覆盖 */
// 新档一开局 maxStage 就是 1（起始关已经算「打过」），开几十秒也才 2：这两档都当没进度，
// 否则新设备一进来就被当成「有进度」，弹冲突框问用哪份，甚至把刚开局的空档推上云端占位
export const isFresh = (s) => !s || ((s.maxStage || 0) <= 2 && (Number(s.play) || 0) < 180 && Object.keys(s.roster || {}).length <= 4);

// 内容哈希：只看「玩家真正的进度」，不看每次存档都会变的杂项（rev 版本号、lastSeen 最后在线、play 游玩秒数）。
// 用来判断「本机和云端其实是同一份」「自上次对齐以来本机到底有没有改过」——
// 以前只比 rev，而 rev 每 15 秒存一次档就 +1，于是一进游戏就被当成「本机改过」，弹出冲突框。
const VOLATILE = new Set(['rev', 'lastSeen', 'play']);
function stable(v) {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).sort()) o[k] = stable(v[k]); return o; }
  return v;
}
export function contentHash(s) {
  const o = {};
  for (const k of Object.keys(s || {})) if (!VOLATILE.has(k)) o[k] = s[k];
  const str = JSON.stringify(stable(o));
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + str.length.toString(36);
}

export const metaOf = (s) => ({
  hash: contentHash(s),
  maxStage: s.maxStage || 0, roster: Object.keys(s.roster || {}).length, play: Math.round(Number(s.play) || 0),
  gold: Math.round(Number(s.gold) || 0), lastSeen: s.lastSeen || 0,
  // 主线出战阵容：首页榜单展示「通关阵容」用（只带 slug / 等级 / 叠位）
  team: (Array.isArray(s.team) ? s.team : []).slice(0, 5).filter((x) => s.roster && s.roster[x])
    .map((x) => ({ s: x, lv: s.roster[x].lv || 1, st: s.roster[x].star || 0 })),
});

/**
 * 决定这一次同步该做什么。
 * cloudMeta：云端摘要 { ver, at, rev, meta } 或 null（云端还没有）；sync：本机上次同步记录或 null
 */
export function plan({ state, cloudMeta, sync, acct }) {
  const h = contentHash(state);
  // 有同步记录里的哈希就比哈希，老记录（没有哈希）才退回比 rev
  const dirty = !!sync && (sync.hash ? sync.hash !== h : (state.rev || 0) > (sync.rev || 0));
  if (!cloudMeta) return isFresh(state) ? 'none' : 'push';
  const mine = !!sync && sync.acct === acct;
  const ch = cloudMeta.meta && cloudMeta.meta.hash;
  // 本机和云端内容一模一样：不管版本号怎么对不上，都不用问、也不用传
  if (ch && ch === h) return 'same';
  if (mine && sync.ver === cloudMeta.ver) return dirty ? 'push' : 'none';
  // 云端版本比本机记的新，但云端内容还是我上次对齐时的那份（上次上传成功了、响应丢了）：当作我自己的，接着传
  if (mine && ch && sync.hash && ch === sync.hash) return dirty ? 'push' : 'same';
  if (mine && sync.ver < cloudMeta.ver) return dirty ? 'conflict' : 'pull';
  if (isFresh(state)) return 'pull';        // 新设备 / 换了账号，本机还是新档
  return 'conflict';
}

// ---------- 上传用的载荷 ----------
// 云端一条存档有大小上限（服务端 SAVE_MAX = 480KB）。以前是直接把 JSON 明文 PUT 上去，
// 装备库存堆到几千件（一次 500 连装备祈愿就几百件）就顶穿了：报 too_large、每次重试都失败，
// 云端的存档从此停在旧版本 —— 换设备拉下来的就是几个月前的进度（签到 / 编队 / 塔与禁区 /
// 联动人气 / 培养全都不见了）。现在超过阈值先「压扁」装备库存（仍是合法 JSON，老服务端也认），
// 还超就再 gzip + base64，带 "gz1:" 前缀上传；服务端只当字符串存，拉下来再还原。
export const SAVE_LIMIT = 480 * 1024;      // 服务端一条存档的上限（明文）
export const PLAIN_LIMIT = 400 * 1024;     // 明文超过这个就先压（留 80KB 余量给 meta / JSON 转义）
const GZ_TAG = 'gz1:';

const b64Of = (buf) => {
  const u = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
};
const bufOf = (b64) => { const s = atob(b64); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };

async function gzipB64(text) {
  try {
    if (typeof CompressionStream === 'undefined' || typeof Blob === 'undefined' || typeof btoa === 'undefined') return '';
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
    return b64Of(await new Response(stream).arrayBuffer());
  } catch { return ''; }
}
async function gunzipB64(b64) {
  try {
    if (typeof DecompressionStream === 'undefined' || typeof atob === 'undefined') return '';
    const stream = new Blob([bufOf(b64)]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  } catch { return ''; }
}

/** 压扁存档（只在上传时用，内存和本机存档永远是原结构）：
    gear.items 从 { g123: {uid,kind,defId,lv,rf} } 变成 [ [123, 1, "cov_201", 9, 2], … ]，
    kind 用 0/1/2 编号，uid 从键名里取 —— 九千件装备从 ~600KB 掉到 ~200KB。
    第 6 / 7 列是命轮器纹 / 造物特质（item.rune）和还没决定的候选（item.runeNew），各是 [属性, 品阶]，没有就不带。
    以前这里只认前五列，**词条在上传时被丢掉了**——换设备拉回来后装备都变成「没有词条」，再被迁移随机补一遍。 */
const PACK_KEY = '__pack';
const KIND_NO = { wheel: 0, covenant: 1, relic: 2 };
const NO_KIND = ['wheel', 'covenant', 'relic'];
export function compactSave(s) {
  const items = s && s.gear && s.gear.items;
  if (!items || typeof items !== 'object' || Array.isArray(items)) return s;
  const rows = [];
  for (const [k, it] of Object.entries(items)) {
    if (!it || typeof it !== 'object') continue;
    const n = Number(String(k).replace(/^g/, ''));
    const row = [Number.isFinite(n) ? n : String(k), KIND_NO[it.kind] ?? 9, it.defId || '', it.lv || 0, it.rf || 0];
    const rn = (x) => (x && typeof x.key === 'string' ? [x.key, x.t | 0] : 0);
    if (it.rune || it.runeNew) { row.push(rn(it.rune)); if (it.runeNew) row.push(rn(it.runeNew)); }
    rows.push(row);
  }
  return { ...s, [PACK_KEY]: 1, gear: { ...s.gear, items: rows } };
}
export function expandSave(v) {
  if (!v || v[PACK_KEY] !== 1) return v;
  const out = { ...v };
  delete out[PACK_KEY];
  const rows = Array.isArray(v.gear && v.gear.items) ? v.gear.items : [];
  const items = {};
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 3) continue;
    const key = typeof r[0] === 'number' ? 'g' + r[0] : String(r[0]);
    // lv / rf 一律补上（哪怕 0）：另一台设备拉下来展开后要和上传那台的内容哈希一致，
    // 少了 rf:0 这个键就会被判成「两份不一样」，同步一直来回推。
    items[key] = { uid: key, kind: NO_KIND[r[1]] || 'covenant', defId: r[2], lv: r[3] || 0, rf: r[4] || 0 };
    if (Array.isArray(r[5])) items[key].rune = { key: r[5][0], t: r[5][1] };
    if (Array.isArray(r[6])) items[key].runeNew = { key: r[6][0], t: r[6][1] };
  }
  out.gear = { ...v.gear, items };
  return out;
}

/** 存档 → 上传用的载荷：小存档走明文（老服务端也能认），大的先压扁、再不够就 gzip */
export async function packSave(state) {
  const plain = JSON.stringify(state);
  if (plain.length <= PLAIN_LIMIT) return { data: plain, plain, gz: false };
  // 先「压扁」：装备库存是存档里最大的一块，一件要 60~70 字节（键名 + kind + uid 重复三遍），
  // 换成数组后约 20 字节。这一步仍然是**合法 JSON**，所以就算服务端还没更新也能照常收。
  const compact = JSON.stringify(compactSave(state));
  if (compact.length <= PLAIN_LIMIT) return { data: compact, plain: compact, gz: false };
  const gz = await gzipB64(compact);
  return gz ? { data: GZ_TAG + gz, plain: compact, gz: true } : { data: compact, plain: compact, gz: false };
}

/** 云端载荷 → 存档对象：兼容老的明文和老格式，认不出就返回 null（调用方当坏档处理） */
export async function unpackSave(text) {
  if (typeof text !== 'string' || !text) return null;
  let body = text;
  if (body.startsWith(GZ_TAG)) { body = await gunzipB64(body.slice(GZ_TAG.length)); if (!body) return null; }
  try {
    const v = JSON.parse(body);
    return v && typeof v === 'object' && !Array.isArray(v) ? expandSave(v) : null;
  } catch { return null; }
}

// ---------- 网络 ----------
let liveBase = '';
function candidates() {
  const out = [];
  const custom = String(readJson('zjtt:apiBase', '') || '').trim().replace(/\/+$/, '');
  if (custom) out.push(custom);
  const loc = globalThis.location;
  if (loc && /^https?:$/.test(loc.protocol) && !/\.github\.io$/i.test(loc.hostname)) out.push(loc.origin + '/api');
  if (!out.includes(EDGE_API)) out.push(EDGE_API);
  return out;
}
async function probe(f = fetch) {
  if (liveBase) return liveBase;
  for (const base of candidates()) {
    try {
      const r = await f(base + '/health', { headers: { Accept: 'application/json' } });
      const j = await r.json().catch(() => null);
      if (j && j.service === 'zjtt') { liveBase = base; return base; }
    } catch { /* 下一个 */ }
  }
  return '';
}
async function call(method, path, body, { f = fetch, keepalive = false, anon = false } = {}) {
  const acct = account();
  if (!acct && !anon) throw new Error('not_logged_in');
  const base = await probe(f);
  if (!base) throw new Error('offline');
  const r = await f(base + path, {
    method, keepalive,
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json',
      ...(acct ? { Authorization: 'Bearer ' + acct.token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ok: r.ok && j.ok !== false, json: j };
}

/** 通用接口调用：世界 Boss 这类新接口直接复用同一套登录态与基址探测（未登录会抛 not_logged_in） */
export const api = (method, path, body, opt) => call(method, path, body, opt);

/** 管理员发给本账号的赠礼（含唤醒体）；拿不到就当没有 */
export async function fetchGrants(opt) {
  const r = await call('GET', '/grants/mine', null, opt);
  return r.ok && Array.isArray(r.json.items) ? r.json.items : [];
}
export async function fetchMeta(opt) {
  const r = await call('GET', `/save/${GAME}?meta=1`, null, opt);
  if (r.status === 401) throw new Error('need_login');
  if (!r.ok) throw new Error(r.json.error || 'HTTP ' + r.status);
  return r.json.save || null;
}
export async function fetchSave(opt) {
  const r = await call('GET', `/save/${GAME}`, null, opt);
  if (!r.ok) throw new Error(r.json.error || 'HTTP ' + r.status);
  return r.json.save || null;
}
/** 上传：ver = 本机记得的云端版本（第一次传是 0）；成功后更新本机同步记录 */
export async function pushSave(state, ver, opt = {}) {
  const acct = account();
  const pack = await packSave(state);
  const meta = metaOf(state);
  const body = (data) => ({ data, ver, rev: state.rev || 0, meta });
  let r = await call('PUT', `/save/${GAME}`, body(pack.data), opt);
  // 老服务端还不认识压缩包（400 bad_save）或者这台服务器根本装不下（413）：退回明文再传一次。
  // 明文要是也超限，照样报 too_large —— 至少不会因为「换了新格式」把同步彻底打死。
  if (!r.ok && pack.gz && (r.status === 400 || r.status === 413)) r = await call('PUT', `/save/${GAME}`, body(pack.plain), opt);
  if (r.status === 409) return { conflict: true, cloud: r.json };
  if (!r.ok) {
    const e = new Error(r.json.error || 'HTTP ' + r.status);
    e.status = r.status; e.bytes = pack.data.length; e.plainBytes = pack.plain.length;
    throw e;
  }
  setSyncRecord({ acct: acct.name, ver: r.json.ver, rev: state.rev || 0, hash: contentHash(state), at: Date.now() });
  return { ver: r.json.ver, bytes: pack.data.length };
}
/** 记下「本机已经和云端 ver 对齐」（拉取成功后调用） */
export function markSynced(state, ver) {
  const acct = account();
  setSyncRecord({ acct: acct ? acct.name : '', ver, rev: state.rev || 0, hash: contentHash(state), at: Date.now() });
}
