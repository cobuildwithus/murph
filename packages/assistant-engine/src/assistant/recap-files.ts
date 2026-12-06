import { ContractValidationError } from '@murphai/contracts/validation-error'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { gameRecapDraftSchema, recapHasRoomForTime, recapMusicPageKinds, type GameRecapStory, type RecapTime } from '@murphai/contracts/recap-show'

export const RECAP_SCORE_MISMATCH = 'The song was made for different pages, lyrics or style. Generate it again from this draft, or remove it from files and submit without a song.'

export function recapTimeWriteField(story: GameRecapStory, time: RecapTime | undefined) {
  return time && recapHasRoomForTime(story) ? { timeAmount: time.amount } : {}
}

export function recapScoreSignature(story: GameRecapStory, hasTime = false): string {
  return createHash('sha256').update(JSON.stringify([recapMusicPageKinds(story, hasTime), story.song?.style, story.song?.lyrics])).digest('hex')
}

/** Refuse symlinks, including intermediate components, before trusted file IO. */
export async function recapDirectory(vault: string, relative: string): Promise<string> {
  if (path.isAbsolute(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) throw new ContractValidationError('Invalid recap directory.')
  let current = await realpath(vault)
  for (const part of relative.split('/')) {
    current = path.join(current, part)
    await mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error })
    const info = await lstat(current)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new TypeError('Recap directories must not be symlinks.')
  }
  return current
}

export async function saveRecapMediaFile(input: { vault: string; relativeRoot: string; bytes: Uint8Array; mediaType: 'image/jpeg' | 'audio/mpeg' }): Promise<string> {
  if (!input.bytes.length || input.bytes.length > 2 * 1024 * 1024) throw new TypeError('Media file exceeds 2 MiB.')
  const hash = createHash('sha256').update(input.bytes).digest('hex')
  const directory = await recapDirectory(input.vault, `${input.relativeRoot}/media`)
  const filename = `${hash}.${input.mediaType === 'image/jpeg' ? 'jpg' : 'mp3'}`
  const handle = await open(path.join(directory, filename), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600)
  try { await handle.writeFile(input.bytes) } finally { await handle.close() }
  return `${input.relativeRoot}/media/${filename}`
}

export async function readRecapDraftFile(input: { vault: string; relativeRoot: string; draftPath: string }) {
  const bytes = await readRecapFile({ ...input, file: input.draftPath, maxBytes: 128 * 1024 })
  return gameRecapDraftSchema.parse(JSON.parse(bytes.toString('utf8')))
}

export async function readRecapFile(input: { vault: string; relativeRoot: string; file: string; maxBytes: number }): Promise<Buffer> {
  const prefix = `${input.relativeRoot}/`
  if (!input.file.startsWith(prefix) || path.isAbsolute(input.file) || input.file.split('/').some(part => !part || part === '..' || part === '.')) throw new ContractValidationError('File is outside the recap workspace.')
  const parent = await recapDirectory(input.vault, path.dirname(input.file))
  const handle = await open(path.join(parent, path.basename(input.file)), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const metadata = await handle.stat()
    if (!metadata.isFile() || metadata.size > input.maxBytes) throw new ContractValidationError('Recap file exceeds its byte limit.')
    // Read a bounded buffer even if the file grows while open.
    const bytes = Buffer.alloc(input.maxBytes + 1)
    let count = 0
    while (count < bytes.length) {
      const { bytesRead } = await handle.read(bytes, count, bytes.length - count, null)
      if (!bytesRead) break
      count += bytesRead
    }
    if (count > input.maxBytes) throw new ContractValidationError('Recap file exceeds its byte limit.')
    return bytes.subarray(0, count)
  } finally { await handle.close() }
}
