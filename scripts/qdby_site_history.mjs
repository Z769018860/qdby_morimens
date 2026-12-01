// 复算看报的「历史访问总量」——它散在每天一个 wa_ 键里，边缘函数里读不完，
// 所以 waline.js 里写成了常量 SV_BASE。这个脚本负责把那个数重新算出来。
//
//   node scripts/qdby_site_history.mjs                       # 上线日 → 今天
//   node scripts/qdby_site_history.mjs 2026-09-20 2026-12-01 # 指定区间
//
// 只读：走线上 /api/waline/api/article（一次最多 50 个 path，这里 25 一批串行）。
// 换 SV_BASE 的步骤：跑这个脚本 → 把「合计」填进 waline.js 的 SV_BASE →
// 把 SV_BASE_UNTIL 改成区间的截止日（含）→ 跑 node scripts/test_edge_api.mjs。
const API = 'https://morimens.qingdengbuyi.top/api/waline/api/article';
const PREFIX = '/__qdby_site_views__/day/';
const ONLINE = '2026-09-20';   // 看报开始有站访问计数的那天（更早的键全是 0）

const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

function days(from, to) {
  const out = [];
  const d = new Date(from + 'T00:00:00Z');
  const end = new Date(to + 'T00:00:00Z');
  while (d <= end) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

async function batch(list) {
  const qs = new URLSearchParams();
  qs.set('path', list.map((d) => PREFIX + d).join(','));
  qs.set('type', 'time');
  const r = await fetch(API + '?' + qs.toString(), { headers: { Accept: 'application/json' } });
  const j = await r.json();
  if (!j || j.errno !== 0) throw new Error('接口报错 ' + JSON.stringify(j).slice(0, 200));
  const map = {};
  for (const row of j.data || []) {
    const m = /\/__qdby_site_views__\/day\/(\d{4}-\d{2}-\d{2})$/.exec(row.url || row.objectId || '');
    if (m) map[m[1]] = Number(row.time) || 0;
  }
  return map;
}

const from = process.argv[2] || ONLINE;
const to = process.argv[3] || today;
const all = days(from, to);
const got = {};

for (let i = 0; i < all.length; i += 25) {
  const chunk = all.slice(i, i + 25);
  let map = null;
  for (let tryN = 0; tryN < 3 && !map; tryN++) {
    try {
      map = await batch(chunk);
    } catch (e) {
      console.log('  批失败，重试：' + e.message);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  Object.assign(got, map || {});
  console.log(`  ${chunk[0]} … ${chunk[chunk.length - 1]}  完成`);
}

const byMonth = {};
const nonZero = [];
let sum = 0;
for (const d of all) {
  const v = got[d] || 0;
  sum += v;
  if (v) {
    nonZero.push([d, v]);
    byMonth[d.slice(0, 7)] = (byMonth[d.slice(0, 7)] || 0) + v;
  }
}

console.log(`\n区间 ${from} … ${to}`);
console.log(`有数据 ${nonZero.length} 天` + (nonZero.length
  ? `，最早 ${nonZero[0][0]}，最晚 ${nonZero[nonZero.length - 1][0]}` : ''));
console.log('按月：');
for (const k of Object.keys(byMonth).sort()) console.log('  ' + k + '  ' + byMonth[k]);
console.log(`\n合计 = ${sum}   ← 这个数填进 waline.js 的 SV_BASE，SV_BASE_UNTIL 改成 ${to}`);
