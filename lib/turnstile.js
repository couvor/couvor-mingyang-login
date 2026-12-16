'use strict';

const config = require('../config');

// 人机验证服务端校验：优先 Cloudflare Turnstile，失败自动回退 hCaptcha。
// 两种 token 不通用：前端在 Turnstile 挂件失败时降级渲染 hCaptcha，并把 token 写进
// 同一个字段（cf-turnstile-response）；服务端拿到后先试 Turnstile，失败再用同一 token
// 试 hCaptcha，任一成功即放行。调用方无需感知用哪家，返回结构保持不变。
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

async function verifyTurnstile(token, remoteIp, expectedAction) {
  if (!config.turnstile.enabled && !config.hcaptcha.enabled) return { ok: true, skipped: true };
  if (!token) return { ok: false, reason: 'missing-token' };

  // 1) Turnstile 优先（启用时）
  if (config.turnstile.enabled) {
    try {
      const r = await verifyTurnstileOnly(token, remoteIp, expectedAction);
      if (r.ok) return r;
    } catch (err) {
      // 继续尝试 hCaptcha
    }
  }

  // 2) 回退 hCaptcha（配置密钥时）
  if (config.hcaptcha.live) {
    try {
      const r = await verifyHcaptchaOnly(token, remoteIp);
      if (r.ok) {
        console.log('[loginapp] captcha passed via hCaptcha fallback');
        return r;
      }
    } catch (err) {
      return { ok: false, reason: `hcaptcha-network: ${err.message}` };
    }
  }

  return { ok: false, reason: 'captcha-failed' };
}

module.exports = { verifyTurnstile };
