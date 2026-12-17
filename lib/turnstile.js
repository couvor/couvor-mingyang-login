'use strict';

const config = require('../config');

// 人机验证服务端校验：按表单字段区分校验方，只验一家。
// Turnstile token 在 cf-turnstile-response，hCaptcha 回退 token 在
// h-captcha-response。旧版把 hCaptcha token 也塞进 cf 字段，服务端只能
// 先拿它试 Turnstile（必失败、白等一轮网络）再试 hCaptcha，慢到触发
// 前端旧版的 3 秒自动重试把登录 POST 掐断。现在字段即来源，一次校验到位，
// 失败原因（含 timeout-or-duplicate 等 codes）也原样返回给调用方提示。
const TEST_SECRET = '1x0000000000000000000000000000000AA';

async function verifyTurnstileOnly(token, remoteIp, expectedAction) {
  const body = new URLSearchParams({
    secret: config.turnstile.secretKey,
    response: token,
  });
  if (remoteIp) body.set('remoteip', remoteIp);
  const res = await fetch(config.turnstile.verifyUrl, {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return { ok: false, reason: `http-${res.status}` };
  const data = await res.json();
  if (!data.success) return { ok: false, reason: 'failed', codes: data['error-codes'] };
  const isTestSecret = config.turnstile.secretKey === TEST_SECRET;
  if (expectedAction && !isTestSecret && data.action !== expectedAction) {
    return { ok: false, reason: `action-mismatch:${data.action}` };
  }
  return { ok: true };
}

async function verifyHcaptchaOnly(token, remoteIp) {
  const body = new URLSearchParams({ secret: config.hcaptcha.secretKey, response: token });
  if (remoteIp) body.set('remoteip', remoteIp);
  const res = await fetch(config.hcaptcha.verifyUrl, {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return { ok: false, reason: `hcaptcha-http-${res.status}` };
  const data = await res.json();
  if (!data.success) return { ok: false, reason: 'hcaptcha-failed', codes: data['error-codes'] };
  // hCaptcha 回传的 hostname 是注册域名（可能为主域），只做本域/父域校验。
  if (data.hostname && !config.hcaptcha.hostOk(data.hostname)) {
    return { ok: false, reason: `hcaptcha-host:${data.hostname}` };
  }
  return { ok: true };
}

async function verifyTurnstile(fields, remoteIp, expectedAction) {
  if (!config.turnstile.enabled && !config.hcaptcha.enabled) return { ok: true, skipped: true };
  const body = fields || {};
  const hcToken = body['h-captcha-response'];
  const tsToken = body['cf-turnstile-response'];

  if (hcToken && config.hcaptcha.live) {
    try {
      const r = await verifyHcaptchaOnly(hcToken, remoteIp);
      if (r.ok) console.log('[loginapp] captcha passed via hCaptcha fallback');
      return r;
    } catch (err) {
      return { ok: false, reason: `hcaptcha-network: ${err.message}` };
    }
  }
  if (tsToken && config.turnstile.enabled) {
    try {
      return await verifyTurnstileOnly(tsToken, remoteIp, expectedAction);
    } catch (err) {
      return { ok: false, reason: `network: ${err.message}` };
    }
  }
  return { ok: false, reason: 'missing-token' };
}

module.exports = { verifyTurnstile };
