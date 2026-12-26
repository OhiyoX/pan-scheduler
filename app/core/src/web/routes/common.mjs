import { verifyCsrf } from "../auth.mjs";
import { layout } from "../views/layout.mjs";

const HTML_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

export function sendHtml(res, status, body) {
  res.writeHead(status, HTML_HEADERS);
  res.end(body);
}

// Send the page up to `marker`, then the rest when it is ready. The browser paints
// the shell immediately; nginx must not buffer the first chunk.
export function startHtmlStream(res, html, marker) {
  const at = html.indexOf(marker);
  // A test double may only implement writeHead/end; fall back to a whole page.
  if (at < 0 || typeof res.write !== "function") return false;
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();
  res.write(html.slice(0, at + marker.length));
  return true;
}

export function finishHtmlStream(res, html, marker) {
  const at = html.indexOf(marker);
  res.end(at < 0 ? html : html.slice(at + marker.length));
}

export function sendJson(res, status, body) {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

export function redirect(res, location, status = 302) {
  res.writeHead(status, { location });
  res.end();
}

export function formValue(form, name) {
  return String(form.get(name) ?? "").trim();
}

export function pathId(pathname, segment = 2) {
  const parts = pathname.split("/");
  const id = Number(parts[segment]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function forbiddenPage({ csrf }) {
  return layout({
    title: "提交被拒绝",
    csrf,
    body: `<div class="page-head">
<h1>提交被拒绝</h1>
<p class="page-note">页面已过期或会话不匹配。请刷新页面后重试。</p>
</div>
<div class="panel panel-narrow">
<p>如果问题持续，请退出登录后重新进入。</p>
<p><a href="/">返回概览</a></p>
</div>`,
  });
}

// Every mutating route calls this before touching the database. API routes get
// a JSON 403; browser routes re-render a 403 page with the current csrf token.
export async function csrfForm(ctx, { asHtml = true } = {}) {
  const form = await ctx.form();
  const header = ctx.req.headers["x-csrf-token"];
  const token = String(header ?? form.get("csrf") ?? "");
  if (verifyCsrf(ctx.config, ctx.session, token)) return form;
  if (asHtml) sendHtml(ctx.res, 403, forbiddenPage({ csrf: ctx.csrf }));
  else sendJson(ctx.res, 403, { error: "CSRF_INVALID" });
  return null;
}
