import fs from 'node:fs';
import path from 'node:path';
import { PreconditionError } from '../errors.ts';
import { writeFileInWorkspace } from '../fsafe.ts';
import { assertPathSafe } from '../paths.ts';
import type { ProviderList } from '../types.ts';

const templates = path.join(import.meta.dirname, '../../../skills/send-campaign/templates');

export function scaffoldCampaign(workspace: string, id: string, list: ProviderList, alias: string): string[] {
  const parent = path.join(workspace, 'campaigns');
  const dir = path.join(parent, id);
  assertPathSafe(parent, { what: 'The campaigns directory' });
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(parent).isDirectory()) throw new PreconditionError('Restore the normal campaigns directory.');

  const template = (name: string) => fs.readFileSync(path.join(templates, name), 'utf8');
  const loose = list === 'not_blocked';
  const files = [
    ['campaign.md', template('campaign.md').replace('[[LIST]]', list).replace('[[SENDER]]', JSON.stringify(alias))],
    ['content.html', template('content.html').replace('[[REASON_LINE]]', loose ? '<p>{{reason}}</p>' : '<!-- <p>{{reason}}</p> -->')],
    ['content.txt', template('content.txt').replace('[[REASON_LINE]]\n\n', loose ? '{{reason}}\n\n' : '')],
  ] as const;
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new PreconditionError(`Campaign ${id} already exists at ${dir}.`);
    }
    throw err;
  }

  const written: string[] = [];
  try {
    for (const [name, body] of files) written.push(writeFileInWorkspace(dir, name, body, { workspace }));
    return written;
  } catch (err) {
    for (const target of written) fs.unlinkSync(target);
    fs.rmdirSync(dir);
    throw err;
  }
}
