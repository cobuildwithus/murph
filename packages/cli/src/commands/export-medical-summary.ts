import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveVaultPathOnDisk } from '@murphai/core'
import { readMedicalSummary } from '@murphai/query/browser-replica-server'
import { renderMedicalSummaryPdf } from '@murphai/query/medical-summary-pdf'
import { ASSISTANT_GENERATED_DELIVERY_DIRECTORY } from '@murphai/runtime-state/assistant-generated-deliveries'

export async function exportMedicalSummary(vault: string) {
  const summary = await readMedicalSummary(vault)
  if (!summary.sections.length) return { ref: null, message: 'There are no medical records to export yet.' }
  const bytes = await renderMedicalSummaryPdf(summary, new Date().toISOString().slice(0, 10))
  const ref = `${ASSISTANT_GENERATED_DELIVERY_DIRECTORY}/medical-summary-${randomUUID()}.pdf`
  const target = await resolveVaultPathOnDisk(vault, ref)
  await mkdir(path.dirname(target.absolutePath), { recursive: true, mode: 0o700 })
  await writeFile(target.absolutePath, bytes, { flag: 'wx', mode: 0o600 })
  return { ref, message: 'Medical summary ready.' }
}
