// One place that turns "these files are new" into "here is where they would go".
//
// The runner (after a probe) and the detail page (on demand) both need this, and
// they must agree: the same subscription, the same index, the same algorithm. It
// writes the suggestion columns only — the decision columns belong to a person or
// an agent, and nothing here touches them.
import * as driveIndex from "../db/repositories/drive-index.mjs";
import * as items from "../db/repositories/items.mjs";
import { buildPlacementIndex, placeFile } from "../domain/placement.mjs";

export function placementIndexFor(db, sub) {
  return buildPlacementIndex([
    ...items.placementIndexRows(db, { targetAccountId: sub.target_account_id }),
    ...driveIndex.indexRowsForPlacement(db, {
      provider: sub.target_provider, accountId: sub.target_account_id,
    }),
  ]);
}

// `entries` is `[{ id, name }]` — the rows to score. Returns one result per row.
export function suggestPlacement(db, sub, entries) {
  if (!entries.length) return [];
  const index = placementIndexFor(db, sub);
  const out = [];
  for (const entry of entries) {
    const placed = placeFile(entry.name ?? "", index);
    const best = placed.candidates[0] ?? null;
    const reason = JSON.stringify({
      signals: best ? best.signals : null,
      alternatives: placed.candidates.slice(0, 3).map((candidate) => ({ dir: candidate.dir, score: candidate.score })),
      coverage: placed.coverage,
    });
    items.setPlacement(db, entry.id, {
      dir: best ? best.dir : null,
      score: best ? best.score : null,
      algorithm: placed.algorithm,
      reasonJson: reason,
    });
    out.push({ id: entry.id, algorithm: placed.algorithm, best, coverage: placed.coverage });
  }
  return out;
}
