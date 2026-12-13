import { join } from "node:path";
import type { Db } from "../db";
import {
  backfillLinearSnapshots,
  importLinearUploadManifests,
  unimportedLinearUploadManifests,
  type LinearSnapshotBackfill,
} from "../loop";
import { backfillRetroArtifacts, type RetroArtifactBackfill } from "../retros";
import type { RunFileObjects } from "../run-files";

export type StorageBackfillReport = {
  linearSnapshots: LinearSnapshotBackfill;
  linearUploads: {
    imported: number;
    unresolved: string[];
  };
  retroArtifacts: RetroArtifactBackfill;
};

export async function backfillSharedStorage(options: {
  store: Db;
  home: string;
  secretsDir: string;
  objects: RunFileObjects;
}): Promise<StorageBackfillReport> {
  const { store, secretsDir, objects } = options;
  const imported = await importLinearUploadManifests(store, secretsDir);
  const unresolved = await unimportedLinearUploadManifests(secretsDir);
  const linearSnapshots = await backfillLinearSnapshots({ store, secretsDir, objects });
  const retroArtifacts = await backfillRetroArtifacts({
    store,
    root: join(options.home, "retros"),
    objects,
  });
  return { linearSnapshots, linearUploads: { imported, unresolved }, retroArtifacts };
}

export function storageBackfillComplete(report: StorageBackfillReport): boolean {
  const open = (outcome: LinearSnapshotBackfill | RetroArtifactBackfill) =>
    outcome.missing.length +
    outcome.corrupt.length +
    outcome.unreadable.length +
    outcome.failed.length;
  return (
    open(report.linearSnapshots) === 0 &&
    open(report.retroArtifacts) === 0 &&
    report.linearUploads.unresolved.length === 0
  );
}

export function formatStorageBackfillReport(report: StorageBackfillReport): string {
  const lines: string[] = [];
  const section = (title: string, outcome: LinearSnapshotBackfill | RetroArtifactBackfill) => {
    lines.push(
      `${title}: ${outcome.copied.length} copied, ${outcome.alreadyShared.length} already shared, ${outcome.missing.length} missing, ${outcome.corrupt.length} corrupt, ${outcome.unreadable.length} unreadable, ${outcome.failed.length} failed`,
    );
    for (const [label, ids] of [
      ["missing", outcome.missing],
      ["corrupt", outcome.corrupt],
      ["unreadable", outcome.unreadable],
      ["failed", outcome.failed],
    ] as const)
      for (const id of ids) lines.push(`  ${label} ${id}`);
  };
  section("Linear snapshots", report.linearSnapshots);
  lines.push(
    `Linear pending uploads: ${report.linearUploads.imported} imported, ${report.linearUploads.unresolved.length} unresolved`,
  );
  for (const id of report.linearUploads.unresolved) lines.push(`  unresolved ${id}`);
  section("Retro files", report.retroArtifacts);
  lines.push(
    storageBackfillComplete(report)
      ? "Every recorded file has a verified copy in shared storage."
      : "Some files have no verified copy in shared storage. Keep this host's disk until you have inspected them.",
  );
  return lines.join("\n");
}
