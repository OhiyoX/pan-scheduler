// Shared SQL fragment for account visibility. `accountIds` is already resolved
// by the caller (null = all, [] = none). Column names are constants in the
// repositories, never caller input; values are bound placeholders.
export function accountIdsClause(column, accountIds, params) {
  if (accountIds === null || accountIds === undefined) return null;
  if (!Array.isArray(accountIds) || accountIds.length === 0) return "0";
  const ids = accountIds.map(Number).filter(Number.isFinite);
  if (ids.length === 0) return "0";
  params.push(...ids);
  return `${column} IN (${ids.map(() => "?").join(",")})`;
}
