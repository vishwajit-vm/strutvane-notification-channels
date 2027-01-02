/**
 * The package.json `strutvane` block is what the hub catalogue and `npm create strutvane` show
 * before install. These tests keep it valid (catalogue manifest format 1, `helpers/catalogue-manifest.ts`)
 * and true: the `.env` keys it lists are exactly the ones the installer writes, with the same
 * defaults and secrecy.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { looksSecret, runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import { installer } from '../src/installer.ts'
import { tempDir } from './helpers/app.ts'
import {
  blockOf,
  envEntriesOf,
  isRecord,
  manifestProblems,
  parseEnvFile,
} from './helpers/catalogue-manifest.ts'

const packageJson: unknown = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
)
const block = blockOf(packageJson)

/** The smallest app the installer runs on: providers, config index and the two env files. */
function skeleton(): string {
  const root = tempDir('nc-manifest-')
  for (const dir of ['bootstrap', 'config', join('database', 'migrations')])
    mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(
    join(root, 'bootstrap', 'providers.ts'),
    "import type { AnyProvider } from '@strutvane/framework'\n\nconst providers: readonly AnyProvider[] = []\n\nexport default providers\n",
  )
  writeFileSync(
    join(root, 'config', 'index.ts'),
    "import type { ConfigFiles } from '@strutvane/framework'\n\nexport default {} satisfies ConfigFiles\n",
  )
  writeFileSync(join(root, '.env'), 'APP_NAME=Blog\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "blog", "private": true }\n')
  return root
}

describe('strutvane block', () => {
  it('follows the catalogue manifest rules', () => {
    expect(manifestProblems(block)).toEqual([])
  })

  it('declares the same framework range as the peer dependency and the runtime compat key', () => {
    const peers = isRecord(packageJson) ? packageJson['peerDependencies'] : undefined
    expect(isRecord(peers) ? peers['@strutvane/framework'] : undefined).toBe(block['framework'])
    expect(block['compat']).toBe(block['framework'])
  })

  it('refuses a category the hub catalogue does not know (the 0.1.4 "communication")', () => {
    expect(manifestProblems({ ...block, category: 'communication' })).toEqual([
      'category: must be one of the hub catalogue categories',
    ])
  })

  it('refuses env keys written as bare names (the 0.1.0 shape)', () => {
    const old = { ...block, installs: { env: ['SMS_DRIVER'] } }
    expect(manifestProblems(old)).toEqual([
      'installs.env[0]: should be an object { key, description, secret }',
    ])
  })

  it('marks every provider credential secret, so none gets a value in .env.example', () => {
    const secret = envEntriesOf(block)
      .filter((entry) => entry.secret)
      .map((entry) => entry.key)
    expect(secret).toEqual(
      expect.arrayContaining([
        'TWILIO_AUTH_TOKEN',
        'TWILIO_API_KEY',
        'TWILIO_API_SECRET',
        'VAPID_PRIVATE_KEY',
      ]),
    )
  })

  it('lists exactly the .env keys the installer writes, with their defaults', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    const env = parseEnvFile(readFileSync(join(root, '.env'), 'utf8'))
    const example = parseEnvFile(readFileSync(join(root, '.env.example'), 'utf8'))
    const entries = envEntriesOf(block)
    expect(entries.map((entry) => entry.key)).toEqual(
      [...env.keys()].filter((key) => key !== 'APP_NAME'),
    )
    for (const entry of entries) {
      expect(example.has(entry.key)).toBe(true)
      if (entry.secret) {
        expect(entry.example).toBeUndefined()
        expect(example.get(entry.key)).toBe('')
      } else {
        expect(entry.example ?? '').toBe(env.get(entry.key))
        expect(example.get(entry.key)).toBe(looksSecret(entry.key) ? '' : env.get(entry.key))
      }
    }
  })
})
