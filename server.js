'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const QRCode = require('qrcode');

const config = require('./config');
const { db, ready, nowIso, cleanupExpiredSessions } = require('./lib/db');
const {
  createSession, getSession, rotateSession, destroySession,
  setSessionCookie, clearSessionCookie,
} = require('./lib/session');
const { generateSecret, verifyTotp, otpauthUri } = require('./lib/totp');
const mfa = require('./lib/mfa');
const {
  loginLocked, recordLoginFail, clearLoginFails, registerAllowed, recordRegister,
} = require('./lib/ratelimit');
const { verifyTurnstile } = require('./lib/turnstile');
const { verifyRecaptcha } = require('./lib/recaptcha');

// 人机验证失败的文案要分两种情况：
//   missing-token —— 压根没收到令牌，几乎都是挂件（Turnstile / reCAPTCHA）没渲染出来，
//     用户面前没有框可勾，此时说「未通过」是误导，应提示刷新重试；
//   其他 —— 挂件在、但用户没通过或被判失败，才是真正意义上的人机验证未通过。
// 前端已有加载守卫拦住未渲染就提交的情况，这里是兜底（脚本被拦 / JS 出错时仍可能命中）。
function captchaError(res) {
  const codes = (res && res.codes) || [];
  const reason = (res && res.reason) || '';
  let base;
  if (reason === 'missing-token') {
    base = '人机验证组件未加载完成，请刷新页面后重试。';
  } else if (codes.indexOf('timeout-or-duplicate') >= 0) {
    // token 是一次性的、5 分钟过期：页面停留过久 / 后退复用旧 token / 重复提交都会命中这里。
    base = '人机验证已失效（页面停留过久或重复提交），请刷新页面后重试。';
  } else if (reason.indexOf('network') >= 0 || reason.indexOf('http-') >= 0) {
    // 校验接口本身不可达，不是用户的问题——文案别误导成「你没通过」。
    base = '人机验证服务暂时不可用，请稍后重试。';
  } else {
    base = '人机验证未通过，请重试。';
  }
  return base + (config.env === 'development' && res ? ` (${res.reason})` : '');
}
// 重定向回页面时携带的错误码：nocap = 挂件未加载，expired = token 失效，down = 校验接口不可达，
// robot = 验证未通过。
function captchaErrCode(res) {
  const codes = (res && res.codes) || [];
  const reason = (res && res.reason) || '';
  if (reason === 'missing-token') return 'nocap';
  if (codes.indexOf('timeout-or-duplicate') >= 0) return 'expired';
  if (reason.indexOf('network') >= 0 || reason.indexOf('http-') >= 0) return 'down';
  return 'robot';
}
function captchaQueryError(qErr) {
  if (qErr === 'nocap') return '人机验证组件未加载完成，请刷新页面后重试。';
  if (qErr === 'expired') return '人机验证已失效（页面停留过久或重复提交），请刷新页面后重试。';
  if (qErr === 'down') return '人机验证服务暂时不可用，请稍后重试。';
  if (qErr === 'robot') return '人机验证未通过，请重试。';
  return '';
}
// 人机验证失败一律留痕：此前 Turnstile 失败没有任何日志，
// 「挂件明明通过却被判未通过」只能靠猜（2026-10-18 事故排查教训）。绝不打印 token / secret。
function logCaptchaFail(where, res) {
  if (!res || res.ok) return;
  const codes = res.codes ? ` codes=${JSON.stringify(res.codes)}` : '';
  console.warn(`[loginapp] ${where} 人机验证失败: ${res.reason}${codes}`);
}

const pages = require('./lib/pages');
const multer = require('multer');
const avatar = require('./lib/avatar');

const app = express();

// Express 4 不会捕获 async 处理器的 reject —— 未捕获的 Promise 拒绝会让请求一直悬挂
// （数据库抖动时会表现为「点了没反应」）。这里只给路由方法套一层：同步抛错行为不变，
// 异步 reject 统一交给末尾的错误处理中间件。错误中间件（4 个参数）不套。
const wrapAsync = (fn) =>
  typeof fn === 'function' && fn.length < 4
    ? (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)
    : fn;
for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
  const orig = app[m].bind(app);
  app[m] = (...args) => orig(...args.map(wrapAsync));
}

// 头像图片的来源域名（COS 默认域名或自定义 CDN 域名），用于放宽 CSP 的 img-src。
// 只在真正使用 COS 存储时才放开；本地回退模式图片由本站 /avatar/… 提供，无需额外放行。
const AVATAR_IMG_ORIGIN = (() => {
  if (config.avatar.backend !== 'cos') return '';
  try {
    return new URL(config.avatar.publicBase).origin;
  } catch {
    return '';
  }
})();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// ---------- 安全响应头 ----------
app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      `img-src 'self' data: https://www.gstatic.cn https://www.gstatic.com https://hcaptcha.com https://*.hcaptcha.com${AVATAR_IMG_ORIGIN ? ' ' + AVATAR_IMG_ORIGIN : ''}`,
      "style-src 'self' 'unsafe-inline' https://hcaptcha.com https://*.hcaptcha.com",
      // 注意：reCAPTCHA 的 api.js 只是一个加载器，真正的渲染引擎 recaptcha__*.js
      // 由它动态注入。走 www.recaptcha.net 时该脚本来自 www.gstatic.cn（国内镜像），
      // 走 www.google.com 时来自 www.gstatic.com —— 两个域名必须同时放行，
      // 否则引擎被 CSP 拦截，grecaptcha.render 不存在，.g-recaptcha 挂件永远空白。
      // hCaptcha 作为 Turnstile 失败时的回退，脚本/iframe/连接来源一并放行。
      "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com https://www.recaptcha.net https://www.google.com https://www.gstatic.com https://www.gstatic.cn https://js.hcaptcha.com https://hcaptcha.com",
      "frame-src https://challenges.cloudflare.com https://www.recaptcha.net https://www.google.com https://www.gstatic.com https://www.gstatic.cn https://hcaptcha.com https://*.hcaptcha.com",
      "connect-src 'self' https://challenges.cloudflare.com https://www.recaptcha.net https://www.google.com https://www.gstatic.com https://www.gstatic.cn https://hcaptcha.com",
      "object-src 'none'",
    ].join('; ')
  );
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// ---------- 认证跳转不落缓存 ----------
// SSO 续接/登录跳转的 Location 含一次性票据与 state，被浏览器或中间层缓存会
// 导致重放或「停在旧页面」。对所有 res.redirect 统一追加 no-store。
app.use((req, res, next) => {
  const redirect = res.redirect.bind(res);
  res.redirect = (...args) => {
    if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-store');
    return redirect(...args);
  };
  next();
});

// ---------- 静态资源 ----------
app.use(
  express.static(require('path').join(__dirname, 'public'), {
    maxAge: '1d',
    setHeaders(res, filePath) {
      if (filePath.endsWith('.woff2')) {
        res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
      }
    },
  })
);

// ---------- 动态响应禁缓存 ----------
// 位于 express.static 之后：静态文件由上面按 maxAge 自带缓存策略（命中即返回、不会走到这里），
// 此中间件只对动态路由（HTML 页面、接口）生效。页面引用的第三方脚本地址/CSP/守卫逻辑
// 随部署演进，HTML 被浏览器缓存会让用户停留在旧版页面（如仍引用被墙的 google.com 版
// api.js、无挂件加载守卫），表现为「复选框不出现、发送必失败」。
app.use((req, res, next) => {
  if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-store');
  next();
});

// ---------- SSO 辅助（本服务作为 IdP） ----------
const SSO_PENDING_COOKIE = 'sso_pending';

function parseCookies(req) {
  try {
    return Object.fromEntries(
      (req.headers.cookie || '')
        .split(';')
        .map((p) => p.trim().split('=').map(decodeURIComponent))
        .filter((p) => p.length === 2)
    );
  } catch {
    return {};
  }
}

function ssoPendingFrom(req) {
  const raw = parseCookies(req)[SSO_PENDING_COOKIE];
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p.client_id !== 'string' || typeof p.redirect_uri !== 'string') return null;
    return p;
  } catch {
    return null;
  }
}

function clearSsoPending(res) {
  res.append(
    'Set-Cookie',
    `${SSO_PENDING_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${config.session.secure ? '; Secure' : ''}`
  );
}

// 登录成功后若存在待续 SSO 请求，回到 /sso/authorize（参数会重新校验）；否则回 fallback
function ssoResumeOr(res, req, fallback) {
  const p = ssoPendingFrom(req);
  if (!p) return fallback;
  clearSsoPending(res);
  const q = new URLSearchParams({ client_id: p.client_id, redirect_uri: p.redirect_uri });
  if (p.state) q.set('state', p.state);
  return `/sso/authorize?${q.toString()}`;
}

// 登录来源区分：明旸岛（mingyang-island）与学桥（studybridge）各自走
// /sso/authorize 带 client_id 进来，待续请求存在 sso_pending cookie 里。
// 顶部不做可见标识，登录成功后 ssoResumeOr 自动跳回对应应用；
// 无来源（直接访问登录站）默认来源按学桥处理，登录后自动进学桥。
const SSO_SOURCES = {
  island: { client_id: 'mingyang-island', redirect_uri: 'https://my.mingyanginfo.com/auth/callback' },
  xueqiao: { client_id: 'studybridge', redirect_uri: 'https://x.mingyanginfo.com/api/auth/sso/callback' },
};

// 直接链接进来时也能认来源：?from=island|xueqiao，或 Referer 是两个应用的域名。
// 只认白名单内的来源，写入与 /sso/authorize 相同的待续 cookie，登录后照常续接。
function captureSource(req, res) {
  if (ssoPendingFrom(req)) return;
  let key = { island: 'island', xueqiao: 'xueqiao', studybridge: 'xueqiao' }[String(req.query.from || '')];
  if (!key) {
    try {
      const host = new URL(req.headers.referer || '').hostname;
      if (host === 'my.mingyanginfo.com') key = 'island';
      if (host === 'x.mingyanginfo.com') key = 'xueqiao';
    } catch {}
  }
  if (!key) return;
  const pending = JSON.stringify({ ...SSO_SOURCES[key], state: '' });
  res.append(
    'Set-Cookie',
    `${SSO_PENDING_COOKIE}=${encodeURIComponent(pending)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600${config.session.secure ? '; Secure' : ''}`
  );
  // 让本次请求后续读 sso_pending 时立刻能读到
  req.headers.cookie = `${req.headers.cookie ? req.headers.cookie + '; ' : ''}${SSO_PENDING_COOKIE}=${encodeURIComponent(pending)}`;
}

// ---------- 会话装载 ----------
// 数据库为 MySQL（异步），中间件需 await；异常交给统一错误处理，避免请求悬挂。
app.use(async (req, res, next) => {
  try {
    const cookies = parseCookies(req);
    let session = await getSession(cookies[config.session.cookieName]);
    if (!session) {
      session = await createSession(req);
      setSessionCookie(res, session.id);
    }
    req.session = session;
    next();
  } catch (err) {
    next(err);
  }
});

// CSRF 校验（所有 POST）
function csrfGuard(req, res, next) {
  const given = String(req.body._csrf || '');
  const expect = req.session.csrf_token || '';
  const ok =
    given.length === expect.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expect));
  if (!ok) {
    // 会话已被轮换/重建时旧表单的 token 必然对不上（例如登录 POST 在途时
    // 用户刷新、或旧标签页提交）。不给 403 死页：跳回 / 由会话状态机送到
    // 当前该去的界面（已认证→应用、待 2FA→/2fa、匿名→登录页带新 token）。
    console.warn(`[loginapp] CSRF 校验失败，已跳回状态机: ${req.method} ${req.path}`);
    return res.redirect('/?e=csrf');
  }
  next();
}

const USERNAME_RE = /^[a-zA-Z0-9_]{3,24}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/; // 基础邮箱格式校验
const PHONE_RE = /^1[3-9]\d{9}$/; // 11 位中国大陆手机号

// 生成 10 个恢复码（明文显示一次；启用后数据库只存哈希）
function generateRecoveryCodes() {
  const codes = [];
  for (let i = 0; i < 10; i++) {
    codes.push(crypto.randomBytes(4).toString('hex') + '-' + crypto.randomBytes(4).toString('hex'));
  }
  return codes;
}

const hashRecovery = (code) => crypto.createHash('sha256').update(code.trim().toLowerCase()).digest('hex');

// 占位哈希：用户不存在时也执行一次 bcrypt 比较，抹平时间差
const DUMMY_HASH = bcrypt.hashSync('timing-equalizer-placeholder', config.bcryptRounds);

// ---------- 多因素认证（MFA）：TOTP / 邮箱 / 手机 ----------

// 用户当前启用的二次验证方式。优先取显式 mfa_method；
// 旧库（上线时强制 TOTP）mfa_method 为空，按已验证标志回退推断。
function userMfaMethod(user) {
  if (!user) return null;
  if (user.mfa_method) return user.mfa_method;
  if (user.totp_enabled) return 'totp';
  if (user.email_verified) return 'email';
  if (user.phone_verified) return 'phone';
  return null;
}

// 该方式当前是否可用（邮箱/手机依赖服务商；未配置时生产环境关闭，避免用户被锁死）。
function methodEnabled(method) {
  if (method === 'totp') return true;
  if (method === 'email') return config.mfa.emailEnabled;
  if (method === 'phone') return config.mfa.phoneEnabled;
  return false;
}

// 展示用的脱敏目标（邮箱只留首字符，手机只留前 3 后 4）。
function mfaTarget(user, method) {
  if (method === 'email') {
    const s = String(user.email || '');
    const at = s.indexOf('@');
    if (at <= 0) return s || '你的邮箱';
    return `${s.slice(0, 1)}${'*'.repeat(Math.max(1, Math.min(3, at - 1)))}${s.slice(at)}`;
  }
  if (method === 'phone') {
    const s = String(user.phone || '');
    return s.length >= 7 ? `${s.slice(0, 3)}****${s.slice(-4)}` : s || '你的手机';
  }
  return '';
}

// （原 ensureCode「进页面自动发码」已移除：发码必须先过 reCAPTCHA，见 POST /2fa/send。）

// 绑定成功：写入启用的方式 → 置为已认证 → 续接 SSO 或回默认落地页。
async function completeMfaSetup(req, res, user, method) {
  await db.prepare('UPDATE users SET mfa_method = ? WHERE id = ?').run(method, user.id);
  await db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), user.id);
  // 管理员刚重置过密码 → 强制先改密再放行（force_password_change 由重置端点置位）。
  if (user.force_password_change) {
    req.session = await rotateSession(req.session.id, {
      userId: user.id,
      state: 'change_password',
      mfaMethod: method,
    });
    setSessionCookie(res, req.session.id);
    return res.redirect('/change-password');
  }
  req.session = await rotateSession(req.session.id, {
    userId: user.id,
    state: 'authed',
    mfaMethod: method,
  });
  setSessionCookie(res, req.session.id);
  const resume = ssoResumeOr(res, req, null);
  res.redirect(resume || '/dashboard');
}

// 发码接口：前端 fetch 时回 JSON（不刷新页面），普通表单提交仍走重定向兜底。
function sendCodeResult(req, res, ok, redirect, error) {
  if ((req.headers.accept || '').includes('application/json')) {
    return res.status(ok ? 200 : 400).json({ ok, error: error || '' });
  }
  return res.redirect(redirect);
}

// ---------- 路由 ----------

app.get('/healthz', (req, res) => res.type('text').send('ok'));

// 管理员重置密码（仅本地 + Bearer 令牌，不经 nginx 对外暴露）。
// 由学桥运营后台经 127.0.0.1 直连调用：重置密码 + 清掉 2FA + 强制改密 + 踢掉在线会话。
app.post('/admin/api/reset-password', express.json(), async (req, res) => {
  const token = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
  if (!config.adminApiToken || token !== config.adminApiToken) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  const remote = req.socket.remoteAddress || '';
  const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLocal) return res.status(403).json({ ok: false, error: 'forbidden' });

  const body = req.body || {};
  const uid = parseInt(String(body.ssoSub), 10);
  const newPassword = String(body.newPassword || '');
  if (!Number.isInteger(uid) || newPassword.length < 10) {
    return res.status(400).json({ ok: false, error: 'bad request' });
  }
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  if (!user) return res.status(404).json({ ok: false, error: 'user not found' });

  const hash = await bcrypt.hash(newPassword, config.bcryptRounds);
  await db
    .prepare(
      `UPDATE users SET password_hash = ?, totp_enabled = 0, mfa_method = NULL,
       totp_secret = NULL, recovery_codes = NULL, force_password_change = 1 WHERE id = ?`
    )
    .run(hash, uid);
  // 踢掉该用户所有在线会话，强制用新密码重新登录并完成 2FA 重设。
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uid);
  console.log(`[loginapp] admin reset password for user ${uid} (forced 2FA re-setup + password change)`);
  return res.json({ ok: true });
});

// 会话状态机：中间状态一律送回当前步骤，避免各界面链接互相打转
// （例如重置流程中点「换个账号」跳 /forgot-password 又被弹回验证码页）。
function stateRedirect(s) {
  switch (s.state) {
    case 'authed': return '/dashboard';
    case 'pending_2fa': return '/2fa';
    case 'setup_2fa': return '/setup-2fa';
    case 'reset_code': return '/forgot-password/code';
    case 'reset_set': return '/forgot-password/reset';
    case 'change_password': return '/change-password';
    default: return null;
  }
}

// 登录页
app.get('/', (req, res) => {
  captureSource(req, res);
  const s = req.session;
  const dest = stateRedirect(s);
  if (dest) return res.redirect(dest);
  const notice =
    req.query.reset === '1' ? '密码已重置成功，请使用新密码登录。'
    : req.query.bye === '1' ? '已安全退出。'
    : req.query.e === 'csrf' ? '页面已过期，请重新提交。'
    : '';
  res.send(
    pages.loginPage({
      csrf: s.csrf_token,
      notice,
      error: req.query.locked === '1' ? '尝试过于频繁，账号已临时锁定，请稍后再试。' : '',
    })
  );
});

// 第一步：用户名 + 密码 + Turnstile
app.post('/login', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const { username = '', password = '' } = req.body;
  const ip = req.ip || '';
  const ipUsername = String(username || '').trim().toLowerCase();

  const lock = await loginLocked(ip, ipUsername);
  if (lock.locked) {
    return res.redirect('/?locked=1');
  }

  const ts = await verifyTurnstile(req.body, ip, 'login');
  if (!ts.ok) {
    logCaptchaFail('/login', ts);
    return res.status(400).send(
      pages.loginPage({
        csrf: req.session.csrf_token,
        username,
        error: captchaError(ts),
      })
    );
  }

  const user = await db.prepare('SELECT * FROM users WHERE username = ?').get(ipUsername);
  const hash = user ? user.password_hash : DUMMY_HASH;
  const match = await bcrypt.compare(String(password), hash);

  if (!user || !match) {
    await recordLoginFail(ip, ipUsername);
    const after = await loginLocked(ip, ipUsername);
    return res.status(401).send(
      pages.loginPage({
        csrf: req.session.csrf_token,
        username,
        error: after.locked
          ? '尝试过于频繁，账号已临时锁定，请 10 分钟后再试。'
          : `账号或者密码有误（剩余 ${after.remaining} 次尝试）。`,
        toast: after.locked ? '' : '账号或者密码有误',
      })
    );
  }

  await clearLoginFails(ip, ipUsername);
  const method = userMfaMethod(user);
  const state = method ? 'pending_2fa' : 'setup_2fa';
  req.session = await rotateSession(req.session.id, { userId: user.id, state, mfaMethod: method });
  setSessionCookie(res, req.session.id);
  res.redirect(state === 'pending_2fa' ? '/2fa' : '/setup-2fa');
});

// 强制改密页（仅 change_password 状态可访问；完成后才真正认证放行）。
app.get('/change-password', (req, res) => {
  const s = req.session;
  if (s.state !== 'change_password' || !s.user) return res.redirect('/');
  res.send(pages.changePasswordPage({ csrf: s.csrf_token }));
});

app.post('/change-password', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const s = req.session;
  if (s.state !== 'change_password' || !s.user) return res.redirect('/');
  const newPw = String(req.body.password || '');
  const newPw2 = String(req.body.password2 || '');
  if (newPw.length < 8 || newPw !== newPw2) {
    return res.status(400).send(
      pages.changePasswordPage({ csrf: s.csrf_token, error: '密码至少 8 位，且两次输入需一致。' })
    );
  }
  const hash = await bcrypt.hash(newPw, config.bcryptRounds);
  await db
    .prepare('UPDATE users SET password_hash = ?, force_password_change = 0 WHERE id = ?')
    .run(hash, s.user.id);
  req.session = await rotateSession(s.id, { userId: s.user.id, state: 'authed', mfaMethod: s.mfaMethod });
  setSessionCookie(res, req.session.id);
  res.redirect(ssoResumeOr(res, req, '/dashboard'));
});

// 第二步：二次验证（按会话记录的 mfa_method 渲染对应页面）
app.get('/2fa', async (req, res) => {
  const s = req.session;
  if (s.state !== 'pending_2fa' || !s.user) return res.redirect('/');
  const method = s.mfa_method || userMfaMethod(s.user) || 'totp';
  const qErr = req.query.e;
  const pageError = captchaQueryError(qErr);

  if (method === 'totp') {
    return res.send(
      pages.twofaPage({ csrf: s.csrf_token, username: s.user.username, method: 'totp', error: pageError })
    );
  }

  // 邮箱/手机：发码与填码同一页。发码必须先通过 Google reCAPTCHA
  // （POST /2fa/send），填码直接在同页下方提交，重发再点一次发送即可。
  const hasCode = await mfa.hasValidCode(method, s.user.id);
  res.send(
    pages.twofaPage({
      csrf: s.csrf_token,
      username: s.user.username,
      method,
      target: mfaTarget(s.user, method),
      notice: hasCode ? `验证码已发送至 ${mfaTarget(s.user, method)}，10 分钟内有效。` : '',
      codeSent: hasCode,
      error: req.query.e === 'sendfail' ? '验证码发送失败，请稍后重试。' : pageError,
    })
  );
});

// 重发登录验证码（仅邮箱/手机方式）
app.post('/2fa/send', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const s = req.session;
  if (s.state !== 'pending_2fa' || !s.user) return res.redirect('/');
  const method = s.mfa_method || userMfaMethod(s.user);
  if (method !== 'email' && method !== 'phone') return res.redirect('/2fa');

  // 发码会真实消耗邮件 / 短信资源，必须先过 Google reCAPTCHA v2（recaptcha.net），
  // 验证通过之后才真正发送——绝不在验证前发码。
  const ip = req.ip || '';
  const cap = await verifyRecaptcha(req.body['g-recaptcha-response'], ip);
  if (!cap.ok) {
    console.warn('[loginapp] /2fa/send reCAPTCHA 校验失败:', cap.reason, cap.codes || '');
    return sendCodeResult(req, res, false, `/2fa?e=${captchaErrCode(cap)}`, 'captcha');
  }

  try {
    await mfa.issueCode(method, s.user);
  } catch (e) {
    console.error('[loginapp] 发送验证码失败:', e);
    return sendCodeResult(req, res, false, '/2fa?e=sendfail', 'sendfail');
  }
  sendCodeResult(req, res, true, '/2fa?sent=1');
});

app.post('/2fa', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const s = req.session;
  // 重复提交（网络抖动引发浏览器重试）：已认证则直接续接去应用，不在站内打转
  if (s.state === 'authed' && s.user_id) {
    return res.redirect(ssoResumeOr(res, req, '/dashboard'));
  }
  if (s.state !== 'pending_2fa' || !s.user) return res.redirect('/');
  const ip = req.ip || '';
  const uname = s.user.username;
  const method = s.mfa_method || userMfaMethod(s.user) || 'totp';

  const lock = await loginLocked(ip, uname);
  if (lock.locked) return res.redirect('/?locked=1');

  const succeed = async () => {
    await clearLoginFails(ip, uname);
    await db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), s.user.id);
    // 管理员刚重置过密码 → 强制先改密再放行。
    if (s.user.force_password_change) {
      req.session = await rotateSession(s.id, { userId: s.user.id, state: 'change_password', mfaMethod: method });
      setSessionCookie(res, req.session.id);
      return res.redirect('/change-password');
    }
    req.session = await rotateSession(s.id, { userId: s.user.id, state: 'authed', mfaMethod: method });
    setSessionCookie(res, req.session.id);
    res.redirect(ssoResumeOr(res, req, '/dashboard'));
  };

  let ok = false;

  if (method === 'totp') {
    const input = String(req.body.totp || '').trim().toLowerCase();
    if (verifyTotp(s.user.totp_secret, input)) {
      ok = true;
    } else {
      // TOTP 未通过 → 尝试一次性恢复码（存的是 SHA-256 哈希）
      const fresh = await db.prepare('SELECT * FROM users WHERE id = ?').get(s.user.id);
      let codes = [];
      try {
        codes = JSON.parse(fresh.recovery_codes || '[]');
      } catch {}
      const idx = Array.isArray(codes) ? codes.indexOf(hashRecovery(input)) : -1;
      if (idx !== -1) {
        codes.splice(idx, 1); // 用掉即作废
        await db
          .prepare('UPDATE users SET recovery_codes = ? WHERE id = ?')
          .run(JSON.stringify(codes), fresh.id);
        ok = true;
      }
    }
  } else {
    const input = String(req.body.code || '').trim();
    if (await mfa.verifyCode(method, s.user.id, input)) {
      await mfa.consumeCode(method, s.user.id);
      ok = true;
    }
  }

  if (ok) return await succeed();

  await recordLoginFail(ip, uname);
  const after = await loginLocked(ip, uname);
  if (after.locked) {
    await destroySession(s.id);
    clearSessionCookie(res);
    return res.redirect('/?locked=1');
  }
  res.status(401).send(
    pages.twofaPage({
      csrf: s.csrf_token,
      username: uname,
      method,
      target: mfaTarget(s.user, method),
      codeSent: method !== 'totp',
      error:
        method === 'totp'
          ? `动态口令不正确（剩余 ${after.remaining} 次尝试）。`
          : `验证码不正确（剩余 ${after.remaining} 次尝试）。`,
    })
  );
});

// 注册
app.get('/register', (req, res) => {
  captureSource(req, res);
  const dest = stateRedirect(req.session);
  if (dest) return res.redirect(dest);
  res.send(pages.registerPage({ csrf: req.session.csrf_token }));
});

app.post('/register', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const username = String(req.body.username || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').trim();
  const password = String(req.body.password || '');
  const password2 = String(req.body.password2 || '');
  const ip = req.ip || '';

  const fail = (msg, code = 400) =>
    res.status(code).send(
      pages.registerPage({ csrf: req.session.csrf_token, username, email, phone, error: msg })
    );

  if (!(await registerAllowed(ip))) {
    return fail('该 IP 注册过于频繁，请一小时后再试。', 429);
  }

  const ts = await verifyTurnstile(req.body, ip, 'register');
  if (!ts.ok) {
    logCaptchaFail('/register', ts);
    return fail(captchaError(ts));
  }
  if (!USERNAME_RE.test(username)) {
    return fail('用户名需为 3–24 位字母、数字或下划线。');
  }
  if (!EMAIL_RE.test(email)) {
    return fail('请输入有效的邮箱地址。');
  }
  if (!PHONE_RE.test(phone)) {
    return fail('请输入有效的 11 位手机号码。');
  }
  if (password.length < 8 || password.length > 72) {
    return fail('密码长度需在 8–72 位之间。');
  }
  if (password !== password2) {
    return fail('两次输入的密码不一致。');
  }

  const exists = await db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (exists) {
    return fail('该用户名已被使用，换一个试试。');
  }
  const emailExists = await db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (emailExists) {
    return fail('该邮箱已被注册，换一个试试。');
  }
  const phoneExists = await db.prepare('SELECT id FROM users WHERE phone = ?').get(phone);
  if (phoneExists) {
    return fail('该手机号码已被注册，换一个试试。');
  }

  const hash = await bcrypt.hash(password, config.bcryptRounds);
  const result = await db
    .prepare('INSERT INTO users (username, password_hash, email, phone, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(username, hash, email, phone, nowIso());
  const userId = Number(result.lastInsertRowid);

  await recordRegister(ip);
  // 注册即激活：不再强制邮箱验证，直接进入二次验证绑定（TOTP / 邮箱 / 手机 三选一）。
  // 邮箱归属只在用户主动选择「邮箱验证」作为二次验证方式时才被证实（绑定成功置 email_verified=1）。
  req.session = await rotateSession(req.session.id, {
    userId,
    state: 'setup_2fa',
  });
  setSessionCookie(res, req.session.id);
  res.redirect('/setup-2fa');
});

// 二次验证绑定 · 方式选择（TOTP / 邮箱 / 手机）
app.get('/setup-2fa', (req, res) => {
  const s = req.session;
  if (!s.user || !['setup_2fa', 'authed'].includes(s.state)) return res.redirect('/');
  if (userMfaMethod(s.user)) return res.redirect('/dashboard');
  res.send(
    pages.setupChoosePage({
      username: s.user.username,
      email: s.user.email || '',
      phone: s.user.phone || '',
      emailEnabled: config.mfa.emailEnabled,
      phoneEnabled: config.mfa.phoneEnabled,
      error: req.query.e === '1' ? '该方式暂不可用，请选择其他方式。' : '',
    })
  );
});

// 二次验证绑定 · 动态令牌（TOTP）
app.get('/setup-2fa/totp', async (req, res) => {
  const s = req.session;
  if (!s.user || !['setup_2fa', 'authed'].includes(s.state)) return res.redirect('/');
  if (userMfaMethod(s.user)) return res.redirect('/dashboard');

  let secret = s.user.totp_secret;
  if (!secret) {
    secret = generateSecret();
    const codes = generateRecoveryCodes();
    await db
      .prepare('UPDATE users SET totp_secret = ?, recovery_codes = ? WHERE id = ?')
      .run(secret, JSON.stringify(codes), s.user.id);
    s.user.totp_secret = secret;
    s.user.recovery_codes = JSON.stringify(codes);
  }

  let codes = [];
  try {
    codes = JSON.parse(s.user.recovery_codes || '[]');
  } catch {
    codes = [];
  }
  if (!Array.isArray(codes) || codes.length === 0) {
    codes = generateRecoveryCodes();
    await db
      .prepare('UPDATE users SET recovery_codes = ? WHERE id = ?')
      .run(JSON.stringify(codes), s.user.id);
  }

  const uri = otpauthUri(secret, s.user.username, '明旸信息');
  const qrDataUrl = await QRCode.toDataURL(uri, { margin: 1, width: 352 });

  res.send(
    pages.setup2faPage({
      csrf: s.csrf_token,
      qrDataUrl,
      secret,
      recoveryCodes: codes,
      username: s.user.username,
      error: req.query.e === '1' ? '口令不正确，请重试。' : '',
    })
  );
});

app.post('/setup-2fa/totp', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const s = req.session;
  if (!s.user || !['setup_2fa', 'authed'].includes(s.state)) return res.redirect('/');
  if (userMfaMethod(s.user)) return res.redirect('/dashboard');

  if (!verifyTotp(s.user.totp_secret, req.body.totp)) {
    return res.redirect('/setup-2fa/totp?e=1');
  }

  // 启用：恢复码明文替换为哈希
  let plain = [];
  try {
    plain = JSON.parse(s.user.recovery_codes || '[]');
  } catch {}
  const hashed = (Array.isArray(plain) ? plain : []).map(hashRecovery);
  await db
    .prepare('UPDATE users SET totp_enabled = 1, recovery_codes = ? WHERE id = ?')
    .run(JSON.stringify(hashed), s.user.id);

  // 有待续 SSO 请求则续接回客户端；否则回默认落地页（默认直接续接学桥 SSO）
  await completeMfaSetup(req, res, s.user, 'totp');
});

// 二次验证绑定 · 邮箱 / 手机（发送 + 校验一次性验证码）
app.get('/setup-2fa/:method', async (req, res) => {
  const method = req.params.method;
  if (method !== 'email' && method !== 'phone') return res.redirect('/setup-2fa');
  const s = req.session;
  if (!s.user || !['setup_2fa', 'authed'].includes(s.state)) return res.redirect('/');
  if (userMfaMethod(s.user)) return res.redirect('/dashboard');
  if (!methodEnabled(method)) return res.redirect('/setup-2fa?e=1');

  // 发码与填码同一页（同 /2fa）：发码先过 reCAPTCHA，填码在同页下方。
  const hasCode = await mfa.hasValidCode(method, s.user.id);
  res.send(
    pages.setupCodePage({
      csrf: s.csrf_token,
      method,
      target: mfaTarget(s.user, method),
      username: s.user.username,
      notice: hasCode ? `验证码已发送至 ${mfaTarget(s.user, method)}，10 分钟内有效。` : '',
      codeSent: hasCode,
      error:
        req.query.e === '1' ? '验证码不正确，请重试。'
        : req.query.e === 'sendfail' ? '验证码发送失败，请稍后重试。'
        : captchaQueryError(req.query.e),
    })
  );
});

app.post('/setup-2fa/:method/send', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const method = req.params.method;
  if (method !== 'email' && method !== 'phone') return res.redirect('/setup-2fa');
  const s = req.session;
  if (!s.user || !['setup_2fa', 'authed'].includes(s.state)) return res.redirect('/');
  if (userMfaMethod(s.user)) return res.redirect('/dashboard');
  if (!methodEnabled(method)) return res.redirect('/setup-2fa?e=1');

  // 发码会真实消耗邮件 / 短信资源，必须先过 Google reCAPTCHA v2（recaptcha.net），
  // 验证通过之后才真正发送——绝不在验证前发码。
  const ip = req.ip || '';
  const cap = await verifyRecaptcha(req.body['g-recaptcha-response'], ip);
  if (!cap.ok) {
    console.warn('[loginapp] /setup-2fa send reCAPTCHA 校验失败:', cap.reason, cap.codes || '');
    return sendCodeResult(req, res, false, `/setup-2fa/${method}?e=${captchaErrCode(cap)}`, 'captcha');
  }

  try {
    await mfa.issueCode(method, s.user);
  } catch (e) {
    console.error('[loginapp] 发送验证码失败:', e);
    return sendCodeResult(req, res, false, `/setup-2fa/${method}?e=sendfail`, 'sendfail');
  }
  sendCodeResult(req, res, true, `/setup-2fa/${method}?sent=1`);
});

app.post('/setup-2fa/:method', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const method = req.params.method;
  if (method !== 'email' && method !== 'phone') return res.redirect('/setup-2fa');
  const s = req.session;
  if (!s.user || !['setup_2fa', 'authed'].includes(s.state)) return res.redirect('/');
  if (userMfaMethod(s.user)) return res.redirect('/dashboard');
  if (!methodEnabled(method)) return res.redirect('/setup-2fa?e=1');

  const input = String(req.body.code || '').trim();
  if (!(await mfa.verifyCode(method, s.user.id, input))) {
    return res.redirect(`/setup-2fa/${method}?e=1`);
  }
  await mfa.consumeCode(method, s.user.id);
  await db.prepare(`UPDATE users SET ${method}_verified = 1 WHERE id = ?`).run(s.user.id);
  await completeMfaSetup(req, res, s.user, method);
});

// 登录完成后的落点：有来源（明旸岛/学桥待续请求）自动续接回对应应用；
// 无来源（直接访问登录站）默认来源是学桥。登录成功先落中转页再自动跳转：
// 静默跨域 302 一旦连接挂住，用户只能对着转圈干等（2026-12-18 test1 实测）。
// 中转页明示已成功与去向，1.5 秒自动跳，手动按钮兜底，8 秒未走成给提示。
app.get('/dashboard', async (req, res) => {
  const s = req.session;
  if (s.state === 'setup_2fa') return res.redirect('/setup-2fa');
  if (s.state === 'pending_2fa') return res.redirect('/2fa');
  if (s.state !== 'authed' || !s.user_id) return res.redirect('/');
  const pending = ssoPendingFrom(req);
  const source = parseCookies(req).sso_source;
  const islandFallback = source === 'mingyang-island'
    ? '/sso/authorize?client_id=mingyang-island&redirect_uri=https%3A%2F%2Fmy.mingyanginfo.com%2Fauth%2Fcallback'
    : config.defaultRedirect;
  const target = ssoResumeOr(res, req, islandFallback);
  const targetLabel = (pending && pending.client_id === 'mingyang-island') || (!pending && source === 'mingyang-island') ? '明旸岛' : '学桥';
  const user = await db.prepare('SELECT username FROM users WHERE id = ?').get(s.user_id);
  res.send(pages.successPage({ username: user ? user.username : '', target, targetLabel }));
});

// ---------- 账号设置：用户自行上传 / 更换 / 移除头像 ----------

// 上传解析：只走内存（后续由 sharp 处理再落存储），大小与数量双重限制。
// nginx 侧 client_max_body_size 10m 已放宽，这里再按 5MB 收紧。
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.avatar.maxBytes, files: 1, fields: 8 },
});

// 失败原因码 → 用户可读提示（内部错误细节只进日志，不回显到页面）
const AVATAR_ERRORS = {
  nofile: '请先选择一张图片。',
  toobig: '图片超过 5MB，请压缩后再试。',
  type: '仅支持 JPG / PNG / WebP / GIF / AVIF 格式的图片。',
  rate: '上传过于频繁，请稍后再试。',
  fail: '头像上传失败，请稍后再试。',
};

function requireAuthed(req, res, next) {
  const s = req.session;
  if (s.state !== 'authed' || !s.user_id) return res.redirect('/');
  next();
}

const pad2 = (n) => String(n).padStart(2, '0');

// ISO 时间 → 2026.10.11 09:30（服务器时区；与站内其它页面保持一致）
function fmtDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

async function accountView(req, res, { notice = '', error = '' } = {}) {
  const s = req.session;
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id);
  if (!user) return res.redirect('/');
  const method = userMfaMethod(user);
  const mfaLabel =
    method === 'totp' ? '动态令牌（TOTP）'
    : method === 'email' ? '邮箱验证'
    : method === 'phone' ? '手机验证'
    : '未绑定';
  res.send(
    pages.accountPage({
      csrf: s.csrf_token,
      username: user.username,
      avatarUrl: user.avatar_url || '',
      initial: avatar.initialOf(user.username),
      emailMasked: user.email ? mfaTarget(user, 'email') : '',
      phoneMasked: user.phone ? mfaTarget(user, 'phone') : '',
      mfaLabel,
      lastLogin: fmtDateTime(user.last_login_at),
      joined: fmtDateTime(user.created_at),
      avatarUpdated: fmtDateTime(user.avatar_updated_at),
      homeHref: config.defaultRedirect,
      avatarEnabled: true,
      notice,
      error,
    })
  );
}

app.get('/account', requireAuthed, async (req, res) => {
  const ok = String(req.query.ok || '');
  const code = String(req.query.e || '');
  const notice = ok === '1' ? '头像已更新，已同步到接入的应用。' : ok === 'removed' ? '已移除头像。' : '';
  await accountView(req, res, { notice, error: AVATAR_ERRORS[code] || '' });
});

app.post(
  '/account/avatar',
  requireAuthed,
  avatarUpload.single('avatar'),
  csrfGuard,
  async (req, res) => {
    const userId = req.session.user_id;
    try {
      const saved = await avatar.saveAvatar(userId, req.file && req.file.buffer);
      const prev = await db.prepare('SELECT avatar_key FROM users WHERE id = ?').get(userId);
      await db
        .prepare('UPDATE users SET avatar_url = ?, avatar_key = ?, avatar_updated_at = ? WHERE id = ?')
        .run(saved.url, saved.key, nowIso(), userId);
      // 先写新后删旧：清理失败不影响用户已换好的头像
      avatar.removeAfterReplace(prev && prev.avatar_key);
      res.redirect('/account?ok=1');
    } catch (err) {
      const code = err && err.code ? err.code : 'fail';
      if (code === 'fail') console.error('[loginapp] 头像上传失败:', err);
      res.redirect(`/account?e=${encodeURIComponent(code)}`);
    }
  }
);

app.post('/account/avatar/delete', requireAuthed, csrfGuard, async (req, res) => {
  const userId = req.session.user_id;
  const row = await db.prepare('SELECT avatar_key FROM users WHERE id = ?').get(userId);
  await db
    .prepare('UPDATE users SET avatar_url = NULL, avatar_key = NULL, avatar_updated_at = ? WHERE id = ?')
    .run(nowIso(), userId);
  avatar.removeAfterReplace(row && row.avatar_key);
  res.redirect('/account?ok=removed');
});

// 本地回退存储的图片读取（COS 模式不会命中此路由）。
// 文件名由服务端生成（<userId>-<24 位 hex>.webp），校验正则后读盘，杜绝路径穿越。
app.get('/avatar/:name', async (req, res, next) => {
  const buf = await avatar.readLocal(String(req.params.name || ''));
  if (!buf) return next();
  res.setHeader('Content-Type', 'image/webp');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(buf);
});

// 退出
// 退出后回跳白名单（防开放重定向）：仅允许已登记的 SSO 客户端站点
const LOGOUT_NEXT_ALLOWLIST = new Set(['https://x.mingyanginfo.com', 'https://my.mingyanginfo.com']);

function safeLogoutNext(raw) {
  try {
    const u = new URL(raw);
    if (LOGOUT_NEXT_ALLOWLIST.has(u.origin)) return u.toString();
  } catch {}
  return null;
}

app.post('/logout', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  await destroySession(req.session.id);
  clearSessionCookie(res);
  clearSsoPending(res);
  res.redirect('/?bye=1');
});
app.get('/logout', async (req, res) => {
  await destroySession(req.session.id);
  clearSessionCookie(res);
  clearSsoPending(res);
  // SSO 客户端退出联动：清掉本站会话后回跳客户端（白名单校验）
  const next = safeLogoutNext(String(req.query.next || ''));
  res.redirect(next || '/?bye=1');
});

// ---------- 忘记密码：站内三步流程（账号标识 → 邮箱验证码 → 设新密码） ----------
// 全程复用既有安全机制：第一步 Turnstile 防滥用；发码前 Google reCAPTCHA（消耗邮件资源）；
// 重置验证码独立存列，不与登录/绑定的 email_code_* 混淆；通过后踢掉该用户所有已登录会话。

function resetUserId(req) {
  const v = req.session && req.session.reset_user_id;
  return typeof v === 'number' ? v : null;
}

// 第一步：输入账号标识（用户名或邮箱）
app.get('/forgot-password', async (req, res) => {
  const s = req.session;
  // 「换个账号 / 重新开始」：清掉重置中间状态，回到第一步（否则状态机
  // 会把人弹回验证码/设新密码页，链接点了等于没点）。
  if (req.query.restart === '1' && (s.state === 'reset_code' || s.state === 'reset_set')) {
    req.session = await rotateSession(s.id, { state: 'anonymous' });
    setSessionCookie(res, req.session.id);
    return res.redirect('/forgot-password');
  }
  const dest = stateRedirect(s);
  if (dest) return res.redirect(dest);
  res.send(pages.forgotPasswordPage({ csrf: s.csrf_token }));
});

app.post('/forgot-password', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const s = req.session;
  if (s.state === 'authed') return res.redirect('/dashboard');
  const ip = req.ip || '';
  const ident = String(req.body.account || '').trim().toLowerCase();

  const ts = await verifyTurnstile(req.body, ip, 'forgot');
  if (!ts.ok) {
    logCaptchaFail('/forgot-password', ts);
    return res.status(400).send(
      pages.forgotPasswordPage({
        csrf: s.csrf_token,
        account: ident,
        error: captchaError(ts),
      })
    );
  }

  // 防账号枚举：无论账号是否存在，统一提示「已发送（若存在）」。
  const user = await db.prepare('SELECT * FROM users WHERE username = ? OR email = ?').get(ident, ident);
  if (!user || !user.email) {
    return res.send(
      pages.messagePage({
        title: '请查收邮件',
        kicker: 'RESET PASSWORD',
        message: '如果该账号（用户名或邮箱）存在于我们的系统，我们已向其关联的邮箱发送了一封重置密码邮件。邮件有效期 10 分钟。如未收到，请确认填写的账号无误或稍后重试。',
        backHref: '/forgot-password',
        backText: '重新填写',
      })
    );
  }

  // 进入待校验态，记录归属用户；发码延迟到用户点「发送验证码」（先过 reCAPTCHA，
  // 避免无谓消耗邮件资源，与注册验证邮件「先验证、后发码」的范式一致）。
  req.session = await rotateSession(s.id, { state: 'reset_code' });
  await db.prepare('UPDATE sessions SET reset_user_id = ? WHERE id = ?').run(user.id, req.session.id);
  setSessionCookie(res, req.session.id);
  res.redirect('/forgot-password/code');
});

// 第二步：输入验证码
app.get('/forgot-password/code', async (req, res) => {
  const s = req.session;
  if (s.state === 'authed') return res.redirect('/dashboard');
  const uid = resetUserId(req);
  if (s.state !== 'reset_code' || !uid) return res.redirect('/forgot-password');
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  if (!user) return res.redirect('/forgot-password');
  const hasCode = await mfa.hasValidResetCode(user.id);
  res.send(
    pages.forgotCodePage({
      csrf: s.csrf_token,
      username: user.username,
      target: mfaTarget(user, 'email'),
      notice: hasCode ? `验证码已发送至 ${mfaTarget(user, 'email')}，10 分钟内有效。` : '',
      codeSent: hasCode,
      error: req.query.e === 'sendfail' ? '验证码发送失败，请稍后重试。' : captchaQueryError(req.query.e),
    })
  );
});

// 重发重置验证码（消耗邮件资源，必须先过 reCAPTCHA）
app.post('/forgot-password/send', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const s = req.session;
  const uid = resetUserId(req);
  if (s.state !== 'reset_code' || !uid) return res.redirect('/forgot-password');
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  if (!user) return res.redirect('/forgot-password');

  const ip = req.ip || '';
  const cap = await verifyRecaptcha(req.body['g-recaptcha-response'], ip);
  if (!cap.ok) {
    console.warn('[loginapp] /forgot-password/send reCAPTCHA 校验失败:', cap.reason, cap.codes || '');
    return sendCodeResult(req, res, false, `/forgot-password/code?e=${captchaErrCode(cap)}`, 'captcha');
  }

  try {
    await mfa.issueResetCode(user);
  } catch (e) {
    console.error('[loginapp] 重置密码发送验证码失败:', e);
    return sendCodeResult(req, res, false, '/forgot-password/code?e=sendfail', 'sendfail');
  }
  sendCodeResult(req, res, true, '/forgot-password/code?sent=1');
});

app.post('/forgot-password/code', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const s = req.session;
  const uid = resetUserId(req);
  if (s.state !== 'reset_code' || !uid) return res.redirect('/forgot-password');
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  if (!user) return res.redirect('/forgot-password');

  const input = String(req.body.code || '').trim();
  if (!(await mfa.verifyResetCode(user.id, input))) {
    return res.status(400).send(
      pages.forgotCodePage({
        csrf: s.csrf_token,
        username: user.username,
        target: mfaTarget(user, 'email'),
        codeSent: true,
        error: '验证码不正确或已过期，请重试。',
      })
    );
  }

  await mfa.consumeResetCode(user.id);
  // 通过校验：进入「待设新密码」态，并记录归属用户。
  req.session = await rotateSession(s.id, { state: 'reset_set' });
  await db.prepare('UPDATE sessions SET reset_user_id = ? WHERE id = ?').run(uid, req.session.id);
  setSessionCookie(res, req.session.id);
  res.redirect('/forgot-password/reset');
});

// 第三步：设置新密码
app.get('/forgot-password/reset', (req, res) => {
  const s = req.session;
  if (s.state === 'authed') return res.redirect('/dashboard');
  const uid = resetUserId(req);
  if (s.state !== 'reset_set' || !uid) return res.redirect('/forgot-password');
  res.send(pages.resetPasswordPage({ csrf: s.csrf_token }));
});

app.post('/forgot-password/reset', express.urlencoded({ extended: false }), csrfGuard, async (req, res) => {
  const s = req.session;
  const uid = resetUserId(req);
  if (s.state !== 'reset_set' || !uid) return res.redirect('/forgot-password');
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  if (!user) return res.redirect('/forgot-password');

  const password = String(req.body.password || '');
  const password2 = String(req.body.password2 || '');

  const fail = (msg) =>
    res.status(400).send(pages.resetPasswordPage({ csrf: s.csrf_token, error: msg }));

  if (password.length < 8 || password.length > 72) {
    return fail('密码长度需在 8–72 位之间。');
  }
  if (password !== password2) {
    return fail('两次输入的密码不一致。');
  }

  const hash = await bcrypt.hash(password, config.bcryptRounds);
  await db
    .prepare('UPDATE users SET password_hash = ?, reset_code_hash = NULL, reset_code_expires = NULL WHERE id = ?')
    .run(hash, uid);
  // 安全：重置成功后使该用户所有已登录会话失效，强制重新登录。
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uid);
  await destroySession(s.id);
  clearSessionCookie(res);
  res.redirect('/?reset=1');
});

// ---------- SSO：作为 IdP 为学桥等客户端提供登录 ----------

// 引导入口：校验 client 与回调白名单；未登录先走本站登录（密码 + TOTP），已登录签发一次性票据
app.get('/sso/authorize', async (req, res) => {
  const clientId = String(req.query.client_id || '');
  const redirectUri = String(req.query.redirect_uri || '');
  const state = String(req.query.state || '').slice(0, 200);

  const client = await db.prepare('SELECT * FROM sso_clients WHERE client_id = ?').get(clientId);
  const allowed = client
    ? client.redirect_uris.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  if (!client || !allowed.includes(redirectUri)) {
    return res.status(400).send(
      pages.messagePage({
        title: '请求无效',
        kicker: 'SSO / 400',
        message: '登录请求无效：client_id 或回调地址不在白名单内。',
      })
    );
  }

  const s = req.session;
  if (s.state !== 'authed' || !s.user_id) {
    // 记录待续请求（1 小时有效，覆盖注册 + 绑定 2FA 的耗时），登录成功后自动回到本端点
    const pending = JSON.stringify({ client_id: clientId, redirect_uri: redirectUri, state });
    res.append(
      'Set-Cookie',
      `${SSO_PENDING_COOKIE}=${encodeURIComponent(pending)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600${config.session.secure ? '; Secure' : ''}`
    );
    res.append(
      'Set-Cookie',
      `sso_source=${clientId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600${config.session.secure ? '; Secure' : ''}`
    );
    return res.redirect('/');
  }

  // 签发 60 秒一次性票据并回跳客户端
  const ticket = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 60 * 1000).toISOString();
  await db
    .prepare(
      'INSERT INTO sso_tickets (ticket, client_id, user_id, redirect_uri, expires_at, used) VALUES (?, ?, ?, ?, ?, 0)'
    )
    .run(ticket, clientId, s.user_id, redirectUri, expires);

  const u = new URL(redirectUri);
  u.searchParams.set('ticket', ticket);
  if (state) u.searchParams.set('state', state);
  res.redirect(u.toString());
});

// 服务端换身份（客户端 → 本服务，不经浏览器；失败一律 401 不区分原因）
app.post('/sso/verify', express.json({ limit: '4kb' }), async (req, res) => {
  const ip = req.ip || '';
  const body = req.body || {};
  const clientId = String(body.client_id || '');
  const secret = String(body.client_secret || '');
  const ticket = String(body.ticket || '');

  const rateKey = `sso:${clientId}`;
  if ((await loginLocked(ip, rateKey)).locked) {
    return res.status(429).json({ error: 'rate-limited' });
  }
  const deny = async () => {
    await recordLoginFail(ip, rateKey);
    return res.status(401).json({ error: 'invalid' });
  };

  const client = await db.prepare('SELECT * FROM sso_clients WHERE client_id = ?').get(clientId);
  if (!client) return deny();

  const given = crypto.createHash('sha256').update(secret).digest('hex');
  const stored = client.client_secret_hash || '';
  const secretOk =
    given.length === stored.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(stored));
  if (!secretOk) return deny();

  const t = await db.prepare('SELECT * FROM sso_tickets WHERE ticket = ?').get(ticket);
  if (!t || t.client_id !== clientId || t.used || t.expires_at < nowIso()) return deny();

  const upd = await db.prepare('UPDATE sso_tickets SET used = 1 WHERE ticket = ? AND used = 0').run(ticket);
  if (upd.changes !== 1) return deny();

  const user = await db
    .prepare('SELECT id, username, nickname, avatar_url, email, phone, email_verified, phone_verified FROM users WHERE id = ?')
    .get(t.user_id);
  if (!user) return deny();

  await clearLoginFails(ip, rateKey);
  // avatarUrl 为可直接访问的绝对地址（COS 或本站 /avatar/…），无头像时为 null
  // email/phone：仅在对应渠道已验证时才可信，客户端（如学桥）应校验 *_verified 后再落库
  res.json({
    sub: String(user.id),
    username: user.username,
    nickname: user.nickname || null,
    displayName: user.nickname || user.username,
    avatarUrl: user.avatar_url || null,
    email: user.email || null,
    emailVerified: !!user.email_verified,
    phone: user.phone || null,
    phoneVerified: !!user.phone_verified,
  });
});

// 上传解析错误（超大文件、字段过多等）统一转成账号页提示，避免直接抛 500
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const code = err.code === 'LIMIT_FILE_SIZE' ? 'toobig' : 'fail';
    return res.redirect(`/account?e=${code}`);
  }
  return next(err);
});

// 404 / 500
app.use((req, res) => {
  res.status(404).send(
    pages.messagePage({
      title: '页面不存在',
      kicker: '404 / NOT FOUND',
      message: '你访问的页面不存在或已被移动。',
    })
  );
});
app.use((err, req, res, next) => {
  console.error('[loginapp] error:', err);
  if (res.headersSent) return next(err);
  res.status(500).send(
    pages.messagePage({
      title: '服务暂时不可用',
      kicker: '500 / ERROR',
      message: '服务器开小差了，请稍后再试。',
    })
  );
});

// 会话/限频窗口定期清理（异步：失败只记日志，不能让进程崩）
setInterval(() => {
  cleanupExpiredSessions().catch((e) =>
    console.error('[loginapp] 清理过期会话/限频失败:', e.message)
  );
}, 30 * 60 * 1000).unref();

// 先确认 MySQL 可连、表结构就绪，再开始监听；否则带着坏连接对外服务只会全站 500。
ready
  .then(() => {
    app.listen(config.port, '127.0.0.1', () => {
      const ts = config.turnstile.live ? 'LIVE' : 'TEST';
      console.log(`[loginapp] listening on 127.0.0.1:${config.port} (env=${config.env}, turnstile=${ts}, db=mysql)`);
      // 只打印后端类型与桶名，绝不打印密钥
      console.log(
        `[loginapp] avatar storage: ${config.avatar.backend}` +
          (config.avatar.backend === 'cos'
            ? ` (bucket=${config.avatar.bucket}, region=${config.avatar.region})`
            : ` (dir=${config.avatar.localDir})`)
      );
      if (!config.turnstile.live && process.env.TURNSTILE_SITE_KEY) {
        console.warn('[loginapp] TURNSTILE_SITE_KEY 已配置但 secret 未填（占位符），已回退测试密钥。请编辑 /etc/loginapp.env 填入 TURNSTILE_SECRET_KEY。');
      }
    });
  })
  .catch((err) => {
    console.error('[loginapp] 启动失败（MySQL 不可用或表结构初始化失败）:', err.message);
    process.exit(1);
  });
