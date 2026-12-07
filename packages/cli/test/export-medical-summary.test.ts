import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { isAssistantGeneratedDeliveryRef } from '@murphai/runtime-state/assistant-generated-deliveries'
import { requireData, runCli } from './cli-test-helpers.js'

test('export medical-summary writes a deliverable PDF only for a populated vault', async () => {
  const vault = await mkdtemp(path.join(tmpdir(), 'summary-vault-'))
  const exportPdf = async () => requireData(await runCli<{ ref: string | null }>(['export', 'medical-summary', '--vault', vault]))
  try {
    requireData(await runCli(['init', '--vault', vault]))
    expect((await exportPdf()).ref).toBeNull()
    requireData(await runCli(['allergy', 'save', 'Synthetic allergy', '--substance', 'Rye', '--vault', vault]))
    const { ref } = await exportPdf()
    expect(ref && isAssistantGeneratedDeliveryRef(ref)).toBe(true)
    expect((await readFile(path.join(vault, ref!))).subarray(0, 5).toString()).toEqual('%PDF-')
  } finally { await rm(vault, { recursive: true, force: true }) }
})
