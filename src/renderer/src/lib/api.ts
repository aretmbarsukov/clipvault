import { CHANNELS, type Channel, type ClipVaultApi } from '@shared/ipc'

type Api = {
  [K in Channel]: (...args: Parameters<ClipVaultApi[K]>) => Promise<ReturnType<ClipVaultApi[K]>>
}

/** Той самий bridge, але помилка стає звичайним винятком із зрозумілим текстом. */
export const api = Object.fromEntries(
  CHANNELS.map((channel) => [
    channel,
    async (...args: unknown[]) => {
      const call = window.clipvault.api[channel] as (...args: unknown[]) => Promise<{ ok: boolean; data?: unknown; error?: string }>
      const result = await call(...args)
      if (!result.ok) throw new Error(result.error)
      return result.data
    }
  ])
) as unknown as Api
