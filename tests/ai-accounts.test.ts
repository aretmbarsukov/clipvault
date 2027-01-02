import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { AiAccounts, type Vault } from '../src/main/ai/accounts'

const KEY = 'AQ.Ab8RN6KtestKeytestKeytestKeytestKeytestKeytestKey12'
const reverse = (text: string): string => [...text].reverse().join('')
/** Поводиться як safeStorage: оборотне перетворення, прив'язане до «профілю». */
const vault = (profile = 'a', available = true): Vault => ({
  isAsyncEncryptionAvailable: async () => available,
  encryptStringAsync: async (text) => Buffer.from(`${profile}:${reverse(text)}`),
  decryptStringAsync: async (data) => {
    const [owner, body = ''] = data.toString().split(/:(.*)/s)
    if (owner !== profile) throw new Error('Error while decrypting the ciphertext')
    return { result: reverse(body), shouldReEncrypt: false }
  }
})
const models = async (): Promise<Response> => new Response(JSON.stringify({ models: ['gemini-3.5-flash-lite', 'gemini-3.8-flash'].map((m) => ({ name: `models/${m}`, supportedGenerationMethods: ['generateContent'] })) }))

let dir: string
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), 'cv-ai-'))))
const open = async (options: { vault?: Vault; http?: typeof models } = {}): Promise<AiAccounts> => {
  const accounts = new AiAccounts({ path: join(dir, 'ai.json'), vault: options.vault ?? vault(), http: options.http ?? models, onError: (e) => { throw e } })
  await accounts.load()
  return accounts
}
const disk = async (): Promise<string> => (await Promise.all((await readdir(dir)).map((name) => readFile(join(dir, name), 'utf8')))).join('\n')

describe('сховище ключа', () => {
  it('після підключення одразу готове: модель вибрано, ключа в статусі немає', async () => {
    const accounts = await open()
    const status = await accounts.connect({ provider: 'gemini', key: `  ${KEY}\n`, baseUrl: '', model: '' })
    expect(status).toEqual({ accounts: [{ provider: 'gemini', models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'], baseUrl: null }], main: 'gemini', second: null })
    expect(JSON.stringify(status)).not.toContain(KEY)
  })

  it('на диску лише зашифрований ключ, після перезапуску він читається', async () => {
    const accounts = await open()
    await accounts.connect({ provider: 'gemini', key: KEY, baseUrl: '', model: '' })
    await accounts.flush()
    expect(await disk()).not.toContain(KEY)
    expect((await (await open()).credentials('main')).key).toBe(KEY)
  })

  it('невірний ключ не зберігається', async () => {
    const accounts = await open({ http: async () => new Response('{"error":{"message":"API key not valid"}}', { status: 401 }) })
    await expect(accounts.connect({ provider: 'gemini', key: KEY, baseUrl: '', model: '' })).rejects.toMatchObject({ kind: 'key' })
    await accounts.flush()
    expect(accounts.status().main).toBeNull()
    expect(await readdir(dir)).toEqual([])
  })

  it('без шифрування ключ відкритим текстом не пише', async () => {
    const accounts = await open({ vault: vault('a', false) })
    await expect(accounts.connect({ provider: 'gemini', key: KEY, baseUrl: '', model: '' })).rejects.toThrow()
    await accounts.flush()
    expect(await readdir(dir)).toEqual([])
  })

  it('ключ від іншого профілю Windows просить підключити знову, а не падає', async () => {
    const accounts = await open()
    await accounts.connect({ provider: 'gemini', key: KEY, baseUrl: '', model: '' })
    await accounts.flush()
    await expect((await open({ vault: vault('b') })).credentials('main')).rejects.toMatchObject({ kind: 'key' })
  })

  it('другий провайдер перевіряє, а після відключення повертається основний', async () => {
    const accounts = await open()
    await accounts.connect({ provider: 'gemini', key: KEY, baseUrl: '', model: '' })
    await accounts.connect({ provider: 'custom', key: 'secret-token', baseUrl: 'https://ai.example.com/v1', model: 'my-vision' })
    expect(accounts.status().main).toBe('gemini')
    accounts.setRoles({ main: 'gemini', second: 'custom' })
    expect(await accounts.credentials('second')).toMatchObject({ provider: 'custom', models: ['my-vision'], baseUrl: 'https://ai.example.com/v1', key: 'secret-token' })
    await accounts.disconnect('custom')
    expect(accounts.status()).toMatchObject({ main: 'gemini', second: null })
    expect((await accounts.credentials('second')).provider).toBe('gemini')
  })

  it('відключення прибирає ключ із диска', async () => {
    const accounts = await open()
    await accounts.connect({ provider: 'gemini', key: KEY, baseUrl: '', model: '' })
    await accounts.flush()
    const reopened = await open()
    await reopened.disconnect('gemini')
    await reopened.flush()
    expect(await disk()).not.toContain('secret')
    await expect(reopened.credentials('main')).rejects.toMatchObject({ kind: 'key' })
  })
})
