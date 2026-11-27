import { openDb } from '../../scripts/lib/db.ts';
import { PreconditionError } from '../../scripts/lib/errors.ts';
import { workspaceLayout } from '../../scripts/lib/paths.ts';
import { LIST_VIEWS, parseList, parseTags, requireOutputDir, writeCsv } from '../../scripts/lib/query.ts';
import type { Provider } from '../../scripts/lib/types.ts';

function jsonList(value: unknown): string[] {
  try {
    const values: unknown = JSON.parse(String(value));
    if (Array.isArray(values) && values.every((item) => typeof item === 'string')) return values as string[];
  } catch {
    // Skip the parser's error because it may include the unmasked data.
  }
  throw new Error('Cannot generate the Listmonk CSV: source labels, flags, or tags are invalid.');
}

function filenameSafeTag(tag: string): string {
  return tag.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'tag';
}

function exportStem(list: string, tags: readonly string[]): string {
  if (tags.length === 0) return `listmonk-${list}`;
  const first = filenameSafeTag(tags[0]!);
  const more = tags.length > 1 ? `-and-${tags.length - 1}-more` : '';
  return `listmonk-${list}-tag-${first}${more}`;
}

const listmonk: Provider = {
  name: 'listmonk',
  envKeys: ['LISTMONK_URL', 'LISTMONK_USERNAME', 'LISTMONK_API_TOKEN', 'LISTMONK_LIST_ID'],
  async pushContacts(ctx, { list, tags }) {
    if (!ctx.dryRun) throw new PreconditionError('applying to a provider is not available in phase 1; it will require explicit human confirmation');
    const resolvedList = parseList(list);
    const tagFilter = parseTags(tags);
    const db = openDb(ctx.dbPath, { readonly: true });
    try {
      const view = LIST_VIEWS[resolvedList];
      const where = tagFilter.length > 0
        ? ` WHERE EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id = c.id AND ct.tag IN (${tagFilter.map(() => '?').join(', ')}))`
        : '';
      const rows = db.prepare(`
        SELECT c.email, c.name, c.locale, c.flags, c.email_status,
          (SELECT json_group_array(cs.source ORDER BY cs.source)
           FROM contact_sources cs WHERE cs.contact_id = c.id) AS sources,
          coalesce(vt.tags, '[]') AS tags
        FROM ${view} c
        LEFT JOIN v_contact_tags vt ON vt.contact_id = c.id${where}
        ORDER BY c.id`);
      let to_add = 0;
      const exportsDir = requireOutputDir(ctx.workspace, workspaceLayout(ctx.workspace).exports);
      const export_file = writeCsv(exportsDir, exportStem(resolvedList, tagFilter),
        ['email', 'name', 'attributes'], (emit) => {
          for (const row of rows.iterate(...tagFilter)) {
            const attributes = {
              sources: jsonList(row.sources),
              flags: jsonList(row.flags),
              locale: row.locale,
              email_status: row.email_status,
              tags: jsonList(row.tags),
            };
            emit([row.email ?? null, row.name ?? null, JSON.stringify(attributes)]);
            to_add++;
          }
        });
      const notes = ['Dry run only. Determining updates and removals requires the Listmonk API.'];
      if (tagFilter.length > 0) notes.push(`Filtered by tags (any of): ${tagFilter.join(', ')}.`);
      return {
        provider: 'listmonk', list: resolvedList, to_add, to_update: 0, to_remove: 0, export_file, notes,
      };
    } finally {
      db.close();
    }
  },
  async pullSuppressions() {
    throw new Error('not implemented in phase 1');
  },
};

export default listmonk;
