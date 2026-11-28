import { printWarnings, runCli } from './lib/cli.ts';
import { openDb } from './lib/db.ts';
import { countRows, writeExport } from './lib/export-list/output.ts';
import { mergeRunId, overrideFreshness, pendingBlocks, selectRows } from './lib/export-list/selection.ts';
import { parseExportListArgs } from './lib/export-list/spec.ts';
import { withWorkspaceLock } from './lib/lock.ts';
import { assertPlainWorkspaceDir, repoRoot, requireWorkspace } from './lib/paths.ts';
import { printJson, printText } from './lib/query.ts';

export async function main(argv = process.argv.slice(2), root = repoRoot()): Promise<void> {
  const { workspace: requestedWorkspace, json, dryRun, spec } = parseExportListArgs(argv);
  const { workspace, layout, warnings } = requireWorkspace({ workspace: requestedWorkspace, repoRoot: root });
  printWarnings(warnings);
  assertPlainWorkspaceDir(workspace, layout.overrides, 'The overrides directory');
  if (spec.list === 'not_blocked') {
    printWarnings(['not_blocked includes contacts without positive consent.']);
  }

  function run() {
    const db = openDb(layout.dbPath, { readonly: true });
    try {
      // Read freshness, provenance and rows from the same SQLite snapshot.
      db.exec('BEGIN');
      const stale = overrideFreshness(db, workspace);
      if (stale) printWarnings(['Overrides changed after the last successful merge. Run clean-and-merge to refresh the selection.']);
      const rows = selectRows(db, spec, stale ? pendingBlocks(layout.overrides) : undefined);
      return dryRun ? { counts: countRows(rows), files: null } : writeExport(layout, spec, rows, mergeRunId(db), stale);
    } finally {
      db.close();
    }
  }
  const { counts, files } = dryRun ? run() : await withWorkspaceLock(workspace, 'export-list', run);

  if (json) {
    printJson({ ...counts, ...files });
  } else {
    printText(`${dryRun ? 'Dry run' : 'Exported'}: ${counts.total} contacts.`);
    printText(`By source: ${JSON.stringify(counts.by_source)}`);
    printText(`By tag: ${JSON.stringify(counts.by_tag)}`);
    printText(`By status: ${JSON.stringify(counts.by_status)}`);
    if (files) {
      printText(files.export_file);
      printText(files.meta_file);
    }
  }
}

if (import.meta.main) await runCli(main);
