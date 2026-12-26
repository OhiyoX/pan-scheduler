// 账号可见性（设计 §8.4）：隔离单位是网盘账号 accounts.id。
//
// NULL = 不隔离（全部）；[] = 没有账号；[ids] = 只看这些。admin 恒为 NULL。
// OAuth 令牌不复制账号列表：每次调用实时读 users.allowed_accounts_json；
// 静态令牌读 tokens.allowed_accounts_json。
import * as usersRepo from "../db/repositories/users.mjs";

export function visibleAccountIds(db, principal) {
  if (!principal) return null;
  if (principal.kind === "admin") return null;

  // The user row is the source of truth: an admin edit lands on the next call.
  if (principal.kind === "user" && db) {
    const userId = Number(principal.userId);
    if (Number.isInteger(userId) && userId > 0) {
      const user = usersRepo.get(db, userId);
      // A deleted user has no visible accounts; token verification normally
      // rejects the request before this point. NULL on a live row means the
      // user is not isolated (every account), so it must not become [].
      if (!user) return [];
      if (user.allowedAccounts === null || user.allowedAccounts === undefined) return null;
      if (!Array.isArray(user.allowedAccounts)) return [];
      return user.allowedAccounts.map(Number).filter(Number.isFinite);
    }
  }

  const value = principal.accountIds;
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return [];
  return value.map(Number).filter(Number.isFinite);
}

export function accountVisible(accountIds, id) {
  if (accountIds === null || accountIds === undefined) return true;
  const wanted = Number(id);
  return Number.isFinite(wanted) && accountIds.includes(wanted);
}

export function subscriptionVisible(accountIds, row) {
  if (!row) return false;
  return accountVisible(accountIds, row.source_account_id)
    && accountVisible(accountIds, row.target_account_id);
}
