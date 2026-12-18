'use strict';

// 页面模板：按《明旸信息设计规范》(01-DESIGN_SPEC.md) 复刻设计系统。
// 独立项目（非 Next.js），因此在此复刻 tokens：主题变量、字体、组件类名见 public/css/style.css。

const config = require('../config');

// 静态资源版本号：CSS 有变更时自增，强制浏览器刷新缓存（生产亦适用）。
const ASSET_VER = '41';

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 首帧防闪烁脚本（规范 §2，置于 body 第一个子元素）
const NO_FLASH_SCRIPT =
  '(function(){try{var t=localStorage.getItem("theme");var dark=t?t==="dark":window.matchMedia("(prefers-color-scheme: dark)").matches;if(dark)document.documentElement.classList.add("dark");}catch(e){}})()';

// 提交反馈：POST 提交后禁用按钮并显示「正在处理…」，防重复提交，仅此而已。
// ⚠️ 不要在这里做任何自动导航/重试。旧版提交 3 秒后 location.replace("/")
// 会取消仍在途的 POST：人机验证（尤其 hCaptcha 回退）+ bcrypt 经常超过 3 秒，
// 登录被中途掐断（nginx 499）、会话轮换的新 cookie 随被取消的响应丢失、
// 旧会话已被服务端删除，用户重试又撞 CSRF 403。2026-12-17 日志里
// POST /login 共 81 次就有 11 次 499 + 13 次 403，即由此而来。
// 慢就等服务端响应，浏览器自然会按 302/200 跳转。
const SUBMIT_GUARD_SCRIPT =
  '(function(){' +
  'document.addEventListener("submit",function(e){var f=e.target;if(!f||(f.method||"get").toLowerCase()!=="post")return;if(f.hasAttribute("data-no-guard"))return;' +
  'var bs=[].slice.call(f.querySelectorAll("button[type=submit]"));' +
  'if(f.id)bs=bs.concat([].slice.call(document.querySelectorAll("button[form=\\\""+f.id+"\\\"]")));' +
  'bs.forEach(function(b){if(!b.disabled){b.setAttribute("data-busy","1");b.setAttribute("aria-busy","true");b.disabled=true;}});' +
  // 15 秒还没跳转：多半是网络/跨域跳转挂住，不能让用户对着转圈干等。
  // 恢复按钮并给出明确下一步（刷新看结果），不自动重试、不自动导航。
  'setTimeout(function(){bs.forEach(function(b){b.disabled=false;b.removeAttribute("aria-busy");b.removeAttribute("data-busy");});' +
  'if(!document.getElementById("submit-slow-hint")){var n=document.createElement("p");n.id="submit-slow-hint";n.className="form-notice";n.setAttribute("role","status");' +
  'n.textContent="等待时间较长，网络可能不稳定。请刷新页面查看结果，不要重复提交。";f.parentNode.insertBefore(n,f);}},15000);},true);' +
  // 后退 / bfcache 恢复时恢复按钮，避免停在禁用态点不了
  'window.addEventListener("pageshow",function(e){if(e&&e.persisted){document.querySelectorAll("button[data-busy]").forEach(function(b){b.disabled=false;b.removeAttribute("aria-busy");b.removeAttribute("data-busy");});}});' +
  '})();';

// 人机验证挂件加载守卫（Turnstile + reCAPTCHA 通用）。
// 两家 api.js 都是 async 加载：网络慢或被拦时挂件区域会一直空白，用户面前没有任何框可勾，
// 一旦点提交就是空 token，服务端只会回「人机验证未通过」——用户既不知道原因也无从补救。
// 规则：**挂件渲染完成前，一律拦在前端**——
//   1. 禁用提交按钮并显示「加载中」提示；
//   2. 在 submit 捕获阶段 preventDefault + stopImmediatePropagation，空 token 绝不出网
//      （stopImmediatePropagation 同时挡住后面的 SUBMIT_GUARD，避免按钮被禁用后无法再提交）；
//   3. 渲染完成即恢复按钮、移除提示，正常提交。
// 渲染成功标志：**以「是否拿到 token」为准**（Turnstile 用 turnstile.getResponse() / 隐藏域，
// reCAPTCHA 用 grecaptcha.getResponse() / 隐藏 textarea），不再看容器里有没有 iframe。
// ⚠️ 2026-10-18 事故教训：旧实现用 `.cf-turnstile iframe` 判断就绪，而 Cloudflare 新版
// Turnstile 渲染模式（rch/av0）**整个文档里一个 iframe 都没有**，导致 ready() 永远 false：
// 挂件明明显示「成功！」绿勾、token 也有效，按钮却被永久禁用，submit 在捕获阶段被拦死，
// 12 秒后变成「组件加载失败，请刷新页面重试」→ 点击 reload → 死循环，登录/注册/忘记密码全部无法提交。
// 所以：SDK 一旦可用就放行按钮；空 token 的拦截交给 submit 时按需提示，绝不让按钮永久卡死。
// 约 12 秒（40×300ms）连 SDK 都没就绪才判定加载失败：按钮改成「刷新页面重试」，提交即刷新页面。
const CAPTCHA_GUARD_SCRIPT =
  '(function(){' +
  'var W=[' +
  // Turnstile：拿 token 的正规入口是 getResponse()，隐藏域兜底（隐式渲染时它由 SDK 写入）。
  '{s:".cf-turnstile",' +
  // token 可能来自 Turnstile（cf-turnstile-response）或回退的 hCaptcha
  // （h-captcha-response）；只认前者会让 hCaptcha 已通过的用户被守卫拦死。
  'tok:function(){var i=document.querySelector("input[name=cf-turnstile-response]");if(i&&i.value)return i.value;' +
  'var h=document.querySelector("[name=h-captcha-response]");if(h&&h.value)return h.value;' +
  'try{if(window.turnstile&&typeof window.turnstile.getResponse==="function"){var r=window.turnstile.getResponse();if(r)return r;}}catch(e){}return "";},' +
  // Turnstile 脚本被拦时 sdk 永远不就绪，但回退的 hCaptcha 就绪同样算就绪，
  // 否则守卫会判加载失败并在提交时刷新页面，把已通过的 hCaptcha 一并冲掉。
  'sdk:function(){if(window.turnstile&&typeof window.turnstile.getResponse==="function")return true;' +
  'if(window.hcaptcha)return true;var b=document.getElementById("captcha-hcaptcha");return !!(b&&b.style.display!=="none");},' +
  'reset:function(){try{window.turnstile.reset();}catch(e){}try{window.hcaptcha.reset();}catch(e){}' +
  'var h=document.querySelector("[name=h-captcha-response]");if(h)h.value="";}},' +
  // reCAPTCHA v2：必须用户勾选才有 token，故 sdk 一就绪就放行按钮，未勾选时由 submit 提示。
  '{s:".g-recaptcha",' +
  'tok:function(){try{if(window.grecaptcha&&typeof window.grecaptcha.getResponse==="function"){var r=window.grecaptcha.getResponse();if(r)return r;}}catch(e){}' +
  'var t=document.querySelector("textarea[name=g-recaptcha-response]");return t&&t.value?t.value:"";},' +
  'sdk:function(){return !!(window.grecaptcha&&typeof window.grecaptcha.render==="function");},' +
  'reset:function(){try{window.grecaptcha.reset();}catch(e){}}}' +
  '];' +
  'function wid(f){for(var i=0;i<W.length;i++){if(f.querySelector(W[i].s))return W[i];}return null;}' +
  'var forms=[].slice.call(document.querySelectorAll("form"))' +
  '.map(function(f){return{f:f,w:wid(f),b:null,tip:null,t:null,done:false,failed:false};})' +
  '.filter(function(o){return o.w;});' +
  'if(!forms.length)return;' +
  // 提示条按需插入：settle 后节点会被移除，再次拦截时要能重新挂回去。
  'function showTip(o,msg,cls){' +
  'if(!o.tip){o.tip=document.createElement("p");o.tip.setAttribute("role","status");}' +
  'o.tip.className=(cls||"form-error")+" captcha-tip";o.tip.textContent=msg;' +
  'if(!o.tip.parentNode){var host=o.f.closest?o.f.closest(".code-entry"):null;' +
  'if(host)host.appendChild(o.tip);else (o.b&&o.b.parentNode?o.b.parentNode:o.f).insertBefore(o.tip,o.b||null);}' +
  '}' +
  'function hideTip(o){if(o.tip&&o.tip.parentNode)o.tip.parentNode.removeChild(o.tip);}' +
  'forms.forEach(function(o){' +
  'o.b=o.f.querySelector("button[type=submit]")||(o.f.id?document.querySelector("button[form=\\\""+o.f.id+"\\\"]"):null);' +
  'if(o.b){o.t=o.b.textContent;o.b.disabled=true;}' +
  'showTip(o,"人机验证组件加载中，请稍候…","form-notice");' +
  '});' +
  'function tokenOf(o){try{return o.w.tok()||"";}catch(e){return "";}}' +
  'function sdkOk(o){try{return !!o.w.sdk();}catch(e){return false;}}' +
  'function settle(o){o.done=true;if(o.b){o.b.disabled=false;if(o.t!==null)o.b.textContent=o.t;}hideTip(o);}' +
  'function giveup(o){o.done=true;o.failed=true;if(o.b){o.b.disabled=false;o.b.textContent="刷新页面重试";}showTip(o,"人机验证组件加载失败，请刷新页面重试。","form-error");}' +
  'document.addEventListener("submit",function(e){' +
  'var f=e.target,o=null;' +
  'for(var i=0;i<forms.length;i++){if(forms[i].f===f){o=forms[i];break;}}' +
  'if(!o)return;' +
  'if(tokenOf(o))return;' + // 有 token 正常放行
  'e.preventDefault();e.stopImmediatePropagation();' +
  // SDK 都没起来（或已判失败）→ 刷新页面重来，而不是把空 token 发给服务端换一句「未通过」。
  'if(o.failed||!sdkOk(o)){try{location.reload();}catch(err){}return;}' +
  'showTip(o,"请先完成人机验证（勾选或等待验证完成）后再提交。","form-notice");' +
  '},true);' +
  // 人机验证通过后弹小提示，8 秒自动消失（每个表单只弹一次，token 被重置后可再弹）。
  'setInterval(function(){forms.forEach(function(o){var t=tokenOf(o);' +
  'if(t&&!o.announced){o.announced=true;showTip(o,"已确认您是真实用户","form-notice");' +
  'setTimeout(function(){hideTip(o);},8000);}' +
  'if(!t)o.announced=false;});},400);' +
  'var tries=0,MAX=__CAPTCHA_GUARD_MAX__;' +
  'var timer=setInterval(function(){' +
  'tries++;var all=true;' +
  // 拿到 token 或 SDK 就绪即放行；token 未到但 SDK 在，也算已就绪（v2 需用户勾选）。
  'forms.forEach(function(o){if(tokenOf(o)){o.failed=false;settle(o);}else if(o.done)return;else if(sdkOk(o))settle(o);else all=false;});' +
  'if(all){clearInterval(timer);return;}' +
  // 超时后必须放行按钮：永久禁用会让用户卡死；但放行后的提交走上面的拦截，直接刷新页面。
  'if(tries>=MAX){clearInterval(timer);forms.forEach(function(o){if(!o.done)giveup(o);});}' +
  '},300);' +
  // bfcache / 前进后退恢复页面时，挂件可能仍显示「成功」但 token 已被服务端消费过，
  // 直接提交会得到 `timeout-or-duplicate`（用户视角：明明通过了却说未通过）。恢复即重置换件。
  'window.addEventListener("pageshow",function(e){if(e&&e.persisted){forms.forEach(function(o){if(o.failed)return;try{o.w.reset();}catch(err){}});}});' +
  '})();';

// 表单隐私守卫（用于注册等会留存个人信息的页面）。
// 背景：服务端对所有动态页面已发 Cache-Control: no-store，但浏览器「会话恢复 / 关闭标签后重开 /
// bfcache 快照」保存的是页面里的值与 DOM 状态，**不受 Cache-Control 约束**——注册填到一半就离开，
// 邮箱、手机号、密码仍留在浏览器里，共用设备时会被下一个人看到。
// 规则：只要**没有提交成功**，就不让数据留在浏览器里——
//   1. 离开页面（pagehide）立即清空所有可见输入框（提交中的表单不清，服务端还要收数据）；
//   2. 从 bfcache 恢复（pageshow.persisted）清空并重新加载，拿一份干净表单；
//   3. 下次进入本页时，若上次是「未完成就离开」，先清掉浏览器回填的旧值；
//   4. 10 分钟无操作自动清空并在页面上提示（人离开、页面还开着的情况）。
// 表单需带 data-private 属性（见 registerPage），页面可有 #privacy-note 用于提示文案。
const FORM_PRIVACY_SCRIPT =
  '(function(){' +
  'var f=document.querySelector("form[data-private]");if(!f)return;' +
  'var IDLE_MS=10*60*1000,FLAG="la_form_abandoned";' +
  'function wipe(){' +
  'try{Array.prototype.forEach.call(f.querySelectorAll("input,textarea"),function(el){' +
  'if(el.type==="hidden"||el.type==="submit"||el.type==="button")return;' +
  'if(el.type==="checkbox"||el.type==="radio"){el.checked=el.defaultChecked;return;}' +
  'el.value="";' +
  '});}catch(e){}' +
  '}' +
  'var submitted=false;' +
  'f.addEventListener("submit",function(){submitted=true;},true);' +
  'window.addEventListener("pagehide",function(){' + // 提交中的不清：服务端还要收数据
  'if(submitted)return;wipe();try{sessionStorage.setItem(FLAG,"1");}catch(e){}' +
  '});' +
  'window.addEventListener("pageshow",function(e){' +
  'if(e&&e.persisted){wipe();try{sessionStorage.setItem(FLAG,"1");}catch(err){}try{location.reload();}catch(err){}}' +
  '});' +
  'try{if(sessionStorage.getItem(FLAG)==="1"){sessionStorage.removeItem(FLAG);wipe();}}catch(e){}' +
  'function arm(){clearTimeout(t);t=setTimeout(function(){' +
  'wipe();' +
  'var n=document.getElementById("privacy-note");' +
  'if(n){n.className="form-notice";n.textContent="为保护隐私，超过 10 分钟未操作，已清空你填写的内容。";}' +
  '},IDLE_MS);}' +
  'var t=null;' +
  '"input keydown click touchstart".split(" ").forEach(function(ev){document.addEventListener(ev,arm,true);});' +
  'arm();' +
  '})();';

function turnstileBox(action) {
  if (!config.turnstile.enabled && !config.hcaptcha.enabled) return '';
  const actionAttr = action ? ` data-action="${esc(action)}"` : '';
  // normal 固定 300×65，再由 CAPTCHA_FIT_SCRIPT 把组件本身等比缩放到
  // 表单内容宽，与输入框/按钮严格等宽。flexible 在手机上会溢出容器右侧
  // 把 Cloudflare 标志切掉（2026-12-17 截图），不再用。
  const cbAttr = config.hcaptcha.live
    ? ' data-error-callback="__captchaFallbackToHcaptcha" data-timeout-callback="__captchaFallbackToHcaptcha"'
    : '';
  const ts = config.turnstile.enabled
    ? `<div class="turnstile-wrap" id="captcha-turnstile"><div class="cf-turnstile" data-sitekey="${esc(config.turnstile.siteKey)}" data-theme="auto" data-size="normal"${actionAttr}${cbAttr}></div>` +
      // data-theme=auto 只跟随系统，手动切换站点主题时挂件会和页面不一致；
      // 解析到这里立即按站点当前主题改写（api.js 异步加载，此时尚未渲染）。
      `<script>(function(){var el=document.querySelector('.cf-turnstile');if(el)el.setAttribute('data-theme',document.documentElement.classList.contains('dark')?'dark':'light');})();</script></div>`
    : '';
  // hCaptcha 容器默认隐藏；Turnstile 挂件加载/校验失败时由 CAPTCHA_FALLBACK_SCRIPT 切换过来。
  // 显式渲染拿到 token 后写入 h-captcha-response，服务端按字段区分校验方，只验一家。
  const hc = config.hcaptcha.live
    ? `<div class="turnstile-wrap" id="captcha-hcaptcha" style="display:none"><div id="hcaptcha-host" data-sitekey="${esc(config.hcaptcha.siteKey)}"></div></div>`
    : '';
  return ts + hc;
}

// Turnstile 挂件失败时降级到 hCaptcha：显式渲染，token 写入 h-captcha-response，
// 服务端据此只走 hCaptcha 校验（不再先拿 hCaptcha token 去试 Turnstile 白等一轮）。
// Turnstile 报错/超时回调先给 10 秒宽限（慢网下挂件常能自己恢复，立即切换会
// 频繁把用户甩去做 hCaptcha 图片题）；轮询 30 秒仍无 token 才作为脚本加载
// 失败兜底切换。hCaptcha 也失败时恢复按钮可用并提交，由服务端给出最终提示。
const CAPTCHA_FALLBACK_SCRIPT =
  '(function(){' +
  'var host=document.getElementById("hcaptcha-host");' +
  'if(!host||!host.getAttribute("data-sitekey"))return;' +
  'var tsBox=document.getElementById("captcha-turnstile"),hcBox=document.getElementById("captcha-hcaptcha");' +
  'var switched=false,rendered=false;' +
  'function token(){var i=document.querySelector("input[name=cf-turnstile-response]");if(i&&i.value)return i.value;' +
  'var h=document.querySelector("[name=h-captcha-response]");return h&&h.value?h.value:"";}' +
  'function switchToHcaptcha(){' +
  'if(token())return;' +
  'if(switched)return;switched=true;' +
  'if(tsBox)tsBox.style.display="none";if(hcBox)hcBox.style.display="";' +
  'function render(){if(rendered||!window.hcaptcha)return;rendered=true;' +
  'try{window.hcaptcha.render(host,{sitekey:host.getAttribute("data-sitekey"),' +
  'theme:document.documentElement.classList.contains("dark")?"dark":"light",' +

  // Turnstile 脚本被拦时 cf-turnstile-response 隐藏域根本不存在，旧版把 token
  // 写进一个不存在的字段等于丢弃；这里确保 h-captcha-response 字段存在再写入，
  // 并清空 cf 字段，让服务端明确知道该验哪一家。
  'callback:function(t){var f=host.closest?host.closest("form"):null;' +
  'var i=document.querySelector("[name=h-captcha-response]");' +
  'if(!i&&f){i=document.createElement("input");i.type="hidden";i.name="h-captcha-response";f.appendChild(i);}' +
  'if(i)i.value=t;var c=document.querySelector("input[name=cf-turnstile-response]");if(c)c.value="";},' +
  '"expired-callback":function(){var i=document.querySelector("[name=h-captcha-response]");if(i)i.value="";try{window.hcaptcha.reset();}catch(e){}},' +
  '"error-callback":function(){var i=document.querySelector("[name=h-captcha-response]");if(i)i.value="";}});}catch(e){}}' +
  'if(window.hcaptcha)render();' +
  'else{var s=document.createElement("script");s.src="https://js.hcaptcha.com/1/api.js?render=explicit";' +
  's.async=true;s.defer=true;s.onload=render;document.head.appendChild(s);}' +
  '}' +
  'var pendingTimer=null;' +
  'function requestFallback(){if(switched||token()||pendingTimer)return;' +
  'pendingTimer=setTimeout(function(){pendingTimer=null;switchToHcaptcha();},10000);}' +
  'window.__captchaFallbackToHcaptcha=requestFallback;' +
  'if(window.__captchaFallbackPending)requestFallback();' +
  'var tries=0;' +
  'var timer=setInterval(function(){' +
  'tries++;' +
  'if(token()){if(pendingTimer){clearTimeout(pendingTimer);pendingTimer=null;}clearInterval(timer);return;}' +
  'if(!switched&&tries>=100)switchToHcaptcha();' + // ~30s 后 Turnstile 仍无 token → 切 hCaptcha
  'if(tries>=220)clearInterval(timer);' + // hCaptcha 再给 ~36s
  '},300);' +
  '})();';

// 固定尺寸挂件等宽对齐：reCAPTCHA 复选框恒为 304×78、hCaptcha 恒为 300×78，
// 表单内容宽却随卡片/屏幕变化（桌面 342px、手机约 306px），只居中永远对不齐
// 上方输入框的左右边。按容器实际宽度等比缩放挂件，左右边与输入框严格齐平；
// Turnstile 用 flexible 尺寸本身就能撑满容器，不需要缩放（见 style.css）。
const CAPTCHA_FIT_SCRIPT =
  '(function(){' +
  'function fit(el,w,h){var p=el.parentElement;if(!p)return;var pw=p.clientWidth;if(!pw)return;' +
  'var sc=pw/w;el.style.width=w+"px";el.style.height=h+"px";' +
  'el.style.transform="scale("+sc+")";el.style.transformOrigin="top left";p.style.height=(h*sc)+"px";}' +
  'function fitAll(){document.querySelectorAll(".g-recaptcha").forEach(function(el){fit(el,304,78);});' +
  'document.querySelectorAll(".cf-turnstile").forEach(function(el){if(el.querySelector("iframe"))fit(el,300,65);});' +
  'var hc=document.getElementById("hcaptcha-host");if(hc&&hc.querySelector("iframe")){var p=hc.parentElement,pw=p?p.clientWidth:0;' +
  'if(pw){var sc=pw*0.992/300;hc.style.width="300px";hc.style.height="78px";hc.style.transform="scale("+sc+")";hc.style.transformOrigin="top left";' +
  'hc.style.marginLeft=((pw-pw*0.992)/2)+"px";p.style.height=(78*sc)+"px";}}}' +
  'fitAll();window.addEventListener("resize",fitAll);document.addEventListener("toggle",fitAll,true);' +
  // hCaptcha 可能在 30 秒轮询结束后才切换出现（Turnstile 宽限+轮询），
  // 用 MutationObserver盯住它的渲染/显示，一出现立刻缩放，不靠轮询时长
  'var tsBox=document.getElementById("captcha-turnstile");' +
  'if(window.MutationObserver&&tsBox){new MutationObserver(function(){fitAll();}).observe(tsBox,{childList:true,subtree:true});}' +
  'var hcBox=document.getElementById("captcha-hcaptcha");' +
  'if(window.MutationObserver&&hcBox){new MutationObserver(function(){fitAll();}).observe(hcBox,{childList:true,subtree:true,attributes:true,attributeFilter:["style"]});}' +
  // hCaptcha 是失败回退时才渲染的，缩放轮询跑 30 秒等它出现后补缩放，
  // 否则 hCaptcha 会以 300px 原宽贴左、和输入框对不齐
  'var n=0,t=setInterval(function(){fitAll();if(++n>=60)clearInterval(t);},500);' +
  '})();';

// Google reCAPTCHA v2 复选框挂件（走 recaptcha.net，国内可达）。
function recaptchaBox() {
  if (!config.recaptcha.enabled) return '';
  // 显式渲染（见 layout 的 onload 回调）：主题跟随站点当前亮暗，
  // 不再恒定 light 在暗色页面上留一块白框。
  return `<div class="recaptcha-wrap"><div class="g-recaptcha" data-sitekey="${esc(config.recaptcha.siteKey)}"></div></div>`;
}

/**
 * 公共布局。规范 §7：液态玻璃表单卡居中 + 背景网格 + 单个 accent 光斑 + 左上角 logo。
 */
function layout({ title, content, withTurnstile = false, withRecaptcha = false, withFormPrivacy = false }) {
  const ts = withTurnstile && config.turnstile.enabled
    ? (config.hcaptcha.live
        ? '<script>window.__captchaFallbackToHcaptcha=function(){window.__captchaFallbackPending=true;};</script>'
        : '') + '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
    : '';
  const rc = withRecaptcha && config.recaptcha.enabled
    ? '<script>window.__mingyangRenderRecaptcha=function(){if(!window.grecaptcha||!window.grecaptcha.render)return;' +
      'document.querySelectorAll(".g-recaptcha").forEach(function(el){if(el.dataset.rendered)return;el.dataset.rendered="1";' +
      'window.grecaptcha.render(el,{sitekey:el.getAttribute("data-sitekey"),theme:document.documentElement.classList.contains("dark")?"dark":"light"});});};' +
      'document.addEventListener("DOMContentLoaded",window.__mingyangRenderRecaptcha);</script>' +
      `<script src="https://${esc(config.recaptcha.apiHost)}/recaptcha/api.js?onload=__mingyangRenderRecaptcha&render=explicit" async defer></script>`
    : '';
  // 有人机验证挂件的页面都装守卫（Turnstile 与 reCAPTCHA 共用一套）。
  const guardMax = (withTurnstile && config.hcaptcha.live) ? 200 : 40; // 回退时要给用户留足做 hCaptcha 图片题的时间（200×300ms=60s）
  const rg = ((withTurnstile && (config.turnstile.enabled || config.hcaptcha.live)) || (withRecaptcha && config.recaptcha.enabled))
    ? '<script>' + CAPTCHA_GUARD_SCRIPT.replace('__CAPTCHA_GUARD_MAX__', String(guardMax)) + '</script>'
    : '';
  // Turnstile 失败时降级到 hCaptcha（仅配置了 hCaptcha 的页面）。
  const hcf = (withTurnstile && config.hcaptcha.live)
    ? '<script>' + CAPTCHA_FALLBACK_SCRIPT + '</script>'
    : '';
  // 注册等留存个人信息的页面：未提交成功就离开时清空表单，避免留在浏览器里被他人看到。
  const priv = withFormPrivacy ? '<script>' + FORM_PRIVACY_SCRIPT + '</script>' : '';
  const fit = ((withTurnstile && config.hcaptcha.live) || (withRecaptcha && config.recaptcha.enabled))
    ? '<script>' + CAPTCHA_FIT_SCRIPT + '</script>'
    : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)} · 明旸信息</title>
<link rel="icon" href="/img/logo-icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/css/style.css?v=${ASSET_VER}">
${ts}
${rc}
</head>
<body>
<script>${NO_FLASH_SCRIPT}</script>
<div class="grain" aria-hidden="true"></div>
<div class="bg-grid" aria-hidden="true"></div>
<div class="ambient" aria-hidden="true"></div>
<header class="site-head rise">
  <a class="brand" href="/" aria-label="明旸信息首页">
    <img src="/img/logo-icon.svg" alt="" width="36" height="30">
    <span class="brand-text">
      <span class="brand-name">明旸信息</span>
      <span class="brand-mono">MINGYANGINFO</span>
    </span>
  </a>
  <button type="button" class="theme-btn" aria-label="切换亮暗主题">
    <svg class="icon-sun" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.5 1.5M17.2 17.2l1.5 1.5M18.7 5.3l-1.5 1.5M6.8 17.2l-1.5 1.5"/></svg>
    <svg class="icon-moon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.2A8.3 8.3 0 1 1 9.8 3.5a6.8 6.8 0 0 0 10.7 10.7Z"/></svg>
  </button>
</header>
<main class="auth-wrap">
${content}
</main>
<footer class="site-foot">© 2026 西安明旸信息技术有限公司 · XI'AN MINGYANG INFORMATION TECHNOLOGY CO., LTD.<br><a class="beian-link" href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">陕ICP备2026028201号</a></footer>
${rg}
${hcf}
${fit}
${priv}
<script>${SUBMIT_GUARD_SCRIPT}</script>
<script>(function(){document.querySelectorAll("[data-autodismiss]").forEach(function(el){var ms=parseInt(el.getAttribute("data-autodismiss"),10)||8000;setTimeout(function(){el.classList.add("is-dismissing");setTimeout(function(){if(el.parentNode)el.parentNode.removeChild(el);},450);},ms);});})();</script>
<script src="/js/theme.js" defer></script>
</body>
</html>`;
}

function errorBox(msg) {
  if (!msg) return '';
  // 所有提示/错误框统一 8 秒后自动消失，不一直占着表单上方
  return `<p class="form-error" role="alert" data-autodismiss="8000">${esc(msg)}</p>`;
}

function noticeBox(msg) {
  if (!msg) return '';
  return `<p class="form-notice" role="status" data-autodismiss="8000">${esc(msg)}</p>`;
}

// 弹出式错误提示（toast）：固定在页面顶部居中，弹入后数秒自动消失，可手动关闭。
function toastBox(msg) {
  if (!msg) return '';
  return `
<div class="toast-wrap" aria-live="assertive">
  <div class="toast" role="alert">
    <svg class="toast-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5"/><path d="M12 16.5h.01"/></svg>
    <span class="toast-msg">${esc(msg)}</span>
    <button type="button" class="toast-close" aria-label="关闭提示">&times;</button>
  </div>
</div>
<script>(function(){
  var w=document.querySelector('.toast-wrap');if(!w)return;
  requestAnimationFrame(function(){requestAnimationFrame(function(){w.classList.add('show')})});
  function hide(){w.classList.remove('show');w.classList.add('hide');setTimeout(function(){w.remove()},320)}
  var t=setTimeout(hide,4000);
  var c=w.querySelector('.toast-close');if(c)c.addEventListener('click',function(){clearTimeout(t);hide()});
})();</script>`;
}

// 开发/测试环境回显验证码（生产环境为空，验证码只走邮件/短信）。
function devCodeBox(code) {
  if (!code) return '';
  return `<p class="form-notice" role="status">开发模式验证码：<span class="code-echo">${esc(code)}</span>（生产环境将通过邮件 / 短信发送）</p>`;
}

function loginPage({ csrf, error, notice, username = '', toast = '' }) {
  return layout({
    title: '登录',
    withTurnstile: true,
    content: `
<section class="form-card rise rise-2">
  <h1 class="form-title">登录<span class="latin-accent"> Sign in</span></h1>
  <p class="form-sub">使用你的明旸信息账号继续，登录需通过二次验证。</p>
  ${noticeBox(notice)}
  ${errorBox(error)}
  <form method="post" action="/login">
    <input type="hidden" name="_csrf" value="${esc(csrf)}">
    <div class="field">
      <label for="username">用户名</label>
      <input id="username" name="username" type="text" value="${esc(username)}" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="24" required autofocus>
    </div>
    <div class="field">
      <label for="password">密码</label>
      <input id="password" name="password" type="password" autocomplete="current-password" maxlength="72" required>
    </div>
    ${turnstileBox('login')}
    <button class="btn btn-primary btn-block" type="submit">继续</button>
  </form>
  <div class="form-foot-split">
    <p class="form-foot">还没有账号？<a class="link-slide" href="/register">注册一个</a></p>
    <p class="form-foot"><a class="link-slide" href="/forgot-password">忘记密码？</a></p>
  </div>
</section>${toastBox(toast)}`,
  });
}

// 二次验证页（登录第二步）：按会话记录的 mfa_method 渲染对应凭证输入。
// totp → 6 位动态口令（手机丢失时可用恢复码）；email/phone → 6 位验证码（可重发）。

// 发码 + 填码同页：上方过 reCAPTCHA 发码，下方直接填码提交，不再拆两个页面来回跳。
// 发码表单带人机验证（消耗邮件/短信资源），填码表单不带；重发就是再点一次发送。
function codeEntryForms({ csrf, sendAction, verifyAction, verifyLabel, codeSent = false }) {
  // 三段式（用户 2026-12-17 指定）：上方验证码框、中间人机验证框、下面确定框。
  // 发码仍须人机验证（防刷邮件/短信），填码确认不验。两个 form 用
  // display:contents 摊平到 .code-entry 的 flex 排序里；「获取验证码」按钮
  // 放在验证码框同行，用 form 属性关联到发码 form。已发码后人机验证 token
  // 已被消费、刷新后是未勾选的新框——这是为重新发送准备的，填码确认
  // 不需要再勾它，提示文案里写明，避免看起来像验证状态消失。
  return `
  <div class="code-entry">
    <form method="post" action="${esc(verifyAction)}" class="code-verify-form">
      <input type="hidden" name="_csrf" value="${esc(csrf)}">
      <div class="field code-field">
        <div class="code-row">
          <input id="code" name="code" class="otp-input" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required${codeSent ? ' autofocus' : ''}>
          <button class="btn btn-ghost btn-send-code" type="submit" form="code-send-form">${codeSent ? '重新发送' : '获取验证码'}</button>
        </div>
        <p class="hint" id="code-hint">${codeSent ? '验证码 10 分钟内有效，填好后直接点下方确认，不需要再做人机验证' : '先完成下方人机验证，再点「获取验证码」'}</p>
        <p class="form-notice" id="code-sent-notice" role="status" hidden>验证码已发送，填好后直接点下方确认，不需要再做人机验证。</p>
      </div>
      <button class="btn btn-primary btn-block code-confirm" type="submit">${esc(verifyLabel)}</button>
    </form>
    <form method="post" action="${esc(sendAction)}" class="code-send-form" id="code-send-form"${codeSent ? ' data-code-sent="1"' : ''}>
      <input type="hidden" name="_csrf" value="${esc(csrf)}">
      ${recaptchaBox()}
    </form>
  </div>
  <script>(function(){
  var form=document.getElementById("code-send-form");if(!form)return;
  var btn=document.querySelector("button[form=code-send-form]");
  var wrap=form.querySelector(".recaptcha-wrap");
  var notice=document.getElementById("code-sent-notice");
  var hint=document.getElementById("code-hint");
  var code=document.getElementById("code");
  function hideCaptcha(){if(wrap)wrap.style.display="none";}
  function showCaptcha(){if(wrap)wrap.style.display="";try{if(window.grecaptcha)grecaptcha.reset();}catch(e){}}
  if(form.getAttribute("data-code-sent"))hideCaptcha();
  form.addEventListener("submit",function(e){
    e.preventDefault();
    if(wrap&&wrap.style.display==="none"){showCaptcha();if(btn)btn.textContent="发送验证码";if(hint)hint.textContent="完成人机验证后，再点「发送验证码」";return;}
    if(btn){btn.disabled=true;btn.setAttribute("aria-busy","true");}
    fetch(form.action,{method:"POST",headers:{"Accept":"application/json"},body:new URLSearchParams(new FormData(form)),credentials:"same-origin"})
    .then(function(r){return r.json().catch(function(){return{ok:false};});})
    .then(function(d){
      if(btn)btn.removeAttribute("aria-busy");
      if(!d||!d.ok){if(btn)btn.disabled=false;showCaptcha();if(hint)hint.textContent="发送失败，请完成人机验证后重试";return;}
      hideCaptcha();
      if(notice){notice.hidden=false;setTimeout(function(){notice.classList.add("is-dismissing");setTimeout(function(){notice.hidden=true;notice.classList.remove("is-dismissing");},450);},8000);}
      if(hint)hint.textContent="验证码 10 分钟内有效，填好后直接点下方确认，不需要再做人机验证";
      if(code)code.focus();
      var left=60;
      if(btn){btn.disabled=true;btn.textContent="重新发送（"+left+"s）";
        var t=setInterval(function(){left--;if(left<=0){clearInterval(t);btn.disabled=false;btn.textContent="重新发送";}else btn.textContent="重新发送（"+left+"s）";},1000);}
    })
    .catch(function(){if(btn){btn.disabled=false;btn.removeAttribute("aria-busy");}if(hint)hint.textContent="发送失败，网络可能不稳定，请重试";});
  });
  })();</script>`;
}

function twofaPage({ csrf, error, notice, devCode, username, method = 'totp', target = '', codeSent = false }) {
  if (method === 'totp') {
    return layout({
      title: '动态口令',
      content: `
<section class="form-card rise rise-2">
  <p class="kicker">TWO-FACTOR / 02</p>
  <h1 class="form-title">动态口令<span class="latin-accent"> 2FA</span></h1>
  <p class="form-sub">打开验证器 App（Google Authenticator、Aegis 等），输入当前 6 位动态口令。</p>
  ${errorBox(error)}
  <form method="post" action="/2fa">
    <input type="hidden" name="_csrf" value="${esc(csrf)}">
    <div class="field">
      <label for="totp">动态口令或恢复码</label>
      <input id="totp" name="totp" class="otp-input" type="text" autocomplete="one-time-code" maxlength="18" required autofocus>
      <p class="hint">验证器 App 的 6 位口令；手机丢失时可用恢复码（xxxx-xxxx）</p>
    </div>
    <button class="btn btn-primary btn-block" type="submit">验证并登录</button>
  </form>
  <p class="form-foot">账号：${esc(username)} · <a class="link-slide" href="/logout">使用其他账号</a></p>
</section>`,
    });
  }

  const isEmail = method === 'email';
  const title = isEmail ? '邮箱验证' : '手机验证';
  return layout({
    title,
    withRecaptcha: true,
    content: `
<section class="form-card rise rise-2">
  <h1 class="form-title">${title}<span class="latin-accent"> ${isEmail ? 'Email' : 'SMS'}</span></h1>
  <p class="form-sub">验证码将发送至 ${esc(target)}，发送后在下方输入即可。</p>
  ${noticeBox(notice)}
  ${devCodeBox(devCode)}
  ${errorBox(error)}
  ${codeEntryForms({ csrf, sendAction: '/2fa/send', verifyAction: '/2fa', verifyLabel: '验证并登录', codeSent })}
  <p class="form-foot">账号：${esc(username)} · <a class="link-slide" href="/logout">使用其他账号</a></p>
</section>`,
  });
}

function registerPage({ csrf, error, username = '', email = '', phone = '' }) {
  return layout({
    title: '注册',
    withTurnstile: true,
    withFormPrivacy: true,
    content: `
<section class="form-card rise rise-2">
  <p class="kicker">CREATE ACCOUNT</p>
  <h1 class="form-title">注册<span class="latin-accent"> Sign up</span></h1>
  <p class="form-sub">创建明旸信息账号。注册完成后，请任选一种方式完成二次验证：动态令牌（TOTP）、邮箱验证或手机验证。</p>
  <p class="hint" id="privacy-note">未完成的注册不会被保留：离开本页或 10 分钟未操作，已填内容将自动清空。</p>
  ${errorBox(error)}
  <form method="post" action="/register" data-private autocomplete="off">
    <input type="hidden" name="_csrf" value="${esc(csrf)}">
    <div class="field">
      <label for="username">用户名</label>
      <input id="username" name="username" type="text" value="${esc(username)}" autocomplete="username" autocapitalize="none" spellcheck="false" minlength="3" maxlength="24" pattern="[A-Za-z0-9_]+" required autofocus>
      <p class="hint">3–24 位，仅限字母、数字与下划线</p>
    </div>
    <div class="field">
      <label for="email">邮箱</label>
      <input id="email" name="email" type="email" value="${esc(email)}" autocomplete="email" maxlength="254" required>
    </div>
    <div class="field">
      <label for="phone">手机号码</label>
      <input id="phone" name="phone" type="tel" value="${esc(phone)}" autocomplete="tel" inputmode="numeric" pattern="1[3-9][0-9]{9}" maxlength="11" required>
      <p class="hint">11 位中国大陆手机号</p>
    </div>
    <div class="field">
      <label for="password">密码</label>
      <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" maxlength="72" required>
      <p class="hint">至少 8 位；建议字母、数字与符号组合</p>
    </div>
    <div class="field">
      <label for="password2">确认密码</label>
      <input id="password2" name="password2" type="password" autocomplete="new-password" minlength="8" maxlength="72" required>
    </div>
    ${turnstileBox('register')}
    <button class="btn btn-primary btn-block" type="submit">创建账号</button>
  </form>
  <p class="form-foot">已有账号？<a class="link-slide" href="/">直接登录</a></p>
</section>`,
  });
}

function setup2faPage({ csrf, error, qrDataUrl, secret, recoveryCodes, username }) {
  return layout({
    title: '绑定动态令牌',
    content: `
<section class="form-card rise rise-2 form-card-wide">
  <p class="kicker">SETUP 2FA / REQUIRED</p>
  <h1 class="form-title">绑定动态令牌<span class="latin-accent"> TOTP</span></h1>
  <p class="form-sub">使用验证器 App 扫描下方二维码（或手动录入密钥），随后输入当前 6 位口令完成绑定。绑定后登录需要动态口令。</p>
  ${errorBox(error)}
  <div class="qr-panel rise rise-3">
    <img class="qr" src="${qrDataUrl}" alt="TOTP 二维码" width="176" height="176">
    <div class="qr-meta">
      <p class="field-label">账户</p>
      <p class="secret-text">明旸信息:${esc(username)}</p>
      <p class="field-label">密钥（手动录入）</p>
      <p class="secret-text">${esc(secret)}</p>
      <p class="hint">算法 SHA1 · 6 位 · 30 秒</p>
    </div>
  </div>
  <div class="recovery rise rise-4">
    <p class="field-label">恢复码（仅显示一次，请妥善保存）</p>
    <div class="recovery-codes">
      ${recoveryCodes.map((c) => `<span>${esc(c)}</span>`).join('')}
    </div>
  </div>
  <form method="post" action="/setup-2fa/totp" class="rise rise-5">
    <input type="hidden" name="_csrf" value="${esc(csrf)}">
    <div class="field">
      <label for="totp">输入当前 6 位口令以确认绑定</label>
      <input id="totp" name="totp" class="otp-input" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9\\s]*" maxlength="7" required>
    </div>
    <button class="btn btn-primary btn-block" type="submit">确认绑定</button>
  </form>
  <p class="form-foot">不想用验证器 App？<a class="link-slide" href="/setup-2fa">改用其他方式</a></p>
</section>`,
  });
}

// 首次绑定二次验证的方式选择页（TOTP / 邮箱 / 手机 三选一）。
function setupChoosePage({ username, email, phone, emailEnabled, phoneEnabled, error, notice }) {
  const choice = (href, title, desc, enabled) =>
    enabled
      ? `<a class="method-choice" href="${esc(href)}">
          <span class="m-title">${esc(title)}</span>
          <span class="m-desc">${esc(desc)}</span>
          <span class="m-go">选择 →</span>
        </a>`
      : `<div class="method-choice is-disabled">
          <span class="m-title">${esc(title)}</span>
          <span class="m-desc">${esc(desc)}</span>
          <span class="m-go">暂不可用</span>
        </div>`;
  const emailDesc = emailEnabled
    ? `验证码发送到 ${email}。`
    : `服务商未配置，暂不可用（需发送到 ${email}）。`;
  // 短信通道暂未对外开放：前端恒定为「暂不可用」，不展示入口。
  // 后端 SMS 发送 / 绑定 / 校验代码完整保留，待短信签名与模板审批通过、
  // 并在 /etc/loginapp.env 填入 SdkAppId、签名、模板 ID 后，
  // 把 SMS_FRONTEND_DISABLED 改回 false 即可恢复入口。
  const SMS_FRONTEND_DISABLED = true;
  const phoneChoiceEnabled = SMS_FRONTEND_DISABLED ? false : phoneEnabled;
  const phoneDesc = SMS_FRONTEND_DISABLED
    ? '短信通道暂未开放，敬请期待。'
    : phoneEnabled
      ? `验证码发送到 ${phone}。`
      : `服务商未配置，暂不可用（需发送到 ${phone}）。`;
  return layout({
    title: '开启二次验证',
    content: `
<section class="form-card rise rise-2 form-card-wide">
  <p class="kicker">SETUP 2FA / CHOOSE</p>
  <h1 class="form-title">开启二次验证<span class="latin-accent"> MFA</span></h1>
  <p class="form-sub">请任选一种方式完成绑定。绑定后每次登录都需用该方式验证，以保护账号安全。</p>
  ${noticeBox(notice)}
  ${errorBox(error)}
  <div class="method-choices rise rise-3">
    ${choice('/setup-2fa/totp', '动态令牌（TOTP）', '用 Google Authenticator、Aegis 等验证器 App 生成 6 位口令，离线可用、最省心。', true)}
    ${choice('/setup-2fa/email', '邮箱验证', emailDesc, emailEnabled)}
    ${choice('/setup-2fa/phone', '手机验证', phoneDesc, phoneChoiceEnabled)}
  </div>
  <p class="form-foot">账号：${esc(username)} · <a class="link-slide" href="/logout">使用其他账号</a></p>
</section>`,
  });
}

// 邮箱 / 手机首次绑定页：输入发往该账号的一次性验证码完成绑定。
function setupCodePage({ csrf, method, target, error, notice, devCode, username, codeSent = false }) {
  const isEmail = method === 'email';
  const title = isEmail ? '邮箱验证' : '手机验证';
  return layout({
    title,
    withRecaptcha: true,
    content: `
<section class="form-card rise rise-2">
  <p class="kicker">SETUP 2FA / ${isEmail ? 'EMAIL' : 'PHONE'}</p>
  <h1 class="form-title">${title}<span class="latin-accent"> ${isEmail ? 'Email' : 'SMS'}</span></h1>
  <p class="form-sub">验证码将发送至 ${esc(target)}，发送后在下方输入即完成绑定。</p>
  ${noticeBox(notice)}
  ${devCodeBox(devCode)}
  ${errorBox(error)}
  ${codeEntryForms({ csrf, sendAction: `/setup-2fa/${method}/send`, verifyAction: `/setup-2fa/${method}`, verifyLabel: '确认绑定', codeSent })}
  <p class="form-foot">账号：${esc(username)} · <a class="link-slide" href="/setup-2fa">改用其他方式</a></p>
</section>`,
  });
}

// 账号设置（用户中心）：头像上传 / 更换 / 删除 + 账号信息概览。
// 头像为上传后裁剪的 256×256 WebP；无头像时渲染用户名首字母占位，不依赖外部头像服务。
function accountPage({
  csrf,
  username = '',
  avatarUrl = '',
  initial = '?',
  emailMasked = '',
  phoneMasked = '',
  mfaLabel = '未绑定',
  lastLogin = '',
  joined = '',
  avatarUpdated = '',
  error = '',
  notice = '',
  homeHref = '/',
  avatarEnabled = true,
}) {
  const imgTag = avatarUrl
    ? `<img class="avatar-img" id="avatarImg" src="${esc(avatarUrl)}" alt="当前头像" width="96" height="96">`
    : `<img class="avatar-img" id="avatarImg" alt="" width="96" height="96" hidden>`;
  const previewScript =
    "(function(){var i=document.getElementById('avatarInput'),img=document.getElementById('avatarImg'),ini=document.getElementById('avatarInitial'),n=document.getElementById('fileName'),f=document.getElementById('avatarForm'),b=f&&f.querySelector('button[type=submit]'),u=null;" +
    "if(!i)return;" +
    "f.addEventListener('submit',function(){if(b){b.disabled=true;b.textContent='上传中…';}});" +
    "i.addEventListener('change',function(){var file=i.files&&i.files[0];if(!file)return;" +
    "if(n)n.textContent=file.name;" +
    "if(!/^image\\//.test(file.type||'')){if(n)n.textContent=file.name+'（不是图片）';return;}" +
    "if(u)URL.revokeObjectURL(u);u=URL.createObjectURL(file);" +
    "if(img){img.hidden=false;img.src=u;}if(ini){ini.hidden=true;}});" +
    '})();';

  const uploadBlock = avatarEnabled
    ? `<form id="avatarForm" method="post" action="/account/avatar" enctype="multipart/form-data" data-no-guard>
        <input type="hidden" name="_csrf" value="${esc(csrf)}">
        <div class="avatar-file">
          <input id="avatarInput" name="avatar" type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/avif" class="visually-hidden">
          <label class="btn btn-ghost btn-sm" for="avatarInput">选择图片</label>
          <span class="file-name" id="fileName">未选择文件</span>
        </div>
        <button class="btn btn-primary btn-block" type="submit">上传头像</button>
      </form>
      <p class="hint">支持 JPG / PNG / WebP / GIF / AVIF，最大 5MB。上传后自动居中裁剪为 256 × 256 并压缩。</p>`
    : `<p class="form-notice" role="status">头像上传暂未开通（存储服务未配置），请联系管理员。</p>`;

  const removeBlock =
    avatarEnabled && avatarUrl
      ? `<form method="post" action="/account/avatar/delete" class="resend-form" data-no-guard>
          <input type="hidden" name="_csrf" value="${esc(csrf)}">
          <button class="btn-link" type="submit">移除当前头像</button>
        </form>`
      : '';

  const row = (label, value) =>
    `<p><span class="meta-label">${esc(label)}</span><span class="meta-value">${esc(value || '—')}</span></p>`;

  return layout({
    title: '账号设置',
    content: `
<section class="form-card rise rise-2 form-card-wide">
  <p class="kicker">ACCOUNT / PROFILE</p>
  <h1 class="form-title">账号设置<span class="latin-accent"> Account</span></h1>
  <p class="form-sub">管理你的头像与账号信息。头像会同步到学桥等已接入明旸账号的应用。</p>
  ${noticeBox(notice)}
  ${errorBox(error)}
  <div class="avatar-block rise rise-3">
    <div class="avatar-preview">
      <span class="avatar-initial" id="avatarInitial"${avatarUrl ? ' hidden' : ''}>${esc(initial)}</span>
      ${imgTag}
    </div>
    <div class="avatar-side">
      <p class="field-label">头像</p>
      ${uploadBlock}
      ${removeBlock}
    </div>
  </div>
  <div class="meta-rows rise rise-4">
    ${row('用户名', username)}
    ${row('邮箱', emailMasked)}
    ${row('手机', phoneMasked)}
    ${row('二次验证', mfaLabel)}
    ${row('头像更新', avatarUpdated)}
    ${row('上次登录', lastLogin)}
    ${row('账号创建', joined)}
  </div>
  <div class="dash-actions rise rise-5">
    <a class="btn btn-ghost" href="${esc(homeHref)}">返回应用</a>
    <form method="post" action="/logout">
      <input type="hidden" name="_csrf" value="${esc(csrf)}">
      <button class="btn btn-ghost" type="submit">退出登录</button>
    </form>
  </div>
</section>
<script>${previewScript}</script>`,
  });
}

// 登录成功中转页：不再静默 302 跨域跳转（连接挂住时用户只能对着转圈干等）。
// 页面明确告诉用户已成功、正在去哪，300 毫秒后自动跳转（停留越短越好），手动按钮兜底；
// 8 秒还没走成则提示网络较慢。账号设置入口也在这一页，不再被自动跳转吞掉。
function successPage({ username = '', target, targetLabel = '学桥' }) {
  const script =
    '(function(){var t=' + JSON.stringify(target) + ';' +
    'setTimeout(function(){location.href=t;},300);' +
    'setTimeout(function(){var h=document.getElementById("jump-slow-hint");if(h)h.hidden=false;},8000);})();';
  return layout({
    title: '登录成功',
    content: `
<section class="form-card rise rise-2">
  <h1 class="form-title">登录成功<span class="latin-accent"> Welcome</span></h1>
  <p class="form-sub">${esc(username ? username + '，' : '')}正在前往${esc(targetLabel)}…</p>
  <div class="jump-progress" aria-hidden="true"><span></span></div>
  <p class="form-notice" id="jump-slow-hint" role="status" hidden>网络较慢，还没跳转成功。可以点下面按钮重试，或检查网络后刷新。</p>
  <a class="btn btn-primary btn-block" href="${esc(target)}">立即进入${esc(targetLabel)}</a>
  <p class="form-alt"><a class="link-slide" href="/account">账号设置</a></p>
</section>
<script>${script}</script>`,
  });
}

function messagePage({ title, kicker, message, backHref = '/', backText = '返回登录' }) {
  return layout({
    title,
    content: `
<section class="form-card rise rise-2">
  <p class="kicker">${esc(kicker)}</p>
  <h1 class="form-title">${esc(title)}</h1>
  <p class="form-sub">${esc(message)}</p>
  <a class="btn btn-primary btn-block" href="${esc(backHref)}">${esc(backText)}</a>
</section>`,
  });
}

// 忘记密码 · 第一步：输入账号标识（用户名或邮箱），过 Turnstile 防滥用。
function forgotPasswordPage({ csrf, error, notice, account = '' }) {
  return layout({
    title: '忘记密码',
    withTurnstile: true,
    content: `
<section class="form-card rise rise-2">
  <p class="kicker">FORGOT PASSWORD</p>
  <h1 class="form-title">忘记密码<span class="latin-accent"> Reset</span></h1>
  <p class="form-sub">输入你的用户名或注册邮箱，我们会向该账号关联的邮箱发送一封重置密码邮件。</p>
  ${noticeBox(notice)}
  ${errorBox(error)}
  <form method="post" action="/forgot-password">
    <input type="hidden" name="_csrf" value="${esc(csrf)}">
    <div class="field">
      <label for="account">用户名或邮箱</label>
      <input id="account" name="account" type="text" value="${esc(account)}" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="254" required autofocus>
      <p class="hint">将用于查找你的账号</p>
    </div>
    ${turnstileBox('forgot')}
    <button class="btn btn-primary btn-block" type="submit">发送重置验证码</button>
  </form>
  <p class="form-foot">想起来了？<a class="link-slide" href="/">返回登录</a></p>
</section>`,
  });
}

// 忘记密码 · 第二步：输入发送至邮箱的 6 位验证码（发码前须过 reCAPTCHA）。
function forgotCodePage({ csrf, error, notice, devCode, target = '', username = '', codeSent = false }) {
  return layout({
    title: '重置密码',
    withRecaptcha: true,
    content: `
<section class="form-card rise rise-2">
  <p class="kicker">RESET PASSWORD / EMAIL</p>
  <h1 class="form-title">重置密码<span class="latin-accent"> Email</span></h1>
  <p class="form-sub">验证码将发送至 ${esc(target)}，发送后在下方输入以继续重置密码。</p>
  ${noticeBox(notice)}
  ${devCodeBox(devCode)}
  ${errorBox(error)}
  ${codeEntryForms({ csrf, sendAction: '/forgot-password/send', verifyAction: '/forgot-password/code', verifyLabel: '验证并继续', codeSent })}
  <p class="form-foot">账号：${esc(username)} · <a class="link-slide" href="/forgot-password?restart=1">换个账号</a></p>
</section>`,
  });
}

// 忘记密码 · 第三步：设置新密码（两次输入）。
function resetPasswordPage({ csrf, error, notice }) {
  return layout({
    title: '设置新密码',
    content: `
<section class="form-card rise rise-2">
  <p class="kicker">RESET PASSWORD / NEW</p>
  <h1 class="form-title">设置新密码<span class="latin-accent"> New</span></h1>
  <p class="form-sub">请输入你的新密码。设置成功后，该账号在其他设备上的登录会话将自动失效，需重新登录。</p>
  ${noticeBox(notice)}
  ${errorBox(error)}
  <form method="post" action="/forgot-password/reset">
    <input type="hidden" name="_csrf" value="${esc(csrf)}">
    <div class="field">
      <label for="password">新密码</label>
      <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" maxlength="72" required>
      <p class="hint">至少 8 位；建议字母、数字与符号组合</p>
    </div>
    <div class="field">
      <label for="password2">确认新密码</label>
      <input id="password2" name="password2" type="password" autocomplete="new-password" minlength="8" maxlength="72" required>
    </div>
    <button class="btn btn-primary btn-block" type="submit">重置密码</button>
  </form>
  <p class="form-foot"><a class="link-slide" href="/forgot-password?restart=1">换个账号 / 重新开始</a></p>
</section>`,
  });
}

// 管理员重置后强制改密页（首次登录走此页，改完才放行）。
function changePasswordPage({ csrf, error, notice }) {
  return layout({
    title: '修改密码',
    content: `
<section class="form-card rise rise-2">
  <p class="kicker">SECURITY / CHANGE PASSWORD</p>
  <h1 class="form-title">请设置新密码<span class="latin-accent"> New password</span></h1>
  <p class="form-sub">你的密码已被管理员重置，为保障账号安全，请先设置一个新密码再继续使用。</p>
  ${noticeBox(notice)}
  ${errorBox(error)}
  <form method="post" action="/change-password">
    <input type="hidden" name="_csrf" value="${esc(csrf)}">
    <div class="field">
      <label for="password">新密码</label>
      <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" maxlength="72" required>
      <p class="hint">至少 8 位；建议字母、数字与符号组合</p>
    </div>
    <div class="field">
      <label for="password2">确认新密码</label>
      <input id="password2" name="password2" type="password" autocomplete="new-password" minlength="8" maxlength="72" required>
    </div>
    <button class="btn btn-primary btn-block" type="submit">确认修改</button>
  </form>
  <p class="form-foot"><a class="link-slide" href="/logout">使用其他账号</a></p>
</section>`,
  });
}


module.exports = {
  esc,
  loginPage,
  forgotPasswordPage,
  forgotCodePage,
  resetPasswordPage,
  changePasswordPage,
  twofaPage,
  registerPage,
  setup2faPage,
  setupChoosePage,
  setupCodePage,
  accountPage,
  successPage,
  messagePage,
};
