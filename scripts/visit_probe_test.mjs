// 校验 build.mjs 注入的「浏览打点」：从产物 html 里抠出那段内联脚本，在 vm 里跑几种场景。
// 打点脚本是字符串拼进每页的，改 build.mjs 时最容易悄悄写坏（多打/漏打/回退成死循环），
// 所以留一份可跑的断言。前置：先跑过 `node scripts/build.mjs`（要读 block.html 产物）。
//
//   node scripts/visit_probe_test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = path.join(ROOT, 'block.html');
if (!fs.existsSync(PAGE)) {
  console.error('没找到 block.html，先跑 node scripts/build.mjs');
  process.exit(2);
}

const html = fs.readFileSync(PAGE, 'utf8');
const at = html.indexOf('function fire(b,retry)');
if (at < 0) {
  console.error('block.html 里没有打点脚本：build.mjs 的注入被改坏了？');
  process.exit(1);
}
const start = html.lastIndexOf('<script>', at) + '<script>'.length;
const code = html.slice(start, html.indexOf('</script>', at));

const tick = () => new Promise((r) => setTimeout(r, 30));

function run({ protocol = 'https:', hostname = 'morimens.qingdengbuyi.top', p = '/block.html', okPath = null, store = {} }) {
  const calls = [];
  const ctx = {
    location: { protocol, hostname, pathname: p, origin: protocol + '//' + hostname },
    sessionStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    fetch(url, opts) {
      calls.push({ url, method: opts && opts.method, keepalive: !!(opts && opts.keepalive), body: opts && opts.body });
      const good = okPath ? url.startsWith(okPath) : url.startsWith(protocol + '//' + hostname + '/api');
      return Promise.resolve({ ok: good, status: good ? 200 : 404 });
    },
    JSON, Promise, console,
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { calls, store };
}

let pass = 0;
let fail = 0;
function eq(name, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log('  ok   ' + name); return; }
  fail++;
  console.log(`  FAIL ${name}\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`);
}

// 1. 自建域（同源有后端）
let r = run({});
await tick();
eq('自建域只发一次', r.calls.length, 1);
eq('打到同源 /api/visit', r.calls[0].url, 'https://morimens.qingdengbuyi.top/api/visit');
eq('method 是 POST', r.calls[0].method, 'POST');
eq('keepalive（页面跳走也发得出去）', r.calls[0].keepalive, true);
eq('body 带 path', r.calls[0].body, JSON.stringify({ p: '/block.html' }));
eq('会话里留了标记', r.store['pv:/block.html'], '1');

// 2. 同一会话再来一次
r = run({ store: { 'pv:/block.html': '1' } });
await tick();
eq('同会话不重复计数', r.calls.length, 0);

// 3. GitHub Pages 镜像：同源没有 /api，直接打 EdgeOne（不白试一次）
r = run({ hostname: 'z769018860.github.io', p: '/qdby_morimens/block.html', okPath: 'https://morimens.qingdengbuyi.top/api' });
await tick();
eq('镜像只发一次', r.calls.length, 1);
eq('镜像直接打 EdgeOne', r.calls[0].url, 'https://morimens.qingdengbuyi.top/api/visit');

// 4. 本地调试：同源 404 → 回退 EdgeOne，只回退一次
r = run({ hostname: '127.0.0.1', p: '/block.html', okPath: 'https://morimens.qingdengbuyi.top/api' });
await tick();
eq('本地先打同源', r.calls[0].url, 'https://127.0.0.1/api/visit');
eq('本地回退 EdgeOne', r.calls[1].url, 'https://morimens.qingdengbuyi.top/api/visit');
eq('回退只一次', r.calls.length, 2);

// 5. 全打不通：不无限重试
r = run({ hostname: '127.0.0.1', p: '/block.html', okPath: 'https://none.invalid/' });
await tick();
eq('失败也只发两枪', r.calls.length, 2);

// 6. 无痕模式（sessionStorage 抛错）照发
{
  const calls = [];
  const ctx = {
    location: { protocol: 'https:', hostname: 'morimens.qingdengbuyi.top', pathname: '/duel.html', origin: 'https://morimens.qingdengbuyi.top' },
    sessionStorage: { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } },
    fetch(url) { calls.push(url); return Promise.resolve({ ok: true }); },
    JSON, Promise, console,
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  await tick();
  eq('无痕模式照发', calls.length, 1);
}

// 7. 哪些页该有、哪些页不该有（首页自己有、个人中心走 sitestats、后台与离线页不算访问）
const SKIP = ['index', 'profile', 'admin', 'offline'];
const missing = [];
const leaked = [];
for (const f of fs.readdirSync(ROOT).filter((n) => /\.html$/.test(n))) {
  const name = f.replace(/\.html$/, '');
  const has = fs.readFileSync(path.join(ROOT, f), 'utf8').includes('function fire(b,retry)');
  if (!SKIP.includes(name) && !has) missing.push(f);
  if (SKIP.includes(name) && has) leaked.push(f);
}
eq('内容页没漏打点', missing, []);
eq('该跳过的页没被注入', leaked, []);

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
