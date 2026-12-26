import * as accounts from "../db/repositories/accounts.mjs";
import * as audit from "../db/repositories/audit.mjs";
import { encryptText } from "../auth/crypto.mjs";
import { CapabilityUnsupported, HubError, NotFound } from "../util/errors.mjs";

// Bootstrap one provider account from a cookie supplied by the operator.
// The cookie never leaves this call: it is validated by the adapter, encrypted
// with the app secret, and never returned, logged or audited.
export async function bootstrapAccount({
  db, registry, cookieKey, provider, name, cookie, actor = "bootstrap",
}) {
  const trimmedProvider = String(provider ?? "").trim();
  const trimmedName = String(name ?? "").trim();
  const credential = String(cookie ?? "").trim();

  if (!trimmedProvider) throw new HubError("VALIDATION_ERROR", "provider is required", 422);
  if (!trimmedName) throw new HubError("VALIDATION_ERROR", "name is required", 422);
  if (trimmedName.length > 80) throw new HubError("VALIDATION_ERROR", "name is too long", 422);
  if (!credential) throw new HubError("VALIDATION_ERROR", "cookie is required", 422);
  if (credential.length > 1024 * 1024) throw new HubError("VALIDATION_ERROR", "cookie is too large", 422);

  if (!registry.get(trimmedProvider)) throw new NotFound(`provider ${trimmedProvider}`);
  if (!registry.can(trimmedProvider, "account.check")) {
    throw new CapabilityUnsupported(`account.check: ${trimmedProvider}`);
  }

  const info = await registry.get(trimmedProvider).call("POST", "/v1/account/check", {
    credential,
  });

  const existing = accounts.list(db, { provider: trimmedProvider })
    .find((row) => row.name === trimmedName);
  let id;
  let created;
  if (existing) {
    id = existing.id;
    created = false;
    accounts.updateCookie(db, id, encryptText(cookieKey, credential));
  } else {
    id = accounts.create(db, {
      provider: trimmedProvider,
      name: trimmedName,
      credentialEnc: encryptText(cookieKey, credential),
    });
    created = true;
  }
  accounts.setQuota(db, id, info?.quota_total ?? null, info?.quota_used ?? null);
  audit.write(db, {
    actor,
    action: created ? "account.create" : "account.update",
    payload: { provider: trimmedProvider, name: trimmedName, accountId: id },
  });

  return {
    id,
    created,
    provider: trimmedProvider,
    name: trimmedName,
    displayName: info?.name ?? null,
    quotaTotal: info?.quota_total ?? null,
    quotaUsed: info?.quota_used ?? null,
  };
}
