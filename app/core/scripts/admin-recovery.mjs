#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/db/index.mjs";
import { verifyChain } from "../src/db/repositories/audit.mjs";
import * as settings from "../src/db/repositories/settings.mjs";
import {
  resetAdminPassword, resetAdminTotp,
} from "../src/auth/admin-recovery.mjs";

// Offline recovery runs inside the container when the browser login is no
// longer reachable (forgotten admin password, lost authenticator, broken TOTP
// secret). The new password is read from stdin only: never argv, never a log
// line, never the audit payload.
function usage() {
  return [
    "用法:",
    "  node scripts/admin-recovery.mjs --password      # 新密码从 stdin 读取（至少 12 字符）",
    "  node scripts/admin-recovery.mjs --reset-totp    # 清除 TOTP 与恢复码",
    "  node scripts/admin-recovery.mjs --verify-audit  # 校验审计链，打印 ok 或首个坏行 id",
    "",
    "数据库来自 DATA_DIR（默认 /data）。两种重置都会吊销管理员会话并写审计。",
    "示例:",
    "  docker exec -i pan-scheduler-app-1 node scripts/admin-recovery.mjs --password < newpw.txt",
    "  （newpw.txt 只含新密码；也可用密码管理器的标准输出）",
    "  docker exec -it pan-scheduler-app-1 node scripts/admin-recovery.mjs --reset-totp",
  ].join("\n");
}

const MODES = new Map([
  ["--password", "password"],
  ["--reset-totp", "totp"],
  ["--verify-audit", "audit"],
]);

export function parseArgs(argv) {
  const modes = new Set();
  let help = false;
  const unknown = [];
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    const mode = MODES.get(arg);
    if (mode) modes.add(mode);
    else unknown.push(arg);
  }
  return { help, modes, unknown };
}

async function readPassword() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  // Drop the line ending a terminal or `echo` adds. Do not trim spaces: a
  // password may legitimately start or end with one.
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  return 1;
}

function verify(db) {
  const result = verifyChain(db);
  if (result.ok) {
    process.stdout.write("ok\n");
    return 0;
  }
  const where = result.badId === undefined || result.badId === null
    ? "bad"
    : `bad id ${result.badId}`;
  process.stdout.write(`${where}${result.reason ? ` (${result.reason})` : ""}\n`);
  return 1;
}

export async function main({ argv = process.argv.slice(2), env = process.env } = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (args.unknown.length > 0) {
    // Do not echo the value: a mistyped `--password=<secret>` must not reach
    // the shell history, a log collector, or this process's stderr.
    return fail(`存在未知参数。\n${usage()}`);
  }
  if (args.modes.size !== 1) {
    return fail(`必须且只能指定一个操作。\n${usage()}`);
  }
  const [mode] = args.modes;

  const dataDir = env.DATA_DIR || "/data";
  const dbPath = join(dataDir, "hub.db");
  // openDb creates missing files and parent directories. That is right for the
  // server, but wrong here: a typo in DATA_DIR must not look like a successful
  // recovery of a brand-new, empty database.
  if (!existsSync(dbPath)) {
    return fail(`数据库不存在：${dbPath}（请检查 DATA_DIR）`);
  }

  let password = null;
  if (mode === "password") {
    password = await readPassword();
    if (password === "") {
      return fail("stdin 为空：请把新密码通过 stdin 传入。");
    }
  }

  let opened;
  try {
    opened = openDb({ path: dbPath });
  } catch (error) {
    return fail(`无法打开数据库：${error.message}`);
  }

  try {
    // An existing SQLite file is not proof of a pan-scheduler database. Without
    // an admin password, a "successful" reset would only hide the wrong path.
    if (mode !== "audit" && !settings.get(opened.db, "admin_password")) {
      return fail("数据库中还没有管理员密码，可能不是 pan-scheduler 的库；未做修改。");
    }
    if (mode === "password") {
      resetAdminPassword(opened.db, { password });
      process.stdout.write("admin 密码已重置；管理员会话已吊销。\n");
      return 0;
    }
    if (mode === "totp") {
      resetAdminTotp(opened.db);
      process.stdout.write("admin TOTP 已重置；管理员会话已吊销。\n");
      return 0;
    }
    return verify(opened.db);
  } catch (error) {
    // Error messages from the helpers are fixed strings; no secret is included.
    return fail(error.message || "操作失败。");
  } finally {
    opened.close();
  }
}

if (import.meta.main) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${error.message || "操作失败。"}\n`);
    process.exitCode = 1;
  });
}
