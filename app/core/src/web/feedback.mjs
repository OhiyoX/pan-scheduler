import { escapeHtml } from "./views/escape.mjs";
import { icon } from "./views/ui.mjs";
import { warn } from "../util/log.mjs";

// One table of "what to say after an operation", shared by the routes that
// redirect and the pages that render the result. Every mutating POST ends in a
// 303 to the same page with `?done=<code>`; the page looks the code up here.
//
// Before this, /subscriptions, /tokens, /accounts and /settings redirected with
// no marker at all, so a delete looked exactly like a page that had simply
// reloaded -- the operator could not tell whether anything happened.
export const FEEDBACK = {
  // subscriptions
  "sub.create": ["已创建订阅，可按计划等待首次运行。", "ok"],
  "sub.update": ["已保存订阅设置。", "ok"],
  "sub.delete": ["已删除订阅；已转存的文件不受影响。", "ok"],
  "sub.pause": ["已暂停该订阅，不再按计划运行。", "ok"],
  "sub.resume": ["已启用该订阅，会按计划继续运行。", "ok"],
  "sub.run": ["已开始一次手动运行，进度见「运行」。", "ok"],
  "sub.preview": ["已读取分享内容，可在「文件」里查看条目。", "ok"],
  "sub.native.on": ["已开启原生订阅同步。", "ok"],
  "sub.native.off": ["已关闭原生订阅同步。", "ok"],
  // tokens
  "token.grants": ["已保存令牌授权。", "ok"],
  "token.revoke": ["已吊销令牌，使用它的调用会立刻被拒绝。", "ok"],
  // users / oauth / security / sessions (admin)
  "user.create": ["已创建用户；可以把用户名与初始密码交给对方。", "ok"],
  "user.update": ["已保存用户设置；下一次 MCP 调用按新设置判定。", "ok"],
  "user.password_reset": ["已重置密码；该用户的会话与 OAuth 令牌已失效。", "ok"],
  "user.disable": ["已停用账号；会话与令牌已失效。", "ok"],
  "user.enable": ["已启用账号，可以重新登录。", "ok"],
  "user.delete": ["已删除账号；会话与令牌已吊销，网盘账号未受影响。", "ok"],
  "oauth.client.update": ["已保存客户端工具与时间窗上限。", "ok"],
  "oauth.tokens.revoke": ["已撤销该客户端的全部令牌。", "ok"],
  "oauth.client.delete": ["已删除应用；它的令牌已全部失效。", "ok"],
  "oauth.token.grants": ["已保存令牌级工具权限与时间窗。", "ok"],
  "admin.password": ["管理员密码已更新；管理员 OAuth 令牌已吊销。", "ok"],
  "session.revoke": ["已吊销所选会话。", "ok"],
  // accounts
  "account.create": ["已添加账号。", "ok"],
  "account.update": ["已保存账号设置。", "ok"],
  "account.delete": ["已删除账号；由它派生的订阅需要重新指定账号。", "ok"],
  "account.relogin": ["已更新登录凭据。", "ok"],
  // files (kept as they were, now routed through the same table)
  mkdir: ["已创建目录。", "ok"],
  rename: ["已重命名或移动。", "ok"],
  copy: ["已复制。", "ok"],
  remove: ["已删除所选项目（送入网盘回收站）。", "ok"],
  purge: ["已彻底删除所选项目。", "ok"],
  restore: ["已恢复所选项目。", "ok"],
  share: ["已创建分享，可在分享页查看链接与提取码。", "ok"],
  "share.cancel": ["已取消分享。", "ok"],
  download: ["已加入下载队列，可在下载页查看进度。", "ok"],
  "items.transfer": ["所选条目已转存到订阅的目标目录。", "ok"],
  "items.saved": ["所选条目之前已经转存过，无需重复。", "info"],
  "items.download": ["所选条目已加入下载队列。", "ok"],
  // search
  "search.sweep": ["已跑完一轮扫描：索引与查询记录都更新了。", "ok"],
  // placement: 建议是机器算的，采纳才是决定
  "placement.suggest": ["已重算归位建议（只更新建议，不改变文件的落点）。", "ok"],
  "placement.apply": ["已采纳所选目录；下一次运行按这些目录转存。", "ok"],
  upload: ["文件已上传完成。", "ok"],
  // webdav: the password itself is never in a feedback code, only in the
  // response that created or rotated it.
  "webdav.revoked": ["已吊销该 WebDAV 凭据；旧密码立即失效，其它凭据不受影响。", "ok"],
  // downloads / relays
  retry: ["已重新排队；下一轮会重新取出该任务。", "ok"],
  cancel: ["已取消该任务。", "ok"],
};

export function withDone(path, code) {
  const url = new URL(path, "http://hub.invalid");
  url.searchParams.set("done", code);
  return `${url.pathname}${url.search}`;
}

// A code that is not in the table is a bug, not a wording problem: say something
// neutral, and leave a trace so it gets noticed instead of shipping silently.
export function feedbackFor(params) {
  const code = String(params?.get?.("done") ?? "");
  if (!code) return null;
  const entry = FEEDBACK[code];
  if (!entry) {
    warn("web.feedback_unknown", { code: code.slice(0, 40) });
    return { code, message: "操作已完成。", tone: "ok" };
  }
  return { code, message: entry[0], tone: entry[1] };
}

// role="status" so a screen reader announces the result of the POST it just
// submitted; the ✕ is client-enhanced (the page works without it).
export function feedbackBanner(params) {
  const feedback = feedbackFor(params);
  if (!feedback) return "";
  const tone = feedback.tone === "ok" ? "" : ` ${feedback.tone}`;
  // info is neither a success check nor a failure triangle: the CSS gives
  // .banner.info the accent surface, and the icon says the same thing.
  const glyph = feedback.tone === "ok" ? "checkc" : feedback.tone === "info" ? "info" : "alert";
  return `<div class="banner${tone}" role="status" data-done="${escapeHtml(feedback.code)}">${icon(glyph)}<div>${escapeHtml(feedback.message)}</div><button class="ibtn" type="button" data-done-dismiss aria-label="关闭提示">${icon("x")}</button></div>`;
}
