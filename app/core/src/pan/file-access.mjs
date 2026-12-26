import * as accountsRepo from "../db/repositories/accounts.mjs";
import {
  AdapterUnavailable, CapabilityUnsupported, HubError, NotFound,
} from "../util/errors.mjs";

// One resolution path for every provider-scoped own-drive call, shared by the
// MCP tools and the web file routes. There is deliberately no default account:
// callers name both the provider and the account, the account must belong to
// that provider and be usable, and the capability is checked before the
// credential is decrypted or the adapter is touched.
export function createFileAccess({ db, registry, decryptCredential }) {
  const connect = (provider, accountId, capability) => {
    const account = accountsRepo.get(db, Number(accountId));
    if (!account) throw new NotFound(`account ${accountId} not found`);
    if (account.provider !== provider) {
      throw new HubError(
        "PROVIDER_MISMATCH",
        `account ${account.id} belongs to ${account.provider}, not ${provider}`,
        422,
      );
    }
    if (account.status !== "ok") {
      throw new HubError("ACCOUNT_DISABLED", `account ${account.id} is ${account.status}`, 409);
    }
    if (!registry?.can?.(provider, capability)) {
      throw new CapabilityUnsupported(`${provider} does not support ${capability}`);
    }
    const client = registry.get(provider);
    if (!client) throw new AdapterUnavailable(`${provider} adapter is not available`);
    let credential;
    try {
      credential = decryptCredential(account.credential_enc);
    } catch {
      throw new HubError("CREDENTIAL_INVALID", `account ${account.id} credential cannot be decrypted`, 500);
    }
    if (!credential) {
      throw new HubError("CREDENTIAL_INVALID", `account ${account.id} has no usable credential`, 500);
    }
    return { account, client, credential };
  };

  const ownCall = async (provider, accountId, capability, path, body = {}) => {
    const { client, credential } = connect(provider, accountId, capability);
    return client.call("POST", path, { credential, ...body });
  };

  return { connect, ownCall };
}
