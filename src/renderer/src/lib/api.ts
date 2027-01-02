import { CHANNELS, type Channel, type ClipVaultApi, type Result } from '@shared/ipc'
import type { ErrorCode } from '@shared/types'

type Api = {
  [K in Channel]: (...args: Parameters<ClipVaultApi[K]>) => Promise<ReturnType<ClipVaultApi[K]>>
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly code?: ErrorCode
  ) {
    super(message)
  }
}

/** Той самий bridge, але помилка стає звичайним винятком із зрозумілим текстом. */
export const api = Object.fromEntries(
  CHANNELS.map((channel) => [
    channel,
    async (...args: unknown[]) => {
      const call = window.clipvault.api[channel] as (...args: unknown[]) => Promise<Result<unknown>>
      const result = await call(...args)
      if (!result.ok) throw new ApiError(result.error, result.code)
      return result.data
    }
  ])
) as unknown as Api
