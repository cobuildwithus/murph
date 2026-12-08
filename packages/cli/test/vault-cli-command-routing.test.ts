import assert from 'node:assert/strict'
import { beforeAll, test } from 'vitest'

import { collectVaultCliDescriptorRootCommandNames } from '../src/vault-cli-command-manifest.ts'
import { classifyVaultCliInvocation } from '../src/vault-cli-routing.ts'
import { runRawCli } from './cli-test-helpers.js'

const scopedRoots = collectVaultCliDescriptorRootCommandNames()

const discoveryFlags = ['--llms-full', '--format', 'json']
let fullCommands: { name: string }[]

beforeAll(async () => {
  const full = await runRawCli(discoveryFlags)
  fullCommands = JSON.parse(full).commands
}, 120_000)

test.each(scopedRoots)('built scoped %s matches the command contracts in the full manifest', async (root) => {
  const expected = fullCommands.filter(({ name }) => name.split(' ')[0] === root)
  assert.ok(expected.length > 0)
  const scoped = await runRawCli([root, ...discoveryFlags])
  assert.deepEqual(JSON.parse(scoped).commands, expected)
}, 120_000)

test('every full manifest root routes to its scoped registrar', () => {
  for (const root of scopedRoots) {
    assert.deepEqual(classifyVaultCliInvocation([root]), { kind: 'scoped', root })
  }
})
