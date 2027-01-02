import { rm } from 'node:fs/promises'
import { t } from '@shared/i18n'
import type { AiAccount, AiProvider, AiStatus } from '@shared/ai'
import { JsonFile } from '../json-file'
import { AiError, listModels, normalizeBaseUrl, type Credentials, type Http } from './providers'

/** Частина electron.safeStorage, яка нам потрібна: на Windows це DPAPI. */
export interface Vault {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(text: string): Promise<Buffer>
  decryptStringAsync(data: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
}

interface Saved extends AiAccount {
  /** Зашифрований ключ у base64. */
  secret: string
}

interface Deps {
  path: string
  vault: Vault
  http: Http
  onError: (error: Error) => void
}

export interface ConnectInput {
  provider: AiProvider
  key: string
  baseUrl: string
  model: string
}

const PROVIDERS: AiProvider[] = ['gemini', 'openrouter', 'custom']

/** Єдине місце, де існує ключ. Назовні йде лише статус, на диск лише шифротекст. */
export class AiAccounts {
  private items: Saved[] = []
  private main: AiProvider | null = null
  private second: AiProvider | null = null
  private readonly file: JsonFile<unknown>

  constructor(private readonly deps: Deps) {
    this.file = new JsonFile(deps.path, deps.onError)
  }

  async load(): Promise<void> {
    const data = (await this.file.load()).data as { main?: unknown; second?: unknown; accounts?: unknown } | null
    const list = Array.isArray(data?.accounts) ? (data.accounts as Partial<Saved>[]) : []
    this.items = list.filter(
      (a): a is Saved => PROVIDERS.includes(a?.provider as AiProvider) && typeof a.secret === 'string' && Array.isArray(a.models) && a.models.every((m) => typeof m === 'string') && (a.baseUrl === null || typeof a.baseUrl === 'string')
    )
    this.assign(data?.main, data?.second)
  }

  /** Ролі завжди вказують на підключені сервіси. */
  private assign(main: unknown, second: unknown): void {
    const find = (role: unknown): AiProvider | null => this.items.find((a) => a.provider === role)?.provider ?? null
    this.main = find(main) ?? this.items[0]?.provider ?? null
    this.second = find(second) === this.main ? null : find(second)
  }

  private save(): void {
    this.file.schedule(() => ({ version: 1, main: this.main, second: this.second, accounts: this.items }))
  }

  flush(): Promise<void> {
    return this.file.flush()
  }

  status(): AiStatus {
    return { accounts: this.items.map(({ provider, models, baseUrl }) => ({ provider, models, baseUrl })), main: this.main, second: this.second }
  }

  /** Перевіряє ключ, сам обирає моделі й зберігає. Нічого не зберігає, якщо щось не так. */
  async connect(input: ConnectInput): Promise<AiStatus> {
    const { provider } = input
    if (!PROVIDERS.includes(provider)) throw new Error(t('Некоректний запит'))
    const key = input.key.trim()
    if (!/^[\x21-\x7E]{4,500}$/.test(key)) throw new AiError('key', t('Це не схоже на ключ. Скопіюйте його повністю, без пробілів'))
    if (!(await this.deps.vault.isAsyncEncryptionAvailable())) {
      throw new Error(t('Система не дає зашифрувати ключ, тому зберегти його безпечно не можна'))
    }
    const baseUrl = provider === 'custom' ? normalizeBaseUrl(input.baseUrl) : null
    const model = provider === 'gemini' ? '' : input.model.trim().slice(0, 200)
    const found = await listModels(this.deps.http, { provider, key, baseUrl }).catch((error: unknown) => {
      // Не кожен сумісний сервіс має перелік моделей: із вписаною назвою він і не потрібен.
      if (model && error instanceof AiError && ['model', 'format'].includes(error.kind)) return []
      throw error
    })
    const models = model ? [model] : found
    if (!models.length) throw new AiError('model', t('Сервіс не має жодної моделі, яка бачить зображення'))
    const secret = (await this.deps.vault.encryptStringAsync(key)).toString('base64')
    this.items = [...this.items.filter((a) => a.provider !== provider), { provider, models, baseUrl, secret }]
    this.assign(this.main ?? provider, this.second)
    this.save()
    return this.status()
  }

  async disconnect(provider: AiProvider): Promise<AiStatus> {
    // У резервній копії JsonFile лишився б старий шифротекст.
    await rm(`${this.deps.path}.bak`, { force: true })
    this.items = this.items.filter((a) => a.provider !== provider)
    this.assign(this.main, this.second)
    this.save()
    return this.status()
  }

  setRoles(roles: { main: AiProvider | null; second: AiProvider | null }): AiStatus {
    this.assign(roles.main, roles.second)
    this.save()
    return this.status()
  }

  async credentials(role: 'main' | 'second'): Promise<Credentials> {
    const provider = role === 'second' ? (this.second ?? this.main) : this.main
    const account = this.items.find((a) => a.provider === provider)
    if (!account) throw new AiError('key', t('Спершу підключіть ключ'))
    const { provider: name, models, baseUrl, secret } = account
    const key = await this.deps.vault.decryptStringAsync(Buffer.from(secret, 'base64')).then(
      ({ result }) => result,
      () => null
    )
    if (!key) throw new AiError('key', t('Збережений ключ не вдалося прочитати. Підключіть його ще раз'))
    return { provider: name, models, baseUrl, key }
  }
}
