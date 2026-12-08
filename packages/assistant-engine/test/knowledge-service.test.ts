import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as knowledgeQuery from '@murphai/query'
import { setTimeout as sleep } from 'node:timers/promises'
import { brotliCompressSync, gzipSync } from 'node:zlib'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DERIVED_KNOWLEDGE_LOG_PATH,
  DERIVED_KNOWLEDGE_PAGES_ROOT,
  type DerivedKnowledgeGraph,
  type DerivedKnowledgeNode,
} from '@murphai/query'
import { VaultCliError } from '@murphai/operator-config/vault-cli-errors'

import { buildKnowledgeMarkdown } from '../src/knowledge/documents.ts'
import {
  appendKnowledgePageSection,
  assertKnowledgeSourcePathAllowed,
  getKnowledgePage,
  getKnowledgePageIfExists,
  lintKnowledgePages,
  listKnowledgePages,
  requireUniqueKnowledgePageBySlug,
  rebuildKnowledgeIndex,
  searchKnowledgePages,
  tailKnowledgeLog,
  upsertKnowledgePage,
} from '../src/knowledge/service.ts'

const cleanupPaths: string[] = []

afterEach(async () => {
  await Promise.all(
    cleanupPaths.splice(0).map(async (targetPath) => {
      await rm(targetPath, { recursive: true, force: true })
    }),
  )
})

describe('knowledge service helpers', () => {
  it('rejects blank knowledge search queries', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-empty-search-')
    await expect(searchKnowledgePages({ query: '   ', vault: vaultRoot }))
      .rejects.toMatchObject({ code: 'knowledge_search_query_required' })
  })

  it('rejects duplicate slugs with action-specific guidance and page-path context', () => {
    const graph = createKnowledgeGraph([
      createKnowledgeNode({
        relativePath: 'derived/knowledge/pages/sleep.md',
        slug: 'sleep',
      }),
      createKnowledgeNode({
        relativePath: 'derived/knowledge/pages/sleep-duplicate.md',
        slug: 'sleep',
      }),
    ])

    let thrown: unknown
    try {
      requireUniqueKnowledgePageBySlug(graph, 'sleep', 'upsert')
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(VaultCliError)
    expect(thrown).toMatchObject({
      code: 'knowledge_duplicate_slug',
      context: {
        slug: 'sleep',
        pagePaths: [
          'derived/knowledge/pages/sleep.md',
          'derived/knowledge/pages/sleep-duplicate.md',
        ],
      },
      message: expect.stringContaining('cannot be upserted safely'),
    })

    expect(() => requireUniqueKnowledgePageBySlug(graph, 'sleep', 'get')).toThrowError(
      expect.objectContaining({
        message: expect.stringContaining('cannot be shown safely'),
      }),
    )
    expect(() => requireUniqueKnowledgePageBySlug(graph, 'sleep', 'reload')).toThrowError(
      expect.objectContaining({
        message: expect.stringContaining('cannot be reloaded safely'),
      }),
    )
  })

  it('allows only vault-relative knowledge source paths outside derived and runtime roots', () => {
    expect(() => assertKnowledgeSourcePathAllowed('journal/notes.md')).not.toThrow()
    expect(() => assertKnowledgeSourcePathAllowed('notes\\sleep.md')).not.toThrow()

    expectKnowledgeSourcePathError('/absolute/path.md', 'knowledge_invalid_source_path')
    expectKnowledgeSourcePathError('../escape.md', 'knowledge_invalid_source_path')
    expectKnowledgeSourcePathError('C:/vault/file.md', 'knowledge_invalid_source_path')
    expectKnowledgeSourcePathError('derived/knowledge/pages/sleep.md', 'knowledge_forbidden_source_path')
    expectKnowledgeSourcePathError('Derived/knowledge/pages/sleep.md', 'knowledge_forbidden_source_path')
    expectKnowledgeSourcePathError('.runtime/cache/file.md', 'knowledge_forbidden_source_path')
    expectKnowledgeSourcePathError('.Runtime/cache/file.md', 'knowledge_forbidden_source_path')
    expectKnowledgeSourcePathError('assistant-state/memory.md', 'knowledge_forbidden_source_path')
    expectKnowledgeSourcePathError('Assistant-State/memory.md', 'knowledge_forbidden_source_path')
  })

  it('tails knowledge log entries newest-first, clamps the limit, and treats a missing log as empty', async () => {
    const vaultRoot = await createTempDirectory('murph-knowledge-service-')
    const markdown = [
      '# Derived knowledge log',
      '',
      '_Append-only record of assistant-authored derived wiki writes._',
      '',
      '## [2026-04-07T09:00:00.000Z] upsert | Sleep',
      '',
      '- slug: `sleep`',
      '',
      '## [2026-04-08T10:00:00.000Z] upsert | Hydration',
      '',
      '- slug: `hydration`',
    ].join('\n')

    const latestOnly = await tailKnowledgeLog(
      { vault: vaultRoot, limit: 0 },
      {
        readTextFile: async () => markdown,
      },
    )
    expect(latestOnly).toEqual({
      count: 1,
      entries: [
        {
          action: 'upsert',
          block: ['## [2026-04-08T10:00:00.000Z] upsert | Hydration', '', '- slug: `hydration`'].join('\n'),
          occurredAt: '2026-04-08T10:00:00.000Z',
          title: 'Hydration',
        },
      ],
      limit: 1,
      logPath: DERIVED_KNOWLEDGE_LOG_PATH,
      vault: vaultRoot,
    })

    await expect(tailKnowledgeLog(
      { limit: Number.NaN, vault: vaultRoot },
      { readTextFile: async () => 'this markdown has no structured log headings' },
    )).resolves.toEqual({
      count: 0,
      entries: [],
      limit: 20,
      logPath: DERIVED_KNOWLEDGE_LOG_PATH,
      vault: vaultRoot,
    })

    const missingLog = await tailKnowledgeLog(
      { vault: vaultRoot, limit: 5 },
      {
        readTextFile: async () => {
          const error = new Error('missing') as NodeJS.ErrnoException
          error.code = 'ENOENT'
          throw error
        },
      },
    )
    expect(missingLog).toEqual({
      count: 0,
      entries: [],
      limit: 5,
      logPath: DERIVED_KNOWLEDGE_LOG_PATH,
      vault: vaultRoot,
    })

    await expect(
      tailKnowledgeLog(
        { vault: vaultRoot, limit: 5 },
        {
          readTextFile: async () => {
            throw new Error('permission denied')
          },
        },
      ),
    ).rejects.toThrow('permission denied')
  })

  it('upserts a page into the vault, merges existing sources, and appends the knowledge log', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-upsert-')
    await writeVaultFile(vaultRoot, 'journal/existing.md', 'Existing evidence.\n')
    await writeVaultFile(vaultRoot, 'journal/new.md', 'New evidence.\n')
    await writeKnowledgePage(
      vaultRoot,
      'hydration',
      buildKnowledgeMarkdown({
        body: 'Hydration helps.',
        compiledAt: '2026-04-07T09:00:00.000Z',
        librarySlugs: [],
        pageType: 'concept',
        relatedSlugs: [],
        slug: 'hydration',
        sourcePaths: ['journal/existing.md'],
        status: 'active',
        summary: 'Hydration helps.',
        title: 'Hydration',
      }),
    )

    const validationReads = vi.spyOn(knowledgeQuery, 'readDerivedKnowledgeGraphWithIssues')
    const rebuildReads = vi.spyOn(knowledgeQuery, 'readDerivedKnowledgeGraph')
    const result = await upsertKnowledgePage(
      {
        body: 'Hydration supports recovery and references [[sleep]].',
        slug: 'hydration',
        sourcePaths: ['journal/new.md'],
        vault: vaultRoot,
      },
      {
        now: () => new Date('2026-04-08T12:00:00.000Z'),
        readTextFile: async (filePath) => await readFile(filePath, 'utf8'),
        saveText: async ({ relativePath, content }) => {
          await writeVaultFile(vaultRoot, relativePath, content)
        },
      },
    )

    expect(validationReads).toHaveBeenCalledTimes(2)
    expect(rebuildReads).toHaveBeenCalledTimes(1)
    validationReads.mockRestore()
    rebuildReads.mockRestore()
    expect(result).toMatchObject({
      bodyLength: 'Hydration supports recovery and references [[sleep]].'.length,
      indexPath: 'derived/knowledge/index.md',
      page: {
        pagePath: 'derived/knowledge/pages/hydration.md',
        relatedSlugs: ['sleep'],
        slug: 'hydration',
        sourcePaths: ['journal/existing.md', 'journal/new.md'],
        title: 'Hydration',
      },
      savedAt: '2026-04-08T12:00:00.000Z',
      vault: vaultRoot,
    })

    const savedPage = await readFile(
      path.join(vaultRoot, DERIVED_KNOWLEDGE_PAGES_ROOT, 'hydration.md'),
      'utf8',
    )
    expect(savedPage).toContain('compiledAt: 2026-04-08T12:00:00.000Z')
    expect(savedPage).toContain('- journal/existing.md')
    expect(savedPage).toContain('- journal/new.md')
    expect(savedPage).toContain('- sleep')

    const savedLog = await readFile(path.join(vaultRoot, DERIVED_KNOWLEDGE_LOG_PATH), 'utf8')
    expect(savedLog).toContain('## [2026-04-08T12:00:00.000Z] upsert | Hydration')
    expect(savedLog).toContain('- slug: `hydration`')
  })

  it('rejects a guarded upsert when the canonical page changed after its read', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-guarded-upsert-')
    const original = buildKnowledgeMarkdown({
      body: 'Original challenge state.',
      compiledAt: '2026-08-09T10:00:00.000Z',
      librarySlugs: [],
      pageType: 'challenge',
      relatedSlugs: [],
      slug: 'weird-health-week',
      sourcePaths: [],
      status: 'active',
      summary: 'Original challenge state.',
      title: 'Weird Health Week',
    })
    await writeKnowledgePage(
      vaultRoot,
      'weird-health-week',
      original,
    )
    const read = await getKnowledgePage({
      slug: 'weird-health-week',
      vault: vaultRoot,
    })
    await writeKnowledgePage(
      vaultRoot,
      'weird-health-week',
      buildKnowledgeMarkdown({
        body: 'A concurrent ruling won the page.',
        compiledAt: '2026-08-09T10:01:00.000Z',
        librarySlugs: [],
        pageType: 'challenge',
        relatedSlugs: [],
        slug: 'weird-health-week',
        sourcePaths: [],
        status: 'active',
        summary: 'A concurrent ruling won the page.',
        title: 'Weird Health Week',
      }),
    )

    await expect(upsertKnowledgePage(
      {
        body: 'A stale standings snapshot must not overwrite the ruling.',
        expectedMarkdown: read.page.markdown,
        slug: 'weird-health-week',
        vault: vaultRoot,
      },
      {
        readTextFile: async (filePath) => await readFile(filePath, 'utf8'),
        saveText: async ({ relativePath, content }) => {
          await writeVaultFile(vaultRoot, relativePath, content)
        },
      },
    )).rejects.toMatchObject({
      code: 'knowledge_page_conflict',
    })
    const current = await getKnowledgePage({
      slug: 'weird-health-week',
      vault: vaultRoot,
    })
    expect(current.page.body).toContain('A concurrent ruling won the page.')
    expect(current.page.body).not.toContain('stale standings snapshot')
  })

  it('parses every returned page field from the same exact Markdown read', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-exact-read-')
    const revisionA = buildKnowledgeMarkdown({
      body: 'Revision A body.',
      compiledAt: '2026-08-09T10:00:00.000Z',
      librarySlugs: ['revision-a-library'],
      pageType: 'challenge',
      relatedSlugs: ['revision-a-related'],
      slug: 'weird-health-week',
      sourcePaths: ['journal/revision-a.md'],
      status: 'active',
      summary: 'Revision A summary.',
      title: 'Revision A title',
    })
    const revisionB = buildKnowledgeMarkdown({
      body: 'Revision B body.',
      compiledAt: '2026-08-09T10:01:00.000Z',
      librarySlugs: ['revision-b-library'],
      pageType: 'challenge-final',
      relatedSlugs: ['revision-b-related'],
      slug: 'weird-health-week',
      sourcePaths: ['journal/revision-b.md'],
      status: 'settled',
      summary: 'Revision B summary.',
      title: 'Revision B title',
    })
    await writeKnowledgePage(vaultRoot, 'weird-health-week', revisionA)

    let exactReadCount = 0
    const read = await getKnowledgePage(
      {
        slug: 'weird-health-week',
        vault: vaultRoot,
      },
      {
        readTextFile: async (filePath) => {
          exactReadCount += 1
          await writeFile(filePath, revisionB, 'utf8')
          return await readFile(filePath, 'utf8')
        },
      },
    )

    expect(exactReadCount).toBe(1)
    expect(read.page).toMatchObject({
      compiledAt: '2026-08-09T10:01:00.000Z',
      librarySlugs: ['revision-b-library'],
      pageType: 'challenge-final',
      relatedSlugs: ['revision-b-related'],
      sourcePaths: ['journal/revision-b.md'],
      status: 'settled',
      summary: 'Revision B summary.',
      title: 'Revision B title',
    })
    expect(read.page.body).toContain('Revision B body.')
    expect(read.page.body).not.toContain('Revision A body.')
    expect(read.page.markdown).toBe(revisionB)
  })

  it('appends dated sections to one knowledge page and rejects duplicate headings', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-append-section-')
    await writeVaultFile(vaultRoot, 'journal/first.md', 'First evidence.\n')
    await writeVaultFile(vaultRoot, 'journal/second.md', 'Second evidence.\n')

    const created = await appendKnowledgePageSection(
      {
        body: 'First observation references [[sleep]].',
        heading: '2026-06-17',
        slug: 'weekly-health-insights',
        sourcePaths: ['journal/first.md'],
        title: 'Weekly health insights',
        vault: vaultRoot,
      },
      {
        now: () => new Date('2026-06-17T13:30:00.000Z'),
        readTextFile: async (filePath) => await readFile(filePath, 'utf8'),
        saveText: async ({ relativePath, content }) => {
          await writeVaultFile(vaultRoot, relativePath, content)
        },
      },
    )

    expect(created).toMatchObject({
      bodyLength: 'First observation references [[sleep]].'.length,
      page: {
        pagePath: 'derived/knowledge/pages/weekly-health-insights.md',
        relatedSlugs: ['sleep'],
        slug: 'weekly-health-insights',
        sourcePaths: ['journal/first.md'],
        title: 'Weekly health insights',
      },
      savedAt: '2026-06-17T13:30:00.000Z',
    })

    const appended = await appendKnowledgePageSection(
      {
        body: 'Second observation.',
        heading: '2026-06-24',
        slug: 'weekly-health-insights',
        sourcePaths: ['journal/second.md'],
        vault: vaultRoot,
      },
      {
        now: () => new Date('2026-06-24T13:30:00.000Z'),
        readTextFile: async (filePath) => await readFile(filePath, 'utf8'),
        saveText: async ({ relativePath, content }) => {
          await writeVaultFile(vaultRoot, relativePath, content)
        },
      },
    )

    expect(appended.page.sourcePaths).toEqual([
      'journal/first.md',
      'journal/second.md',
    ])

    const shown = await getKnowledgePage({
      slug: 'weekly-health-insights',
      vault: vaultRoot,
    })
    expect(shown.page.body.indexOf('## 2026-06-24')).toBeLessThan(
      shown.page.body.indexOf('## 2026-06-17'),
    )
    expect(shown.page.body).toContain('Second observation.')
    expect(shown.page.body).toContain('First observation references [[sleep]].')

    await expect(
      appendKnowledgePageSection({
        body: 'Duplicate observation.',
        heading: '2026-06-24',
        slug: 'weekly-health-insights',
        vault: vaultRoot,
      }),
    ).rejects.toMatchObject({
      code: 'knowledge_section_already_exists',
      context: {
        heading: '2026-06-24',
        pagePath: 'derived/knowledge/pages/weekly-health-insights.md',
        slug: 'weekly-health-insights',
      },
    })

    const afterDuplicate = await getKnowledgePage({
      slug: 'weekly-health-insights',
      vault: vaultRoot,
    })
    expect(afterDuplicate.page.body).not.toContain('Duplicate observation.')

    const savedLog = await readFile(path.join(vaultRoot, DERIVED_KNOWLEDGE_LOG_PATH), 'utf8')
    expect(savedLog).toContain('## [2026-06-17T13:30:00.000Z] append-section | Weekly health insights')
    expect(savedLog).toContain('## [2026-06-24T13:30:00.000Z] append-section | Weekly health insights')
  })

  it.each([
    { suffix: '.gz', compress: gzipSync },
    { suffix: '.br', compress: brotliCompressSync },
  ])('keeps knowledge sources usable after $suffix ledger compression', async ({ suffix, compress }) => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-compressed-')
    const sourcePath = 'ledger/events/2024/2024-01.jsonl'
    const sourceText = '{"synthetic":true}\n'
    await writeVaultFile(vaultRoot, sourcePath, sourceText)
    await writeVaultFile(vaultRoot, 'journal/new.md', 'New evidence.\n')
    const dependencies = {
      saveText: async ({ relativePath, content }: { relativePath: string; content: string }) => {
        await writeVaultFile(vaultRoot, relativePath, content)
      },
    }
    const created = await appendKnowledgePageSection({
      vault: vaultRoot,
      slug: 'research-history',
      title: 'Research history',
      heading: 'First finding',
      body: 'Original finding.',
      sourcePaths: [sourcePath],
    }, dependencies)

    await writeFile(path.join(vaultRoot, `${sourcePath}${suffix}`), compress(sourceText))
    await unlink(path.join(vaultRoot, sourcePath))

    expect((await lintKnowledgePages({ vault: vaultRoot })).problems).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'missing_source_path' })]),
    )
    const appended = await appendKnowledgePageSection({
      vault: vaultRoot,
      slug: created.page.slug,
      heading: 'Second finding',
      body: 'New finding.',
      sourcePaths: ['journal/new.md'],
    }, dependencies)
    expect(appended.page.sourcePaths).toEqual([sourcePath, 'journal/new.md'])
    const shown = await getKnowledgePage({ vault: vaultRoot, slug: created.page.slug })
    expect(shown.page.body).toContain('Original finding.')
    expect(shown.page.body).toContain('New finding.')

    const updated = await upsertKnowledgePage({
      vault: vaultRoot,
      slug: created.page.slug,
      body: 'Revised findings.',
      sourcePaths: ['journal/new.md'],
    }, dependencies)
    expect(updated.page.sourcePaths).toEqual([sourcePath, 'journal/new.md'])
    const newPage = await upsertKnowledgePage({
      vault: vaultRoot,
      slug: 'new-research',
      body: 'Another finding from the archived evidence.',
      sourcePaths: [sourcePath],
    }, dependencies)
    expect(newPage.page.sourcePaths).toEqual([sourcePath])
    await expect(readFile(path.join(vaultRoot, sourcePath))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(path.join(vaultRoot, `${sourcePath}${suffix}`))).toEqual(compress(sourceText))
  })

  it.each(['missing', 'directory', 'symlink', 'ambiguous', 'non-ledger'] as const)(
    'rejects a %s source without changing the knowledge page',
    async (invalidSource) => {
      const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-invalid-source-')
      const sourcePath = invalidSource === 'non-ledger'
        ? 'journal/notes.jsonl'
        : 'ledger/events/2024/2024-01.jsonl'
      await writeVaultFile(vaultRoot, sourcePath, '{"synthetic":true}\n')
      const dependencies = {
        saveText: async ({ relativePath, content }: { relativePath: string; content: string }) => {
          await writeVaultFile(vaultRoot, relativePath, content)
        },
      }
      const created = await upsertKnowledgePage({
        vault: vaultRoot,
        slug: 'research-history',
        body: 'Original finding.',
        sourcePaths: [sourcePath],
      }, dependencies)
      const before = await readFile(path.join(vaultRoot, created.page.pagePath), 'utf8')
      await unlink(path.join(vaultRoot, sourcePath))
      const archivedPath = path.join(vaultRoot, `${sourcePath}.br`)
      if (invalidSource === 'directory') {
        await mkdir(archivedPath)
      } else if (invalidSource === 'symlink') {
        const outside = await createTempDirectory('murph-knowledge-outside-')
        await writeFile(path.join(outside, 'source.br'), brotliCompressSync('{"synthetic":true}\n'))
        await symlink(path.join(outside, 'source.br'), archivedPath)
      } else if (invalidSource === 'ambiguous') {
        await writeFile(archivedPath, brotliCompressSync('{"synthetic":true}\n'))
        await writeVaultFile(vaultRoot, sourcePath, '{"synthetic":true}\n')
      } else if (invalidSource === 'non-ledger') {
        await writeFile(archivedPath, brotliCompressSync('{"synthetic":true}\n'))
      }

      expect((await lintKnowledgePages({ vault: vaultRoot })).problems).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'missing_source_path' })]),
      )
      await expect(appendKnowledgePageSection({
        vault: vaultRoot,
        slug: created.page.slug,
        heading: 'Blocked finding',
        body: 'Must not persist.',
      }, dependencies)).rejects.toMatchObject({ code: 'knowledge_source_unreadable' })
      await expect(upsertKnowledgePage({
        vault: vaultRoot,
        slug: created.page.slug,
        body: 'Must not persist.',
      }, dependencies)).rejects.toMatchObject({ code: 'knowledge_source_unreadable' })
      expect(await readFile(path.join(vaultRoot, created.page.pagePath), 'utf8')).toBe(before)
    },
  )

  it('does not overwrite an existing slug path that cannot be loaded for append-section', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-append-unloadable-')
    await writeKnowledgePage(
      vaultRoot,
      'weekly-health-insights',
      ['---', 'slug: weekly-health-insights: invalid', '---', '', '# Broken page', ''].join('\n'),
    )

    await expect(
      appendKnowledgePageSection({
        body: 'Replacement observation.',
        heading: '2026-06-17',
        slug: 'weekly-health-insights',
        vault: vaultRoot,
      }),
    ).rejects.toMatchObject({
      code: 'knowledge_page_not_loadable',
      context: {
        pagePath: 'derived/knowledge/pages/weekly-health-insights.md',
        slug: 'weekly-health-insights',
      },
    })

    const unchanged = await readFile(
      path.join(vaultRoot, DERIVED_KNOWLEDGE_PAGES_ROOT, 'weekly-health-insights.md'),
      'utf8',
    )
    expect(unchanged).toContain('slug: weekly-health-insights: invalid')
    expect(unchanged).not.toContain('Replacement observation.')
  })

  it('renders knowledge log fields as single-line text', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-log-inline-')

    await upsertKnowledgePage(
      {
        body: 'Hydration supports recovery.',
        slug: 'hydration',
        title: 'Hydration\n## [2026-04-08T00:00:00.000Z] forged | Entry',
        vault: vaultRoot,
      },
      {
        now: () => new Date('2026-04-08T12:00:00.000Z'),
        readTextFile: async (filePath) => await readFile(filePath, 'utf8'),
        saveText: async ({ relativePath, content }) => {
          await writeVaultFile(vaultRoot, relativePath, content)
        },
      },
    )

    const tailed = await tailKnowledgeLog({ vault: vaultRoot, limit: 5 })
    expect(tailed.entries).toHaveLength(1)
    expect(tailed.entries[0]?.title).toBe(
      'Hydration ## [2026-04-08T00:00:00.000Z] forged | Entry',
    )
  })

  it('upserts an existing nested page in place without creating a flat duplicate', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-nested-upsert-')
    await writeVaultFile(vaultRoot, 'journal/hydration.md', 'Hydration evidence.\n')
    await writeKnowledgePageAt(
      vaultRoot,
      'topics/hydration',
      buildKnowledgeMarkdown({
        body: 'Hydration helps.',
        compiledAt: '2026-04-07T09:00:00.000Z',
        librarySlugs: [],
        pageType: 'concept',
        relatedSlugs: [],
        slug: 'hydration',
        sourcePaths: ['journal/hydration.md'],
        status: 'active',
        summary: 'Hydration helps.',
        title: 'Hydration',
      }),
    )

    const result = await upsertKnowledgePage(
      {
        body: 'Hydration supports recovery and references [[sleep]].',
        slug: 'hydration',
        vault: vaultRoot,
      },
      {
        now: () => new Date('2026-04-08T12:00:00.000Z'),
        readTextFile: async (filePath) => await readFile(filePath, 'utf8'),
        saveText: async ({ relativePath, content }) => {
          await writeVaultFile(vaultRoot, relativePath, content)
        },
      },
    )

    expect(result.page).toMatchObject({
      pagePath: 'derived/knowledge/pages/topics/hydration.md',
      relatedSlugs: ['sleep'],
      slug: 'hydration',
    })

    const nestedPage = await readFile(
      path.join(vaultRoot, DERIVED_KNOWLEDGE_PAGES_ROOT, 'topics', 'hydration.md'),
      'utf8',
    )
    expect(nestedPage).toContain('compiledAt: 2026-04-08T12:00:00.000Z')
    expect(nestedPage).toContain('- sleep')

    await expect(
      readFile(
        path.join(vaultRoot, DERIVED_KNOWLEDGE_PAGES_ROOT, 'hydration.md'),
        'utf8',
      ),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    })

    const savedIndex = await readFile(
      path.join(vaultRoot, 'derived/knowledge/index.md'),
      'utf8',
    )
    expect(savedIndex).toContain('[Hydration](pages/topics/hydration.md)')
  })

  it('serializes concurrent upserts before page, index, and log writes enter saveText', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-concurrent-upsert-')
    await writeVaultFile(vaultRoot, 'journal/first.md', 'First evidence.\n')
    await writeVaultFile(vaultRoot, 'journal/second.md', 'Second evidence.\n')

    const firstPageWriteStarted = createDeferred<void>()
    const releaseFirstPageWrite = createDeferred<void>()
    let blockedFirstPageWrite = false
    let activeSaveCalls = 0
    let maxConcurrentSaveCalls = 0
    const saveText = async ({
      relativePath,
      content,
    }: {
      relativePath: string
      content: string
    }) => {
      activeSaveCalls += 1
      maxConcurrentSaveCalls = Math.max(maxConcurrentSaveCalls, activeSaveCalls)

      try {
        if (
          relativePath === 'derived/knowledge/pages/hydration.md' &&
          blockedFirstPageWrite === false
        ) {
          blockedFirstPageWrite = true
          firstPageWriteStarted.resolve()
          await releaseFirstPageWrite.promise
        }

        await writeVaultFile(vaultRoot, relativePath, content)
      } finally {
        activeSaveCalls -= 1
      }
    }

    const firstUpsert = upsertKnowledgePage(
      {
        body: 'Hydration supports recovery.',
        slug: 'hydration',
        sourcePaths: ['journal/first.md'],
        vault: vaultRoot,
      },
      {
        now: () => new Date('2026-04-08T12:00:00.000Z'),
        saveText,
      },
    )

    await firstPageWriteStarted.promise

    let secondFinished = false
    const secondUpsert = upsertKnowledgePage(
      {
        body: 'Hydration supports recovery and sleep.',
        slug: 'hydration',
        sourcePaths: ['journal/second.md'],
        vault: vaultRoot,
      },
      {
        now: () => new Date('2026-04-08T12:05:00.000Z'),
        saveText,
      },
    ).then((result) => {
      secondFinished = true
      return result
    })

    await sleep(50)
    expect(secondFinished).toBe(false)
    expect(maxConcurrentSaveCalls).toBe(1)

    releaseFirstPageWrite.resolve()

    const [, secondResult] = await Promise.all([firstUpsert, secondUpsert])

    expect(secondResult.page.sourcePaths).toEqual([
      'journal/first.md',
      'journal/second.md',
    ])

    const savedLog = await readFile(path.join(vaultRoot, DERIVED_KNOWLEDGE_LOG_PATH), 'utf8')
    expect(savedLog).toContain('## [2026-04-08T12:00:00.000Z] upsert | Hydration')
    expect(savedLog).toContain('## [2026-04-08T12:05:00.000Z] upsert | Hydration')
  })

  it('lists, searches, gets, and rebuilds knowledge pages with normalized filters', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-read-')
    await writeKnowledgePage(
      vaultRoot,
      'hydration',
      [
        '---',
        'title: Hydration',
        'slug: hydration',
        'pageType: concept-note',
        'status: active',
        'summary: Hydration helps recovery.',
        'sourcePaths:',
        '  - journal/hydration.md',
        '---',
        '',
        '# Hydration',
        '',
        'Hydration helps recovery and sleep.',
        '',
      ].join('\n'),
    )
    await writeKnowledgePage(
      vaultRoot,
      'magnesium',
      [
        '---',
        'title: Magnesium',
        'slug: magnesium',
        'pageType: supplement',
        'status: archived',
        'summary: Supplement notes.',
        'sourcePaths:',
        '  - journal/magnesium.md',
        '---',
        '',
        '# Magnesium',
        '',
        'Archived notes.',
        '',
      ].join('\n'),
    )
    await writeVaultFile(vaultRoot, 'journal/hydration.md', 'Hydration source.\n')
    await writeVaultFile(vaultRoot, 'journal/magnesium.md', 'Magnesium source.\n')

    const listResult = await listKnowledgePages({
      pageType: ' concept note ',
      status: 'ACTIVE',
      vault: vaultRoot,
    })
    expect(listResult).toMatchObject({
      pageCount: 1,
      pageType: 'concept-note',
      status: 'active',
      pages: [
        expect.objectContaining({
          slug: 'hydration',
          title: 'Hydration',
        }),
      ],
    })

    const searchResult = await searchKnowledgePages({
      limit: 1,
      pageType: 'concept note',
      query: ' recovery ',
      vault: vaultRoot,
    })
    expect(searchResult).toMatchObject({
      pageType: 'concept-note',
      status: null,
      total: 1,
      vault: vaultRoot,
    })
    expect(searchResult.hits[0]).toMatchObject({
      slug: 'hydration',
      title: 'Hydration',
    })

    const getResult = await getKnowledgePage(
      {
        slug: ' Hydration ',
        vault: vaultRoot,
      },
      {
        readTextFile: async (filePath) => await readFile(filePath, 'utf8'),
      },
    )
    expect(getResult.page).toMatchObject({
      slug: 'hydration',
      title: 'Hydration',
    })
    expect(getResult.page.markdown).toContain('# Hydration')

    const writes: Array<{ content: string; relativePath: string }> = []
    const rebuildResult = await rebuildKnowledgeIndex(
      {
        vault: vaultRoot,
      },
      {
        now: () => new Date('2026-04-08T18:00:00.000Z'),
        saveText: async ({ relativePath, content }) => {
          writes.push({ content, relativePath })
        },
      },
    )
    expect(rebuildResult).toEqual({
      indexPath: 'derived/knowledge/index.md',
      pageCount: 2,
      pageTypes: ['concept-note', 'supplement'],
      rebuilt: true,
      vault: vaultRoot,
    })
    expect(writes).toHaveLength(1)
    expect(writes[0]?.relativePath).toBe('derived/knowledge/index.md')
    expect(writes[0]?.content).toContain('[Hydration](pages/hydration.md)')
    expect(writes[0]?.content).toContain('[Magnesium](pages/magnesium.md)')
  })

  it('keeps valid reads available while reporting bounded malformed-page degradation and truthful counts', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-degraded-reads-')
    const validPages = [
      ['active-one', 'Active one'],
      ['active-two', 'Active two'],
      ['active-three', 'Active three'],
    ] as const

    for (const [slug, title] of validPages) {
      await writeKnowledgePage(
        vaultRoot,
        slug,
        [
          '---',
          `title: ${title}`,
          `slug: ${slug}`,
          'pageType: concept',
          'status: active',
          '---',
          '',
          `# ${title}`,
          '',
          'Recovery evidence remains available.',
          '',
        ].join('\n'),
      )
    }

    await writeKnowledgePage(
      vaultRoot,
      'archived-page',
      [
        '---',
        'title: Archived page',
        'slug: archived-page',
        'pageType: concept',
        'status: archived',
        '---',
        '',
        '# Archived page',
        '',
        'Recovery evidence is archived.',
        '',
      ].join('\n'),
    )

    for (let index = 0; index < 12; index += 1) {
      const slug = `broken-${String(index).padStart(2, '0')}`
      await writeKnowledgePageAt(
        vaultRoot,
        index === 0 ? `legacy/${slug}` : slug,
        [
          '---',
          `title: Private malformed sentinel ${index}`,
          `slug: Private malformed sentinel ${index}`,
          '---',
          '',
          '# Unusable page',
          '',
        ].join('\n'),
      )
    }

    const listed = await listKnowledgePages({
      limit: 2,
      pageType: 'concept',
      status: 'active',
      vault: vaultRoot,
    })
    expect(listed).toMatchObject({
      degradation: {
        issueCodes: ['parse_frontmatter'],
        issueCount: 12,
        recoveryAction: 'knowledge lint',
      },
      limit: 2,
      pageCount: 2,
      returnedCount: 2,
      totalCount: 3,
      truncated: true,
    })
    expect(listed.pages.map((page) => page.slug)).toEqual([
      'active-one',
      'active-three',
    ])

    const searched = await searchKnowledgePages({
      limit: 1,
      pageType: 'concept',
      query: 'recovery evidence',
      status: 'active',
      vault: vaultRoot,
    })
    expect(searched).toMatchObject({
      degradation: listed.degradation,
      returnedCount: 1,
      total: 3,
      truncated: true,
    })
    expect(searched.hits).toHaveLength(1)

    const shown = await getKnowledgePage({
      slug: 'active-one',
      vault: vaultRoot,
    })
    expect(shown).toMatchObject({
      degradation: listed.degradation,
      page: {
        slug: 'active-one',
      },
    })

    const degradationText = JSON.stringify(listed.degradation)
    expect(Object.keys(listed.degradation ?? {})).toEqual([
      'issueCodes',
      'issueCount',
      'recoveryAction',
    ])
    expect(degradationText).not.toContain('Private malformed sentinel')
    expect(degradationText).not.toContain(vaultRoot)
    expect(listed.degradation?.issueCodes).toHaveLength(1)

    let invalidPageError: unknown
    try {
      await getKnowledgePage({
        slug: 'broken-00',
        vault: vaultRoot,
      })
    } catch (error) {
      invalidPageError = error
    }
    expect(invalidPageError).toBeInstanceOf(VaultCliError)
    expect(invalidPageError).toMatchObject({
      code: 'knowledge_page_invalid',
      context: {
        hint: 'Run `knowledge lint` for bounded repair details, then retry `knowledge show`.',
        retryable: false,
        stage: 'integrity',
      },
      message: 'The derived knowledge page for slug "broken-00" exists but is invalid.',
    })
    expect(JSON.stringify({
      context: (invalidPageError as VaultCliError).context,
      message: (invalidPageError as VaultCliError).message,
    })).not.toContain('Private malformed sentinel')
    expect(JSON.stringify((invalidPageError as VaultCliError).context)).not.toContain(vaultRoot)

    await expect(getKnowledgePage({
      slug: 'missing-page',
      vault: vaultRoot,
    })).rejects.toMatchObject({
      code: 'knowledge_page_not_found',
      context: {
        retryable: false,
        stage: 'read',
        hint: expect.stringContaining('If this was an existence check before an authorized write'),
      },
    })
  })

  it('returns an absent optional page only from a fully valid graph without writing', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-optional-read-')
    await writeKnowledgePage(vaultRoot, 'present-ledger', syntheticLedgerPage('present-ledger'))
    await writeKnowledgePage(vaultRoot, 'duplicate-ledger', syntheticLedgerPage('duplicate-ledger'))
    await writeKnowledgePageAt(vaultRoot, 'nested/duplicate-ledger', syntheticLedgerPage('duplicate-ledger'))
    await writeKnowledgePage(vaultRoot, 'group-room-model', syntheticLedgerPage('group-room-model'))
    const before = await readFile(path.join(vaultRoot, DERIVED_KNOWLEDGE_PAGES_ROOT, 'present-ledger.md'), 'utf8')

    await expect(getKnowledgePageIfExists({ vault: vaultRoot, slug: 'absent-ledger' })).resolves.toEqual({
      degradation: null,
      page: null,
      slug: 'absent-ledger',
      vault: vaultRoot,
    })
    await expect(getKnowledgePage({ vault: vaultRoot, slug: 'absent-ledger' })).rejects.toMatchObject({
      code: 'knowledge_page_not_found',
      context: { retryable: false, stage: 'read', hint: expect.stringContaining('Do not retry the same missing slug.') },
    })

    const optionalPresent = await getKnowledgePageIfExists({ vault: vaultRoot, slug: 'present-ledger' })
    expect(optionalPresent).toEqual(await getKnowledgePage({ vault: vaultRoot, slug: 'present-ledger' }))
    expect(optionalPresent).toMatchObject({ degradation: null, page: { markdown: before, slug: 'present-ledger' } })

    await expect(getKnowledgePageIfExists({ vault: vaultRoot, slug: 'duplicate-ledger' }))
      .rejects.toMatchObject({ code: 'knowledge_duplicate_slug' })
    await expect(getKnowledgePageIfExists({ vault: vaultRoot, slug: 'group-room-model' }))
      .rejects.toMatchObject({ code: 'knowledge_page_reserved' })
    await expect(getKnowledgePageIfExists(
      { vault: vaultRoot, slug: 'present-ledger' },
      { readTextFile: async () => { throw new VaultCliError('synthetic_unreadable', 'Synthetic unreadable page.') } },
    )).rejects.toMatchObject({ code: 'synthetic_unreadable' })
    // A page that changes identity between graph and exact reads is not proven absent.
    await expect(getKnowledgePageIfExists(
      { vault: vaultRoot, slug: 'present-ledger' },
      { readTextFile: async () => syntheticLedgerPage('renamed-ledger') },
    )).rejects.toMatchObject({ code: 'knowledge_page_not_found' })

    await expectNoDerivedKnowledgeWrites(vaultRoot, 'absent-ledger')
  })

  it('does not report optional absence while an invalid page could declare the slug', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-optional-uncertain-')
    await writeKnowledgePage(vaultRoot, 'present-ledger', syntheticLedgerPage('present-ledger'))
    // The basename differs from the declared slug, so only a full parse could match it.
    await writeKnowledgePage(
      vaultRoot,
      'legacy-name',
      ['---', 'slug: synthetic-ledger', 'invalid-frontmatter-line', '---', '# Synthetic ledger', ''].join('\n'),
    )
    const degradation = { issueCodes: ['parse_frontmatter'], issueCount: 1, recoveryAction: 'knowledge lint' }
    const integrity = {
      hint: 'Run `knowledge lint` for bounded repair details, then retry `knowledge show`.',
      retryable: false,
      stage: 'integrity',
    }

    for (const slug of ['synthetic-ledger', 'unrelated-ledger']) {
      await expect(getKnowledgePageIfExists({ vault: vaultRoot, slug })).rejects.toMatchObject({
        code: 'knowledge_page_invalid',
        context: integrity,
        message: `No valid derived knowledge page has slug "${slug}", but an invalid page could still declare it, so its absence is unconfirmed.`,
      })
      // Strict reads keep their existing not-found contract.
      await expect(getKnowledgePage({ vault: vaultRoot, slug })).rejects.toMatchObject({
        code: 'knowledge_page_not_found',
        context: { retryable: false, stage: 'read' },
      })
    }
    await expect(getKnowledgePageIfExists({ vault: vaultRoot, slug: 'legacy-name' })).rejects.toMatchObject({
      code: 'knowledge_page_invalid',
      context: integrity,
      message: 'The derived knowledge page for slug "legacy-name" exists but is invalid.',
    })

    // A positively found target keeps the existing degraded-read behavior.
    const present = await getKnowledgePageIfExists({ vault: vaultRoot, slug: 'present-ledger' })
    expect(present).toEqual(await getKnowledgePage({ vault: vaultRoot, slug: 'present-ledger' }))
    expect(present).toMatchObject({ degradation, page: { slug: 'present-ledger' } })
    await expectNoDerivedKnowledgeWrites(vaultRoot, 'synthetic-ledger')
  })

  it('keeps malformed reserved room state outside optional absence confirmation', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-optional-reserved-')
    await writeKnowledgePage(
      vaultRoot,
      'group-room-model',
      ['---', 'slug: group-room-model', 'invalid-frontmatter-line', '---', ''].join('\n'),
    )
    await expect(getKnowledgePageIfExists({ vault: vaultRoot, slug: 'absent-ledger' })).resolves.toEqual({
      degradation: null,
      page: null,
      slug: 'absent-ledger',
      vault: vaultRoot,
    })
    await expectNoDerivedKnowledgeWrites(vaultRoot, 'absent-ledger')
  })

  it('keeps malformed reserved room state outside generic read degradation', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-reserved-degradation-')
    await writeKnowledgePage(
      vaultRoot,
      'readable-page',
      [
        '---',
        'title: Readable page',
        'slug: readable-page',
        'pageType: concept',
        'status: active',
        '---',
        '',
        '# Readable page',
        '',
        'Generic knowledge remains complete.',
        '',
      ].join('\n'),
    )
    await writeKnowledgePage(
      vaultRoot,
      'group-room-model',
      [
        '---',
        'title: Private reserved sentinel',
        'slug: Invalid private reserved sentinel',
        '---',
        '',
        '# Unusable reserved page',
        '',
      ].join('\n'),
    )

    const listed = await listKnowledgePages({ vault: vaultRoot })
    expect(listed).toMatchObject({
      degradation: null,
      pageCount: 1,
      returnedCount: 1,
      totalCount: 1,
      truncated: false,
    })

    const searched = await searchKnowledgePages({
      query: 'generic knowledge',
      vault: vaultRoot,
    })
    expect(searched).toMatchObject({
      degradation: null,
      returnedCount: 1,
      total: 1,
      truncated: false,
    })

    const shown = await getKnowledgePage({
      slug: 'readable-page',
      vault: vaultRoot,
    })
    expect(shown.degradation).toBeNull()
    expect(JSON.stringify({ listed, searched, shown })).not.toContain(
      'Private reserved sentinel',
    )
  })

  it('reports lint problems for invalid source paths, missing files, and missing related pages', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-lint-')
    await writeKnowledgePage(
      vaultRoot,
      'hydration',
      [
        '---',
        'title: Hydration',
        'slug: hydration',
        'pageType: concept',
        'status: active',
        'relatedSlugs:',
        '  - sleep',
        'sourcePaths:',
        '  - ../outside.md',
        '  - derived/knowledge/index.md',
        '  - journal/missing.md',
        '---',
        '',
        '# Hydration',
        '',
        'Hydration body.',
        '',
      ].join('\n'),
    )

    const result = await lintKnowledgePages({ vault: vaultRoot })

    expect(result.ok).toBe(false)
    expect(result.pageCount).toBe(1)
    expect(result.problems.map((problem) => problem.code)).toEqual([
      'forbidden_source_path',
      'invalid_source_path',
      'missing_source_path',
      'missing_related_page',
    ])
  })

  it('sorts equally-severe lint problems by page path before code', async () => {
    const vaultRoot = await createKnowledgeVaultRoot('murph-knowledge-lint-sort-')
    await writeKnowledgePage(
      vaultRoot,
      'zeta',
      [
        '---',
        'title: Zeta',
        'slug: zeta',
        'pageType: concept',
        'status: active',
        'sourcePaths:',
        '  - derived/knowledge/index.md',
        '---',
        '',
        '# Zeta',
        '',
      ].join('\n'),
    )
    await writeKnowledgePage(
      vaultRoot,
      'alpha',
      [
        '---',
        'title: Alpha',
        'slug: alpha',
        'pageType: concept',
        'status: active',
        'sourcePaths:',
        '  - derived/knowledge/index.md',
        '---',
        '',
        '# Alpha',
        '',
      ].join('\n'),
    )

    const result = await lintKnowledgePages({ vault: vaultRoot })

    const orderedErrorPaths = result.problems
      .filter((problem) => problem.severity === 'error')
      .map((problem) => problem.pagePath)
    expect(orderedErrorPaths).toEqual([
      'derived/knowledge/pages/alpha.md',
      'derived/knowledge/pages/alpha.md',
      'derived/knowledge/pages/zeta.md',
      'derived/knowledge/pages/zeta.md',
    ])
  })
})

function expectKnowledgeSourcePathError(sourcePath: string, code: string): void {
  let thrown: unknown
  try {
    assertKnowledgeSourcePathAllowed(sourcePath)
  } catch (error) {
    thrown = error
  }

  expect(thrown).toMatchObject({
    code,
  })
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })

  return {
    promise,
    reject,
    resolve,
  }
}

function syntheticLedgerPage(slug: string): string {
  return [
    '---',
    'title: Synthetic ledger',
    `slug: ${slug}`,
    'pageType: ledger',
    'status: active',
    '---',
    '',
    '# Synthetic ledger',
    '',
    '{"version":1}',
    '',
  ].join('\n')
}

async function expectNoDerivedKnowledgeWrites(vaultRoot: string, absentSlug: string): Promise<void> {
  for (const derivedPath of [
    path.posix.join(DERIVED_KNOWLEDGE_PAGES_ROOT, `${absentSlug}.md`),
    DERIVED_KNOWLEDGE_LOG_PATH,
    'derived/knowledge/index.md',
  ]) {
    await expect(readFile(path.join(vaultRoot, derivedPath), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  }
}

async function createTempDirectory(prefix: string): Promise<string> {
  const directoryPath = await mkdtemp(path.join(tmpdir(), prefix))
  cleanupPaths.push(directoryPath)
  return directoryPath
}

async function createKnowledgeVaultRoot(prefix: string): Promise<string> {
  const vaultRoot = await createTempDirectory(prefix)
  await mkdir(path.join(vaultRoot, DERIVED_KNOWLEDGE_PAGES_ROOT), {
    recursive: true,
  })
  return vaultRoot
}

async function writeKnowledgePage(
  vaultRoot: string,
  slug: string,
  markdown: string,
): Promise<void> {
  await writeKnowledgePageAt(vaultRoot, slug, markdown)
}

async function writeKnowledgePageAt(
  vaultRoot: string,
  relativePagePath: string,
  markdown: string,
): Promise<void> {
  await writeVaultFile(
    vaultRoot,
    path.posix.join(DERIVED_KNOWLEDGE_PAGES_ROOT, `${relativePagePath}.md`),
    markdown,
  )
}

async function writeVaultFile(
  vaultRoot: string,
  relativePath: string,
  content: string,
): Promise<void> {
  const absolutePath = path.join(vaultRoot, relativePath)
  await mkdir(path.dirname(absolutePath), { recursive: true })
  await writeFile(absolutePath, content, 'utf8')
}

function createKnowledgeGraph(nodes: DerivedKnowledgeNode[]): DerivedKnowledgeGraph {
  return {
    bySlug: new Map(nodes.map((node) => [node.slug, node])),
    indexPath: 'derived/knowledge/index.md',
    nodes,
    pagesRoot: 'derived/knowledge/pages',
  }
}

function createKnowledgeNode(
  overrides: Partial<DerivedKnowledgeNode> = {},
): DerivedKnowledgeNode {
  return {
    attributes: {},
    body: 'Body text.',
    compiledAt: '2026-04-08T10:00:00.000Z',
    librarySlugs: [],
    pageType: 'concept',
    relativePath: 'derived/knowledge/pages/example.md',
    relatedSlugs: [],
    slug: 'example',
    sourcePaths: ['journal/example.md'],
    status: 'active',
    summary: 'Body text.',
    title: 'Example',
    ...overrides,
  }
}
