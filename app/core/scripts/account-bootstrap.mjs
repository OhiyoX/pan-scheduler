#!/usr/bin/env node
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { openDb } from "../src/db/index.mjs";
import { deriveKeys } from "../src/auth/crypto.mjs";
import { ProviderRegistry } from "../src/pan/registry.mjs";
import { ProviderClient } from "../src/pan/provider-client.mjs";
import { bootstrapAccount } from "../src/maintenance/account-bootstrap.mjs";

function usage() {
  return [
    "用法: node scripts/account-bootstrap.mjs --provider <id> --name <label> [--actor bootstrap]",
    "Cookie 从 stdin 读取（可多行），不写入参数、日志或审计。",
    "示例: docker compose exec -T app node scripts/account-bootstrap.mjs --provider baidu --name main < cookie.txt",
  ].join("\n");
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg.startsWith("--")) {
      const [key, inline] = arg.slice(2).split("=", 2);
      out[key] = inline ?? argv[++i];
    }
  }
  return out;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (!args.provider || !args.name) {
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 2;
    return;
  }

  const cookie = (await readStdin()).trim();
  if (!cookie) {
    process.stderr.write("stdin 为空：请把 Cookie 通过 stdin 传入。\n");
    process.exitCode = 2;
    return;
  }

  const config = loadConfig();
  const { db, close } = openDb({ path: join(config.dataDir, "hub.db") });
  try {
    const registry = new ProviderRegistry({
      config,
      db,
      clientFactory: (provider) => new ProviderClient(provider),
    });
    await registry.refresh();
    const result = await bootstrapAccount({
      db,
      registry,
      cookieKey: deriveKeys(config.appSecret).cookieKey,
      provider: args.provider,
      name: args.name,
      cookie,
      actor: args.actor || "bootstrap",
    });
    process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
  } finally {
    close();
  }
}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: error.code || "INTERNAL",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
});
