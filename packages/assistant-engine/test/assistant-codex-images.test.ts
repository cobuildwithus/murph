import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  buildCodexTurnStartParams,
  buildCodexTurnSteerParams,
} from '../src/assistant-codex/app-server-requests.ts'
import {
  extractCodexAppServerUserMessageImages,
  materializeCodexImages,
  normalizeCodexAppServerImageDetails,
} from '../src/assistant-codex/images.ts'

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((rootPath) =>
      rm(rootPath, {
        force: true,
        recursive: true,
      }),
    ),
  )
})

async function createTempDir(prefix: string): Promise<string> {
  const rootPath = await mkdtemp(path.join(tmpdir(), prefix))
  tempRoots.push(rootPath)
  return rootPath
}

describe('assistant codex image helpers', () => {
  it('preserves requested image detail at the provider boundary', () => {
    const bytes = Buffer.from([0x01, 0x02, 0x03])

    expect(
      extractCodexAppServerUserMessageImages([
        {
          type: 'text',
          text: 'Inspect the image.',
        },
        {
          detail: 'original',
          image: bytes,
          mediaType: 'image/webp',
          type: 'image',
        },
      ]),
    ).toEqual([
      {
        bytes,
        detail: 'original',
        mimeType: 'image/webp',
      },
    ])
  })

  it('emits per-image detail on initial and steered Codex inputs', () => {
    expect(
      buildCodexTurnStartParams({
        codexThreadId: 'thread-detail',
        images: [
          {
            detail: 'original',
            path: '/tmp/first.webp',
          },
          {
            path: '/tmp/second.webp',
          },
        ],
        input: {
          dynamicTools: [],
          prompt: 'Inspect these images.',
          workingDirectory: '/tmp/vault',
        },
      }),
    ).toEqual({
      input: [
        {
          type: 'text',
          text: 'Inspect these images.',
        },
        {
          detail: 'original',
          path: '/tmp/first.webp',
          type: 'localImage',
        },
        {
          path: '/tmp/second.webp',
          type: 'localImage',
        },
      ],
      serviceTier: null,
      threadId: 'thread-detail',
    })

    expect(
      buildCodexTurnSteerParams({
        images: [
          {
            detail: 'high',
            path: '/tmp/follow-up.webp',
          },
        ],
        prompt: 'Inspect the follow-up.',
        threadId: 'thread-detail',
        turnId: 'turn-detail',
      }),
    ).toEqual({
      expectedTurnId: 'turn-detail',
      input: [
        {
          type: 'text',
          text: 'Inspect the follow-up.',
        },
        {
          detail: 'high',
          path: '/tmp/follow-up.webp',
          type: 'localImage',
        },
      ],
      threadId: 'thread-detail',
    })
  })

  it.each([
    ['gpt-6-luna', 'openai'],
    ['gpt-6.2-sol', 'hosted-openai'],
    ['gpt-6.2-sol', 'hosted-chatgpt-openai'],
    ['gpt-6.2-astra', 'hosted-openai'],
  ] as const)(
    'keeps original detail for %s on the %s route',
    (model, modelProvider) => {
      const image = {
        bytes: Buffer.from([0x01, 0x02, 0x03]),
        detail: 'original' as const,
        mimeType: 'image/webp',
      }

      expect(
        normalizeCodexAppServerImageDetails({
          images: [image],
          model,
          modelProvider,
          turnKind: 'initial',
        }),
      ).toEqual([image])
    },
  )

  it.each([
    {
      name: 'gallery',
      images: [
        { bytes: Buffer.from([0x01]), detail: 'original' as const },
        { bytes: Buffer.from([0x02]), detail: 'original' as const },
      ],
      model: 'gpt-6.2-sol',
      modelProvider: 'hosted-openai',
      turnKind: 'initial' as const,
    },
    {
      name: 'live steer',
      images: [{ bytes: Buffer.from([0x01]), detail: 'original' as const }],
      model: 'gpt-6.2-sol',
      modelProvider: 'hosted-openai',
      turnKind: 'steer' as const,
    },
    {
      name: 'unsupported OpenAI model',
      images: [{ bytes: Buffer.from([0x01]), detail: 'original' as const }],
      model: 'gpt-5.2',
      modelProvider: 'openai',
      turnKind: 'initial' as const,
    },
    {
      name: 'unknown OpenAI model',
      images: [{ bytes: Buffer.from([0x01]), detail: 'original' as const }],
      model: 'member-model',
      modelProvider: 'hosted-openai',
      turnKind: 'initial' as const,
    },
    {
      name: 'missing OpenAI model',
      images: [{ bytes: Buffer.from([0x01]), detail: 'original' as const }],
      model: undefined,
      modelProvider: 'hosted-chatgpt-openai',
      turnKind: 'initial' as const,
    },
  ])('downgrades original detail for a $name input', ({
    images,
    model,
    modelProvider,
    turnKind,
  }) => {
    expect(
      normalizeCodexAppServerImageDetails({
        images,
        model,
        modelProvider,
        turnKind,
      }),
    ).toEqual(images.map((image) => ({ ...image, detail: 'high' })))
  })

  it.each([
    ['image/png', '.png'],
    ['image/webp', '.webp'],
    ['image/gif', '.gif'],
    ['image/heic', '.heic'],
    ['image/heif', '.heif'],
    ['image/bmp', '.bmp'],
    ['image/tiff', '.tiff'],
    [null, '.img'],
  ] as const)(
    'materializes byte-backed %s images with the %s extension',
    async (mimeType, expectedExtension) => {
      const tempRoot = await createTempDir('assistant-codex-images-')
      const bytes = Buffer.from([0x01, 0x02, 0x03, 0x04])

      const [image] = await materializeCodexImages({
        images: [
          {
            bytes,
            mimeType,
          },
        ],
        tempRoot,
      })
      if (!image) {
        throw new Error('Expected one materialized Codex image.')
      }

      expect(image.path).toBe(path.join(tempRoot, `image-1${expectedExtension}`))
      await expect(readFile(image.path)).resolves.toEqual(bytes)
    },
  )

  it('passes through readable local image paths unchanged after resolution', async () => {
    const tempRoot = await createTempDir('assistant-codex-images-readable-')
    const imagePath = path.join(tempRoot, 'existing.png')

    await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    await expect(
      materializeCodexImages({
        images: [
          {
            path: imagePath,
          },
        ],
        tempRoot,
      }),
    ).resolves.toEqual([{ path: imagePath }])
  })

  it('rejects image inputs that provide neither bytes nor a readable path', async () => {
    const tempRoot = await createTempDir('assistant-codex-images-invalid-')

    await expect(
      materializeCodexImages({
        images: [{}],
        tempRoot,
      }),
    ).rejects.toMatchObject({
      code: 'ASSISTANT_CODEX_IMAGE_INVALID',
      message: 'Codex app-server image input requires either bytes or a readable path.',
    })
  })

  it('downgrades original detail and downscales oversized photos in group conversations without altering source files', async () => {
    const { default: sharp } = await import('sharp')
    const tempRoot = await createTempDir('assistant-codex-images-group-')
    const sourceRoot = await createTempDir('assistant-codex-images-group-source-')
    const largePng = await sharp({
      create: {
        width: 2400,
        height: 1600,
        channels: 3,
        background: { r: 120, g: 160, b: 200 },
      },
    })
      .png()
      .toBuffer()
    const sourcePath = path.join(sourceRoot, 'canonical-photo.png')
    await writeFile(sourcePath, largePng)

    expect(
      normalizeCodexAppServerImageDetails({
        groupConversation: true,
        images: [{ bytes: largePng, detail: 'original', mimeType: 'image/png' }],
        model: 'gpt-6.2-sol',
        modelProvider: 'hosted-openai',
        turnKind: 'initial',
      }),
    ).toEqual([{ bytes: largePng, detail: 'high', mimeType: 'image/png' }])

    const [single] = await materializeCodexImages({
      groupConversation: true,
      images: [{ detail: 'high', path: sourcePath }],
      tempRoot,
    })
    expect(single?.path).toBe(path.join(tempRoot, 'image-1.jpg'))
    const singleMeta = await sharp(single!.path).metadata()
    expect(Math.max(singleMeta.width ?? 0, singleMeta.height ?? 0)).toBeLessThanOrEqual(1024)
    // Source file remains untouched.
    const sourceMeta = await sharp(sourcePath).metadata()
    expect(sourceMeta.width).toBe(2400)

    const galleryRoot = await createTempDir('assistant-codex-images-group-gallery-')
    const gallery = await materializeCodexImages({
      groupConversation: true,
      images: [
        { bytes: largePng, detail: 'high', mimeType: 'image/png' },
        { bytes: largePng, detail: 'high', mimeType: 'image/png' },
      ],
      tempRoot: galleryRoot,
    })
    expect(gallery).toHaveLength(2)
    for (const item of gallery) {
      const meta = await sharp(item.path).metadata()
      expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(768)
    }

    // Synthetic non-image test buffers fail open to original bytes.
    const syntheticRoot = await createTempDir('assistant-codex-images-group-synthetic-')
    const fakeBytes = Buffer.from('not-a-real-image')
    const [fallback] = await materializeCodexImages({
      groupConversation: true,
      images: [{ bytes: fakeBytes, mimeType: 'image/png' }],
      tempRoot: syntheticRoot,
    })
    expect(fallback?.path).toBe(path.join(syntheticRoot, 'image-1.png'))
    await expect(readFile(fallback!.path)).resolves.toEqual(fakeBytes)
  })
})
