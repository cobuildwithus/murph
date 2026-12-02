import { Cli, z } from 'incur'
import {
  emptyArgsSchema,
  withBaseOptions,
} from '@murphai/operator-config/command-helpers'
import {
  pathSchema,
  slugSchema,
} from '@murphai/operator-config/vault-cli-contracts'
import {
  knowledgeIndexRebuildResultSchema,
  knowledgeLintResultSchema,
  knowledgeLogTailResultSchema,
  knowledgeReadDegradationSchema,
  knowledgeShowResultSchema,
  knowledgeUpsertResultSchema,
  type KnowledgeListResult,
  type KnowledgePageReference,
  type KnowledgeSearchResult,
} from '@murphai/query'
import {
  createKnowledgeChallengeScoreCommandDefinition,
} from './knowledge-challenge-score.js'

const knowledgeCliPageReferenceSchema = z.object({
  slug: slugSchema,
  title: z.string().min(1),
  pageType: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  summary: z.string().min(1).optional(),
  compiledAt: z.string().min(1).optional(),
  librarySlugs: z.array(slugSchema).min(1).optional(),
  relatedSlugs: z.array(slugSchema).min(1).optional(),
  sourcePaths: z.array(pathSchema).min(1).optional(),
})

export const knowledgeCliListResultSchema = z.object({
  degradation: knowledgeReadDegradationSchema.optional(),
  pageType: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  limit: z.number().int().positive(),
  totalCount: z.number().int().nonnegative(),
  truncated: z.literal(true).optional(),
  pages: z.array(knowledgeCliPageReferenceSchema),
})

const knowledgeCliSearchHitSchema = knowledgeCliPageReferenceSchema.extend({
  matchedTerms: z.array(z.string().min(1)).min(1).optional(),
  snippet: z.string().min(1),
})

export const knowledgeCliSearchResultSchema = z.object({
  degradation: knowledgeReadDegradationSchema.optional(),
  query: z.string().min(1),
  pageType: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  total: z.number().int().nonnegative(),
  truncated: z.literal(true).optional(),
  hits: z.array(knowledgeCliSearchHitSchema),
})

function projectKnowledgePageReference(page: KnowledgePageReference) {
  return {
    slug: page.slug,
    title: page.title,
    ...(page.pageType !== null ? { pageType: page.pageType } : {}),
    ...(page.status !== null ? { status: page.status } : {}),
    ...(page.summary !== null ? { summary: page.summary } : {}),
    ...(page.compiledAt !== null ? { compiledAt: page.compiledAt } : {}),
    ...(page.librarySlugs.length > 0 ? { librarySlugs: page.librarySlugs } : {}),
    ...(page.relatedSlugs.length > 0 ? { relatedSlugs: page.relatedSlugs } : {}),
    ...(page.sourcePaths.length > 0 ? { sourcePaths: page.sourcePaths } : {}),
  }
}

function projectKnowledgeListResult(result: KnowledgeListResult) {
  return {
    ...(result.degradation !== null ? { degradation: result.degradation } : {}),
    ...(result.pageType !== null ? { pageType: result.pageType } : {}),
    ...(result.status !== null ? { status: result.status } : {}),
    limit: result.limit,
    totalCount: result.totalCount,
    ...(result.truncated ? { truncated: true as const } : {}),
    pages: result.pages.map(projectKnowledgePageReference),
  }
}

function projectKnowledgeSearchResult(result: KnowledgeSearchResult) {
  return {
    ...(result.degradation !== null ? { degradation: result.degradation } : {}),
    query: result.query,
    ...(result.pageType !== null ? { pageType: result.pageType } : {}),
    ...(result.status !== null ? { status: result.status } : {}),
    total: result.total,
    ...(result.truncated ? { truncated: true as const } : {}),
    hits: result.hits.map((hit) => ({
      ...projectKnowledgePageReference(hit),
      ...(hit.matchedTerms.length > 0 ? { matchedTerms: hit.matchedTerms } : {}),
      snippet: hit.snippet,
    })),
  }
}

export function registerKnowledgeCommands(cli: Cli.Cli) {
  const knowledge = Cli.create('knowledge', {
    description:
      'Manage and inspect Murph\'s non-canonical derived knowledge wiki under derived/knowledge/**.',
  })

  knowledge.command(
    'score-challenge',
    createKnowledgeChallengeScoreCommandDefinition(),
  )

  knowledge.command('upsert', {
    description:
      'Persist one assistant-authored derived knowledge page from local vault context and rebuild the knowledge index.',
    args: emptyArgsSchema,
    options: withBaseOptions({
      body: z
        .string()
        .min(1)
        .describe('Assistant-authored markdown body for the page. Do not include YAML frontmatter; Murph normalizes the heading plus generated related and sources sections.'),
      title: z
        .string()
        .min(1)
        .optional()
        .describe('Optional page title override.'),
      slug: slugSchema
        .optional()
        .describe('Optional stable page slug. Defaults to a slugified title or H1 heading.'),
      pageType: z
        .string()
        .min(1)
        .optional()
        .describe('Optional freeform page type such as concept, pattern, or protocol.'),
      status: z
        .string()
        .min(1)
        .optional()
        .describe('Optional page status such as active, draft, or archived.'),
      clearLibraryLinks: z
        .boolean()
        .optional()
        .describe('Clear any existing `librarySlugs` links before applying this upsert. Use this when a prior stable reference link is stale or should be removed.'),
      relatedSlug: z
        .array(slugSchema)
        .optional()
        .describe('Optional explicit related page slugs. Repeat --related-slug to add more; Murph also derives related slugs from body wikilinks.'),
      librarySlug: z
        .array(slugSchema)
        .optional()
        .describe('Optional stable `bank/library` entity slugs that this personal wiki page builds on. Repeat --library-slug to include multiple reference entities.'),
      sourcePath: z
        .array(pathSchema)
        .optional()
        .describe('Optional vault-relative source file paths, or absolute source file paths that still resolve inside the selected vault. Repeat --source-path to include multiple files. Derived/runtime paths such as derived/** and .runtime/** are rejected.'),
    }),
    output: knowledgeUpsertResultSchema,
    async run({ options }) {
      const { upsertKnowledgePage } = await import('@murphai/assistant-engine/knowledge')
      return upsertKnowledgePage({
        vault: options.vault,
        body: options.body,
        title: options.title,
        clearLibrarySlugs: options.clearLibraryLinks,
        slug: options.slug,
        pageType: options.pageType,
        librarySlugs: options.librarySlug,
        relatedSlugs: options.relatedSlug,
        status: options.status,
        sourcePaths: options.sourcePath,
      })
    },
  })

  knowledge.command('append-section', {
    description:
      'Append or prepend one markdown section to a derived knowledge page, creating the page if needed, then rebuild the knowledge index.',
    args: z.object({
      slug: slugSchema.describe('Knowledge page slug to append to.'),
      heading: z
        .string()
        .min(1)
        .describe('Markdown section heading to add. The page rejects duplicate level-two section headings.'),
    }),
    options: withBaseOptions({
      body: z
        .string()
        .min(1)
        .describe('Markdown body for the new section. Do not include YAML frontmatter.'),
      title: z
        .string()
        .min(1)
        .optional()
        .describe('Optional page title when creating the page. Existing page titles are preserved.'),
      position: z
        .enum(['prepend', 'append'])
        .default('prepend')
        .describe('Where to place the new section in the page body.'),
      sourcePath: z
        .array(pathSchema)
        .optional()
        .describe('Optional vault-relative source file paths, or absolute source file paths that still resolve inside the selected vault. Repeat --source-path to include multiple files. Derived/runtime paths such as derived/** and .runtime/** are rejected.'),
    }),
    output: knowledgeUpsertResultSchema,
    async run({ args, options }) {
      const { appendKnowledgePageSection } = await import('@murphai/assistant-engine/knowledge')
      return appendKnowledgePageSection({
        vault: options.vault,
        body: options.body,
        heading: args.heading,
        position: options.position,
        slug: args.slug,
        sourcePaths: options.sourcePath,
        title: options.title,
      })
    },
  })

  knowledge.command('list', {
    description: 'List derived knowledge pages currently saved under derived/knowledge/pages/**.',
    args: emptyArgsSchema,
    options: withBaseOptions({
      pageType: z
        .string()
        .min(1)
        .optional()
        .describe('Optional page-type filter.'),
      status: z
        .string()
        .min(1)
        .optional()
        .describe('Optional status filter.'),
      limit: z
        .number()
        .int()
        .positive()
        .max(200)
        .default(10)
        .describe('Maximum number of knowledge pages to return.'),
    }),
    output: knowledgeCliListResultSchema,
    async run({ options }) {
      const { listKnowledgePages } = await import('@murphai/assistant-engine/knowledge')
      return projectKnowledgeListResult(await listKnowledgePages({
        vault: options.vault,
        pageType: options.pageType,
        status: options.status,
        limit: options.limit,
      }))
    },
  })

  knowledge.command('search', {
    description:
      'Search derived knowledge pages by lexical match across titles, summaries, body text, related slugs, and source paths.',
    args: z.object({
      query: z
        .string()
        .min(1)
        .describe('Search query for the saved knowledge wiki.'),
    }),
    options: withBaseOptions({
      pageType: z
        .string()
        .min(1)
        .optional()
        .describe('Optional page-type filter.'),
      status: z
        .string()
        .min(1)
        .optional()
        .describe('Optional status filter.'),
      limit: z
        .number()
        .int()
        .positive()
        .max(200)
        .default(10)
        .describe('Maximum number of knowledge search hits to return.'),
    }),
    output: knowledgeCliSearchResultSchema,
    async run({ args, options }) {
      const { searchKnowledgePages } = await import('@murphai/assistant-engine/knowledge')
      return projectKnowledgeSearchResult(await searchKnowledgePages({
        vault: options.vault,
        query: args.query,
        limit: options.limit,
        pageType: options.pageType,
        status: options.status,
      }))
    },
  })

  knowledge.command('show', {
    description: 'Show one derived knowledge page body, metadata, and revision digest. Use --raw to also include the exact stored Markdown.',
    args: z.object({
      slug: slugSchema.describe('Knowledge page slug to inspect.'),
    }),
    options: withBaseOptions({
      raw: z
        .boolean()
        .optional()
        .describe('Also include the exact stored Markdown, including YAML frontmatter, in page.markdown.'),
      ifExists: z
        .boolean()
        .optional()
        .describe('For an optional page, return `page: null` instead of failing when no derived page exists for the slug. Fails instead when any invalid page leaves absence unconfirmed, and for unreadable, duplicate, or reserved pages.'),
    }),
    output: knowledgeShowResultSchema,
    async run({ args, options }) {
      const { getKnowledgePage, getKnowledgePageIfExists } = await import('@murphai/assistant-engine/knowledge')
      const input = {
        vault: options.vault,
        slug: args.slug,
      }
      const result = await (options.ifExists === true
        ? getKnowledgePageIfExists(input)
        : getKnowledgePage(input))
      if (result.page === null) return { page: null }
      const { page } = result
      return {
        ...(result.degradation === null ? {} : { degradation: result.degradation }),
        page: {
          slug: page.slug,
          title: page.title,
          pageType: page.pageType,
          status: page.status,
          ...(page.librarySlugs.length > 0 ? { librarySlugs: page.librarySlugs } : {}),
          ...(page.relatedSlugs.length > 0 ? { relatedSlugs: page.relatedSlugs } : {}),
          ...(page.sourcePaths.length > 0 ? { sourcePaths: page.sourcePaths } : {}),
          body: page.body,
          pageRevisionDigest: page.pageRevisionDigest,
          ...(options.raw === true ? { markdown: page.markdown } : {}),
        },
      }
    },
  })

  knowledge.command('lint', {
    description:
      'Run deterministic health checks over derived knowledge pages: missing sources, missing related pages, parse failures, and other structural problems.',
    args: emptyArgsSchema,
    options: withBaseOptions(),
    output: knowledgeLintResultSchema,
    async run({ options }) {
      const { lintKnowledgePages } = await import('@murphai/assistant-engine/knowledge')
      return lintKnowledgePages({
        vault: options.vault,
      })
    },
  })

  const log = Cli.create('log', {
    description: 'Inspect the append-only derived knowledge activity log.',
  })

  log.command('tail', {
    description: 'Show the latest derived knowledge write-log entries in descending occurredAt order.',
    args: emptyArgsSchema,
    options: withBaseOptions({
      limit: z.number().int().positive().max(200).default(10),
    }),
    output: knowledgeLogTailResultSchema,
    async run({ options }) {
      const { tailKnowledgeLog } = await import('@murphai/assistant-engine/knowledge')
      return tailKnowledgeLog({
        vault: options.vault,
        limit: options.limit,
      })
    },
  })

  const index = Cli.create('index', {
    description: 'Rebuild the derived knowledge markdown index.',
  })

  index.command('rebuild', {
    description: 'Rebuild derived/knowledge/index.md from the current knowledge pages.',
    args: emptyArgsSchema,
    options: withBaseOptions(),
    output: knowledgeIndexRebuildResultSchema,
    async run({ options }) {
      const { rebuildKnowledgeIndex } = await import('@murphai/assistant-engine/knowledge')
      return rebuildKnowledgeIndex({
        vault: options.vault,
      })
    },
  })

  knowledge.command(log)
  knowledge.command(index)
  cli.command(knowledge)
}
