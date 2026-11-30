import type { Db } from "../src/db";

export function clearRetroTables(db: Db): Promise<void> {
  return db.run(function* (q) {
    const { t } = q;
    for (const table of [
      t.retroSettingsRevision,
      t.retro,
      t.retroRepository,
      t.retroWatermark,
      t.retroCollectionLock,
      t.retroAttempt,
      t.retroEvidence,
      t.retroCoverageGap,
      t.retroArtifact,
      t.retroScheduleRuntime,
      t.retroItem,
      t.retroDispatch,
      t.retroGeneration,
      t.retroOccurrence,
      t.improvement,
      t.improvementSource,
      t.improvementProposal,
      t.runner,
      t.workItem,
    ])
      yield* q.exec(q.orm.delete(table));
  });
}
