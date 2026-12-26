import * as auditRepo from "../../db/repositories/audit.mjs";
import * as sessionsRepo from "../../db/repositories/sessions.mjs";
import * as usersRepo from "../../db/repositories/users.mjs";
import { sidHash } from "../../auth/session.mjs";
import { NotFound } from "../../util/errors.mjs";
import { layout } from "../views/layout.mjs";
import { sessionsPage } from "../views/sessions.mjs";
import { withDone } from "../feedback.mjs";
import { csrfForm, redirect, sendHtml } from "./common.mjs";

const SUBJECT = /^(admin|user:\d+)$/;

function render(ctx, status, extra = {}) {
  const sessions = sessionsRepo.list(ctx.db).map((row) => ({
    ...row,
    status: sessionsRepo.statusOf(row),
  }));
  let users = [];
  try {
    users = usersRepo.list(ctx.db);
  } catch {
    users = [];
  }
  sendHtml(ctx.res, status, layout({
    title: "会话",
    current: "/sessions",
    csrf: ctx.csrf,
    db: ctx.db,
    body: sessionsPage({
      sessions,
      users,
      csrf: ctx.csrf,
      currentHash: ctx.session?.sid ? sidHash(ctx.session.sid) : "",
      error: extra.error ?? "",
      params: ctx.url.searchParams,
    }),
  }));
}

function audit(ctx, payload) {
  auditRepo.write(ctx.db, {
    actor: ctx.session?.username ?? "admin",
    action: "session.revoke",
    payload,
  });
}

export function createSessionRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/sessions",
      handler: (ctx) => render(ctx, 200),
    },
    {
      // Form-body variant for scripts: the sid hash is a SHA-256, not the
      // cookie, so echoing it back in a hidden field is safe.
      method: "POST",
      match: (path) => path === "/sessions/revoke",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const hash = String(form.get("sid") || form.get("sid_hash") || "").trim();
        const row = hash ? sessionsRepo.find(ctx.db, hash) : null;
        if (!row) throw new NotFound("会话不存在");
        sessionsRepo.revoke(ctx.db, hash);
        audit(ctx, { sid_hash: hash.slice(0, 16), subject: row.subject });
        redirect(ctx.res, withDone("/sessions", "session.revoke"));
      },
    },
    {
      method: "POST",
      match: (path) => /^\/sessions\/[^/]+\/revoke$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        let raw;
        try {
          raw = decodeURIComponent(ctx.url.pathname.split("/")[2] ?? "");
        } catch {
          throw new NotFound("会话不存在");
        }
        const row = raw ? sessionsRepo.find(ctx.db, raw) : null;
        if (!row) throw new NotFound("会话不存在");
        sessionsRepo.revoke(ctx.db, raw);
        audit(ctx, { sid_hash: raw.slice(0, 16), subject: row.subject });
        redirect(ctx.res, withDone("/sessions", "session.revoke"));
      },
    },
    {
      method: "POST",
      match: (path) => path === "/sessions/revoke-subject" || path === "/sessions/revoke-user",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const supplied = String(form.get("subject") ?? form.get("sub") ?? "").trim();
        const userId = Number(form.get("user_id"));
        const subject = supplied || (Number.isInteger(userId) && userId > 0 ? `user:${userId}` : "");
        if (!SUBJECT.test(subject)) {
          render(ctx, 422, { error: "主体格式无效：应为 admin 或 user:<id>。" });
          return;
        }
        sessionsRepo.revokeSubject(ctx.db, subject);
        audit(ctx, { subject, scope: "subject" });
        redirect(ctx.res, withDone("/sessions", "session.revoke"));
      },
    },
    {
      method: "POST",
      match: (path) => path === "/sessions/revoke-others",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const current = ctx.session?.sid ? sidHash(ctx.session.sid) : null;
        sessionsRepo.revokeAllExcept(ctx.db, current);
        audit(ctx, { scope: "others", subject: ctx.session?.subject ?? null });
        redirect(ctx.res, withDone("/sessions", "session.revoke"));
      },
    },
    {
      // The name says all, so this one also retires the caller's session; the
      // next request lands on /login. /sessions/revoke-others keeps it.
      method: "POST",
      match: (path) => path === "/sessions/revoke-all",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        sessionsRepo.revokeAllExcept(ctx.db, null);
        audit(ctx, { scope: "all", subject: ctx.session?.subject ?? null });
        redirect(ctx.res, withDone("/sessions", "session.revoke"));
      },
    },
  ];
}
