// 登录 / 注册窗：世界 Boss（全服共享血池）必须登录才能打，而那一页原来只有一句
// 「登录后参与」——玩家得自己回首页或跑到个人中心登录再回来，手机上这一跳基本等于进不去。
// 这里就地登录：写的是和首页完全相同的那两个 localStorage 键（core/cloud.js 的 loginWith /
// registerWith），所以登录完不只是世界 Boss，云存档、排行榜、评论也都跟着通了。
import * as Cloud from '../core/cloud.js';
import { openModal, closeModal, toast } from './util.js';

let pending = null;   // 这次登录成功后要做的事（重画页面 / 重拉血池），由 openLogin 的调用方给

/** 开窗。**不检查本机有没有票**——页面只会在「本机没有票」时才给那颗按钮；
 *  有票但服务端会话过期的情况不在这里处理：世界 Boss 点挑战时会先拿本机票核一次
 *  （Cloud.recheck），核得过就直接接着打，不让玩家重新输密码。 */
export function openLogin(onDone) {
  pending = onDone || null;
  openModal(`<h3>登录本站账号</h3>
    <p class="hint">世界 Boss 打的是全服共享的一条血池，得有个账号才能记次数、名次和奖励。登录后云存档与排行榜也会一起用上。</p>
    <label class="lgfld"><span>用户名</span><input id="lgName" type="text" maxlength="20" autocomplete="username" placeholder="2–20 个字"></label>
    <label class="lgfld"><span>密码</span><input id="lgPass" type="password" autocomplete="current-password" placeholder="至少 6 位"></label>
    <p class="lgTip" id="lgTip"></p>
    <div class="row"><button class="btn gold" data-act="login-go" data-mode="login">登录</button><button class="btn" data-act="login-go" data-mode="register">注册并登录</button></div>
    <p class="hint">用户名就是本站昵称（不区分大小写，全角会自动转半角）。已经有账号的直接登录；也可以去 <a href="../profile.html" target="_blank" rel="noopener">个人中心</a> 登录。</p>`, 'wide lgdlg');
  // 回车即登录：手机上少点一次
  setTimeout(() => {
    document.getElementById('lgPass')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      document.querySelector('[data-act="login-go"][data-mode="login"]')?.click();
    });
  }, 0);
}

/** 点「登录」/「注册并登录」：读窗里的输入 → 换票 → 写 localStorage → 关窗 → 跑回调 */
export async function submitLogin(mode = 'login') {
  const nameEl = document.getElementById('lgName');
  const passEl = document.getElementById('lgPass');
  const tip = document.getElementById('lgTip');
  const btns = [...document.querySelectorAll('[data-act="login-go"]')];
  const setTip = (text, bad) => { if (tip) { tip.textContent = text; tip.classList.toggle('bad', !!bad); } };
  setTip('处理中…');
  btns.forEach((b) => { b.disabled = true; });
  try {
    const fn = mode === 'register' ? Cloud.registerWith : Cloud.loginWith;
    const acct = await fn(nameEl ? nameEl.value : '', passEl ? passEl.value : '');
    const cb = pending; pending = null;
    closeModal();
    toast(`欢迎，${acct.name || '旅人'}`, 3200);
    if (cb) cb(acct); else location.reload();
  } catch (e) {
    btns.forEach((b) => { b.disabled = false; });
    const zh = (e && e.zh) || (e && e.message === 'offline' ? '连不上后端，检查一下网络再试' : (e && e.message)) || '登录失败';
    setTip(zh, true);
  }
}
