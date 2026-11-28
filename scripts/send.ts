import path from 'node:path';
import { loadSender } from '../providers/index.ts';
import { parseCliArgs, printWarnings, runCli } from './lib/cli.ts';
import { loadConfig } from './lib/config.ts';
import { openDb } from './lib/db.ts';
import { loadEnv } from './lib/env.ts';
import { PreconditionError } from './lib/errors.ts';
import { writeFileInWorkspace } from './lib/fsafe.ts';
import { withWorkspaceLock } from './lib/lock.ts';
import { maskEmail } from './lib/mask.ts';
import { assertPathSafe, repoRoot, requireWorkspace } from './lib/paths.ts';
import { printJson, printText } from './lib/query.ts';
import { CAMPAIGN_ID, createTxtResolver, readCampaign, renderPreview } from './lib/send/campaign.ts';
import type { TxtResolver } from './lib/send/campaign.ts';
import { savedCampaign } from './lib/send/records.ts';
import { cleanup, pullSuppressions, reconcile, resolveCampaign, resolveDelivery } from './lib/send/reconcile.ts';
import type { Resolution } from './lib/send/reconcile.ts';
import { scaffoldCampaign } from './lib/send/scaffold.ts';
import { planCampaign, runCampaign, testCampaign } from './lib/send/workflow.ts';
import { EXIT } from './lib/types.ts';
import type { PipelineConfig, SenderContext } from './lib/types.ts';

interface SendDependencies {
  fetch?: typeof fetch;
  resolver?: TxtResolver;
  now?: () => Date;
  loadSender?: typeof loadSender;
  env?: SenderContext['env'];
}

const ALIAS = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const COMMANDS = ['init', 'preview', 'plan', 'test', 'run', 'status', 'pull', 'cleanup', 'resolve'] as const;
const RESOLUTION_USAGE = 'Choose --batch <n> or --test <n> with --as sent|not-sent, or use --campaign resume|cancel.';
type Command = typeof COMMANDS[number];

function positiveInteger(value: unknown): number | undefined {
  const count = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(count) ? count : undefined;
}

function resolutionFor(values: Record<string, unknown>): Resolution {
  const batch = positiveInteger(values.batch);
  const test = positiveInteger(values.test);
  const action = values.campaign;
  const as = values.as;
  if (values.batch === undefined && values.test === undefined && as === undefined && (action === 'resume' || action === 'cancel')) {
    return { campaign: action };
  }
  if (action === undefined && (as === 'sent' || as === 'not-sent')) {
    if (batch !== undefined && values.test === undefined) return { batch, as };
    if (test !== undefined && values.batch === undefined) return { test, as };
  }
  throw new PreconditionError(RESOLUTION_USAGE);
}

function previewCampaign(config: PipelineConfig, output: string, id: string, name: string | undefined, json: boolean) {
  const { workspace } = config;
  let campaign;
  try {
    campaign = readCampaign(workspace, id, config);
  } catch (err) {
    if (!json || !(err instanceof PreconditionError)) throw err;
    printJson({ campaign: id, problems: [err.message] });
    return EXIT.PRECONDITION;
  }

  const rendered = renderPreview(campaign.content, name);
  const dir = path.join(output, 'campaigns', id);
  assertPathSafe(dir, { what: 'The preview directory' });
  const result = {
    campaign: id,
    subject: rendered.subject,
    preheader: rendered.preheader,
    sender: campaign.senderAlias,
    sender_address: maskEmail(campaign.content.from.email),
    warnings: [...campaign.warnings],
    problems: [],
    files: [
      writeFileInWorkspace(dir, 'preview.html', rendered.html, { workspace }),
      writeFileInWorkspace(dir, 'preview.txt', rendered.text, { workspace }),
    ],
  };
  if (campaign.content.text === null) result.warnings.push('No content.txt was provided. The text preview is empty.');
  if (json) printJson(result);
  else {
    printText(`Subject: ${result.subject}`);
    printText(`Preheader: ${result.preheader ?? '(none)'}`);
    printText(`Sender: ${result.sender} (${result.sender_address})`);
    for (const warning of result.warnings) printText(`Warning: ${warning}`);
    for (const file of result.files) printText(file);
  }
  return EXIT.OK;
}

export async function main(argv = process.argv.slice(2), root = repoRoot(), deps: SendDependencies = {}): Promise<number | void> {
  let commandIndex = 0;
  while (argv[commandIndex] === '--workspace' || argv[commandIndex]?.startsWith('--workspace=') || argv[commandIndex] === '--json') {
    commandIndex += argv[commandIndex] === '--workspace' ? 2 : 1;
  }
  const name = argv[commandIndex];
  const args = [...argv.slice(0, commandIndex), ...argv.slice(commandIndex + 1)];
  if (!COMMANDS.includes(name as Command)) throw new Error(`Usage: send <${COMMANDS.join('|')}> [campaign id] [options]`);
  const command = name as Command;
  const options: Parameters<typeof parseCliArgs>[1] = command === 'run' ? { plan: { type: 'string' }, confirm: { type: 'string' } } as const
    : command === 'init' ? { list: { type: 'string' }, sender: { type: 'string' } } as const
    : command === 'preview' ? { name: { type: 'string' } } as const
    : command === 'test' ? { to: { type: 'string' }, confirm: { type: 'boolean' } } as const
    : command === 'resolve' ? {
      batch: { type: 'string' }, test: { type: 'string' }, as: { type: 'string' },
      campaign: { type: 'string' }, confirm: { type: 'boolean' },
    } as const
    : command === 'cleanup' ? { confirm: { type: 'boolean' } } as const : {};
  const { values, positionals } = (() => {
    try {
      return parseCliArgs(args, options);
    } catch (err) {
      if (command === 'run' && err instanceof Error && /--(?:confirm|plan).*argument missing/i.test(err.message)) {
        throw new PreconditionError('send run requires --plan <plan id> and --confirm <next batch count>.');
      }
      if (command === 'resolve' && err instanceof Error && /--(?:batch|test|as|campaign).*argument missing/i.test(err.message)) {
        throw new PreconditionError(RESOLUTION_USAGE);
      }
      throw err;
    }
  })();
  const opts = { workspace: values.workspace as string | undefined, repoRoot: root };
  const { workspace, layout, warnings } = requireWorkspace(opts);
  printWarnings(warnings);
  const [id] = positionals;
  if (command === 'pull' ? positionals.length !== 0 : positionals.length !== 1 || !CAMPAIGN_ID.test(id!)) {
    throw new PreconditionError(command === 'pull' ? 'send pull takes no campaign id.' : 'Supply one valid campaign id.');
  }
  if ((command === 'test' || command === 'cleanup' || command === 'resolve') && values.confirm !== true) {
    throw new PreconditionError(`send ${command} requires --confirm after human approval.`);
  }
  const count = positiveInteger(values.confirm);
  if (command === 'run' && (count === undefined || typeof values.plan !== 'string' || !/^[a-f0-9]{16}$/.test(values.plan))) {
    throw new PreconditionError('send run requires --plan <plan id> and --confirm <next batch count>.');
  }
  const resolution = command === 'resolve' ? resolutionFor(values) : null;
  const aliases = typeof values.to === 'string' ? values.to.split(',') : [];
  if (command === 'test' && (!aliases.length || aliases.some((alias) => !ALIAS.test(alias)))) {
    throw new PreconditionError('Use --to with comma-separated configured aliases.');
  }

  return withWorkspaceLock(workspace, `send ${command}`, async () => {
    if (command === 'init') {
      const list = values.list ?? 'strict';
      const alias = values.sender ?? 'default';
      if (list !== 'strict' && list !== 'not_blocked') throw new PreconditionError('Use --list strict or not_blocked.');
      if (typeof alias !== 'string' || !ALIAS.test(alias)) throw new PreconditionError('Use --sender with a valid sender alias.');
      const files = scaffoldCampaign(workspace, id!, list, alias);
      const next = `send preview ${id}`;
      if (values.json) printJson({ campaign: id, files, next });
      else {
        for (const file of files) printText(file);
        printText(`Next: ${next}`);
      }
      return;
    }
    const config = loadConfig({ ...opts, workspace });
    if (command === 'preview') return previewCampaign(config, layout.output, id!, values.name as string | undefined, values.json === true);

    const db = openDb(layout.dbPath);
    const now = deps.now ?? (() => new Date());
    const fileEnv = () => deps.env ?? loadEnv(root);
    const senderFor = async (provider: string) => {
      const sender = await (deps.loadSender ?? loadSender)(provider);
      const source = fileEnv();
      const env = Object.fromEntries(sender.envKeys.map((key) => [key, Object.hasOwn(source, key) ? source[key] : undefined]));
      const ctx: SenderContext = {
        workspace, env, config: Object.hasOwn(config.providers, provider) ? config.providers[provider]! : {},
        fetch: deps.fetch ?? globalThis.fetch, now, log: (line) => printText(line, process.stderr),
      };
      return { sender, ctx, maskKey: source.MASK_HMAC_KEY };
    };
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'").get() ||
          !db.prepare("SELECT 1 FROM schema_migrations WHERE version = '0004_campaigns'").get()) {
        throw new PreconditionError('Send requires database migration 0004_campaigns.', 'Run clean-and-merge to apply it.');
      }
      if (command === 'pull') {
        const providers = db.prepare('SELECT DISTINCT provider FROM campaigns ORDER BY provider').all().map((row) => String(row.provider));
        const pulls = [];
        for (const provider of providers.length ? providers : ['brevo']) {
          const { sender, ctx } = await senderFor(provider);
          pulls.push(await pullSuppressions(db, sender, ctx));
        }
        if (values.json) printJson(pulls);
        else for (const pull of pulls) printText(`${pull.provider} suppression pull added ${pull.added} of ${pull.received} entries (${pull.invalid} invalid).`);
        return;
      }
      if (resolution) {
        const recorded = savedCampaign(db, id!);
        if ('campaign' in resolution) {
          const result = resolveCampaign(db, recorded, resolution.campaign, now());
          if (values.json) printJson(result);
          else printText(`${result.campaign} is ${result.status}.`);
        } else {
          const { sender, ctx } = await senderFor(recorded.provider);
          const result = await resolveDelivery(db, sender, ctx, id!, resolution);
          if (values.json) printJson(result);
          else printText(`${result.campaign} ${'batch' in resolution ? `batch ${resolution.batch}` : `test ${resolution.test}`} resolved as ${resolution.as}.`);
        }
        return;
      }
      if (command === 'cleanup' || command === 'status') {
        const recorded = savedCampaign(db, id!);
        const { sender, ctx } = await senderFor(recorded.provider);
        if (command === 'cleanup') {
          const result = await cleanup(db, sender, ctx, id!);
          if (values.json) printJson(result);
          else printText(`${result.campaign} checked ${result.reconciled} reconciled deliveries for cleanup.`);
        } else {
          const result = await reconcile(db, sender, ctx, recorded);
          if (values.json) printJson(result);
          else {
            printText(`${result.campaign} is ${result.status}. ${result.sent} sent.`);
            for (const [event, rate] of Object.entries(result.rates)) {
              printText(`${event}: ${rate === null ? 'unavailable' : (rate * 100).toFixed(2) + '%'}`);
            }
            for (const batch of result.batches) {
              printText(`Batch ${batch.batch_no} ${batch.state}${batch.reconciled_at ? ' (reconciled)' : ''}.`);
              if (batch.note) printText(`Batch ${batch.batch_no} provider list membership differs from the recorded count.`);
            }
            for (const test of result.tests) printText(`Test ${test.id}: ${test.state}${test.reconciled ? ' (reconciled)' : ''}`);
          }
        }
        return;
      }

      const campaign = readCampaign(workspace, id!, config);
      const { sender, ctx, maskKey } = await senderFor(campaign.provider);
      const operation = {
        db, sender, ctx, config, campaign, resolver: deps.resolver ?? createTxtResolver(), maskKey,
      };
      if (command === 'plan') {
        const result = await planCampaign(operation);
        if (values.json) printJson(result);
        else {
          printText(`${result.campaign} plan ${result.plan_id} for ${result.counts.audience} recipients on ${result.list}.`);
          printText(`Content hash ${result.content_hash}`);
          printText(`Audience hash ${result.audience_hash}`);
          for (const [index, size] of result.batches.entries()) {
            const batch = result.first_batch + index;
            printText(`Batch ${batch}: ${size}${batch === result.next_batch ? ' (next)' : ''}`);
          }
          printJson(result.counts);
          if (result.samples.length) printText(`Masked samples: ${result.samples.join(', ')}`);
          for (const problem of result.preflight.problems) printText(`Preflight problem: ${problem}`);
          for (const warning of result.preflight.warnings) printText(`Warning: ${warning}`);
          printText(result.plan_file);
        }
      } else {
        const result = command === 'test'
          ? await testCampaign(operation, aliases) : await runCampaign(operation, values.plan as string, count!);
        if (values.json) printJson(result);
        else printText(`${result.campaign} ${command} ${result.state} for ${result.recipients} recipients.`);
      }
    } finally {
      db.close();
    }
  });
}

if (import.meta.main) await runCli(main);
