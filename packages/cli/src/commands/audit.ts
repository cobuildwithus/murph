import { Cli, z } from 'incur'
import { AUDIT_STATUSES, integrationIngestRecordSchema } from '@murphai/contracts'
import {
  emptyArgsSchema,
  withBaseOptions,
} from '@murphai/operator-config/command-helpers'
import {
  localDateSchema,
  pathSchema,
  recordListEntitySchema,
  recordShowResultSchema,
} from '@murphai/operator-config/vault-cli-contracts'
import {
  type AuditSortOrder,
  listAudits,
  showAudit,
} from './audit-command-helpers.js'
import type { VaultServices } from '@murphai/vault-usecases'
import { assertOrderedDateRange } from './command-factory-primitives.js'
import {
  projectRecordListEntity,
  projectRecordShowResult,
} from './record-read-projection.js'
import { assertInitializedVaultRoot } from './vault-root-validation.js'

const auditIdSchema = z
  .string()
  .regex(/^aud_[0-9A-Za-z]+$/u, 'Expected a canonical audit id in aud_* form.')

const auditListItemSchema = recordListEntitySchema.extend({
  action: z.string().min(1).nullable(),
  actor: z.string().min(1).nullable(),
  status: z.string().min(1).nullable(),
  commandName: z.string().min(1).nullable(),
  summary: z.string().min(1).nullable(),
})

const auditListResultSchema = z.object({
  vault: pathSchema,
  filters: z.object({
    action: z.string().min(1).nullable(),
    actor: z.string().min(1).nullable(),
    status: z.string().min(1).nullable(),
    from: localDateSchema.nullable(),
    to: localDateSchema.nullable(),
    sort: z.enum(['asc', 'desc']),
    limit: z.number().int().positive().max(200),
  }),
  items: z.array(auditListItemSchema),
  count: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).nullable(),
})

export function registerAuditCommands(
  cli: Cli.Cli,
  _services: VaultServices,
) {
  const audit = Cli.create('audit', {
    description: 'Audit inspection commands routed through the query read model.',
  })

  audit.command('receipt', {
    description: 'Inspect one automatic import receipt, including evidence, outputs and publication counts.',
    args: z.object({ id: z.string().regex(/^xfm_[0-9A-Za-z]+$/u) }),
    options: withBaseOptions(),
    output: z.object({
      vault: pathSchema,
      receipt: z.object({ relativePath: pathSchema, record: integrationIngestRecordSchema }).nullable(),
    }),
    async run({ args, options }) {
      await assertInitializedVaultRoot(options.vault)
      const { readIntegrationIngestById } = await import('@murphai/core')
      return { vault: options.vault, receipt: await readIntegrationIngestById(options.vault, args.id) }
    },
  })

  audit.command('show', {
    description: 'Show one audit record by canonical audit id.',
    args: z.object({
      id: auditIdSchema.describe('Audit record id such as aud_<ULID>.'),
    }),
    options: withBaseOptions(),
    output: recordShowResultSchema,
    async run({ args, options }) {
      return projectRecordShowResult({
        vault: options.vault,
        entity: await showAudit(options.vault, args.id),
      })
    },
  })

  audit.command('list', {
    description: 'List audit records with optional action, actor, status, and date filters.',
    args: emptyArgsSchema,
    options: withBaseOptions({
      action: z
        .string()
        .min(1)
        .optional()
        .describe('Optional audit action filter such as validate, samples_import_csv, or goal_update.'),
      actor: z
        .string()
        .min(1)
        .optional()
        .describe('Optional audit actor filter such as cli, assistant, import, or system.'),
      status: z
        .enum(AUDIT_STATUSES)
        .optional()
        .describe('Optional audit status filter: success or failure.'),
      from: localDateSchema
        .optional()
        .describe('Inclusive lower occurredAt date bound in YYYY-MM-DD form.'),
      to: localDateSchema
        .optional()
        .describe('Inclusive upper occurredAt date bound in YYYY-MM-DD form.'),
      sort: z
        .enum(['asc', 'desc'])
        .default('desc')
        .describe('Sort audit records by occurredAt in ascending or descending order.'),
      limit: z
        .number()
        .int()
        .positive()
        .max(200)
        .default(10)
        .describe('Maximum number of audit records to return.'),
    }),
    output: auditListResultSchema,
    async run({ options }) {
      assertOrderedDateRange(options.from, options.to)
      return listAuditRecords(options.vault, {
        action: options.action,
        actor: options.actor,
        from: options.from,
        limit: options.limit,
        sort: options.sort as AuditSortOrder,
        status: options.status,
        to: options.to,
      })
    },
  })

  audit.command('tail', {
    description: 'Show the latest audit records in descending occurredAt order.',
    args: emptyArgsSchema,
    options: withBaseOptions({
      limit: z
        .number()
        .int()
        .positive()
        .max(200)
        .default(10)
        .describe('Maximum number of recent audit records to return.'),
    }),
    output: auditListResultSchema,
    async run({ options }) {
      return listAuditRecords(options.vault, {
        limit: options.limit,
        sort: 'desc',
      })
    },
  })

  cli.command(audit)
}

async function listAuditRecords(
  vaultRoot: string,
  filters: {
    action?: string
    actor?: string
    from?: string
    limit: number
    sort: AuditSortOrder
    status?: string
    to?: string
  },
) {
  const items = await listAudits(vaultRoot, filters)

  return {
    vault: vaultRoot,
    filters: {
      action: filters.action ?? null,
      actor: filters.actor ?? null,
      status: filters.status ?? null,
      from: filters.from ?? null,
      to: filters.to ?? null,
      sort: filters.sort,
      limit: filters.limit,
    },
    items: items.map((item) => ({
      ...projectRecordListEntity(item),
      action: item.action,
      actor: item.actor,
      status: item.status,
      commandName: item.commandName,
      summary: item.summary,
    })),
    count: items.length,
    nextCursor: null,
  }
}
