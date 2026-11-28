import fs from 'node:fs';
import path from 'node:path';
import type { Provider, Sender } from '../scripts/lib/types.ts';
import { PreconditionError } from '../scripts/lib/errors.ts';
import { sanitizeText } from '../scripts/lib/sanitize.ts';

const PROVIDER_NAME = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;

export async function loadProvider(name: string): Promise<Provider> {
  const available = fs.readdirSync(import.meta.dirname, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && PROVIDER_NAME.test(entry.name) &&
      fs.existsSync(path.join(import.meta.dirname, entry.name, 'index.ts')))
    .map((entry) => entry.name).sort();
  if (!available.includes(name)) {
    const candidates = await Promise.allSettled(available.map(async (candidate) => {
      const { default: provider } = await import(`./${candidate}/index.ts`) as { default?: Provider };
      return isExportProvider(provider, candidate) ? candidate : null;
    }));
    const exporters = candidates.flatMap((result) => result.status === 'fulfilled' && result.value ? [result.value] : []);
    throw new Error(`Unknown provider. Available providers: ${exporters.join(', ') || '(none)'}.`);
  }
  const { default: provider } = await import(`./${name}/index.ts`) as { default?: Provider };
  if (!isExportProvider(provider, name)) {
    throw new Error(sanitizeText(`Provider "${name}" has an invalid default export.`));
  }
  return provider;
}

function isExportProvider(provider: Provider | undefined, name: string): provider is Provider {
  return Boolean(provider && provider.name === name && Array.isArray(provider.envKeys) &&
    typeof provider.pushContacts === 'function' && typeof provider.pullSuppressions === 'function');
}

export async function loadSender(name: string): Promise<Sender> {
  if (!PROVIDER_NAME.test(name) ||
      !fs.statSync(path.join(import.meta.dirname, name, 'index.ts'), { throwIfNoEntry: false })?.isFile()) {
    throw new PreconditionError('Unknown sending provider.');
  }
  const { sender } = await import(`./${name}/index.ts`) as { sender?: Sender };
  if (!sender || sender.name !== name || !Array.isArray(sender.envKeys) ||
      !sender.envKeys.every((key) => typeof key === 'string' && /^[A-Z][A-Z0-9_]*$/.test(key)) ||
      !(['preflight', 'submit', 'status', 'results', 'accepted', 'cleanup', 'pullSuppressions'] as const)
        .every((method) => typeof sender[method] === 'function')) {
    throw new PreconditionError(`Provider "${name}" does not have a valid Sender export.`);
  }
  return sender;
}
