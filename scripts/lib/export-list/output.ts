import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backupStamp } from '../db.ts';
import { writeFileInWorkspace } from '../fsafe.ts';
import type { WorkspaceLayout } from '../paths.ts';
import { requireOutputDir } from '../query.ts';
import { sanitizeText } from '../sanitize.ts';
import type { ExportRow } from './selection.ts';
import type { ExportSpec } from './spec.ts';

export function countRows(rows: Iterable<ExportRow>, writeRow?: (row: ExportRow) => void) {
  let total = 0;
  const bySource = new Map<string, number>();
  const byTag = new Map<string, number>();
  const byStatus = new Map<string, number>();
  function increment(counts: Map<string, number>, labels: string[]): void {
    // Mask before grouping, and count a contact once per displayed label.
    for (const label of new Set(labels.map(sanitizeText))) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  for (const row of rows) {
    writeRow?.(row);
    total++;
    increment(bySource, row.sources);
    increment(byTag, row.tags);
    increment(byStatus, [row.email_status]);
  }
  return {
    total,
    by_source: Object.fromEntries([...bySource].sort(([a], [b]) => a.localeCompare(b))),
    by_tag: Object.fromEntries([...byTag].sort(([a], [b]) => a.localeCompare(b))),
    by_status: Object.fromEntries([...byStatus].sort(([a], [b]) => a.localeCompare(b))),
  };
}

function csvCell(value: ExportRow[keyof ExportRow]): string {
  const text = Array.isArray(value) ? JSON.stringify(value) : (value ?? '');
  const escaped = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(escaped) ? `"${escaped.replaceAll('"', '""')}"` : escaped;
}

export function writeExport(
  layout: WorkspaceLayout, spec: ExportSpec, rows: Iterable<ExportRow>, mergeRunId: string | null, stale: boolean,
) {
  const { exports: dir, workspace } = layout;
  requireOutputDir(workspace, dir);
  const now = new Date();
  const stem = `list-${spec.name}-${backupStamp(now)}`;
  let name = `${stem}.${spec.format}`;
  const exists = (file: string) => fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false }) !== undefined;
  for (let suffix = 1; exists(name) || exists(`${name}.meta.json`); suffix++) {
    name = `${stem}-${suffix}.${spec.format}`;
  }

  const hash = createHash('sha256');
  let counts = countRows([]);
  const exportFile = writeFileInWorkspace(dir, name, (fd) => {
    function write(text: string): void {
      fs.writeFileSync(fd, text, 'utf8');
      hash.update(text, 'utf8');
    }
    if (spec.format === 'csv') {
      if (spec.bom) write('\ufeff');
      write(`${spec.fields.join(',')}\r\n`);
      counts = countRows(rows, (row) => write(`${spec.fields.map((field) => csvCell(row[field])).join(',')}\r\n`));
    } else {
      const isArray = spec.format === 'json';
      if (isArray) write('[');
      let separator = '';
      counts = countRows(rows, (row) => {
        const record = Object.fromEntries(spec.fields.map((field) => [field, row[field]]));
        write(`${separator}${JSON.stringify(record)}${isArray ? '' : '\n'}`);
        if (isArray) separator = ',';
      });
      if (isArray) write(']\n');
    }
  }, { workspace });

  try {
    const meta = {
      spec, counts, sha256: hash.digest('hex'), merge_run_id: mergeRunId === null ? null : sanitizeText(mergeRunId),
      exported_at: now.toISOString(), stale,
    };
    const metaFile = writeFileInWorkspace(dir, `${name}.meta.json`, `${JSON.stringify(meta, null, 2)}\n`, { workspace });
    return { counts, files: { export_file: exportFile, meta_file: metaFile } };
  } catch (error) {
    fs.rmSync(exportFile, { force: true });
    throw error;
  }
}
