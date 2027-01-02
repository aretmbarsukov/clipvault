import type { ErrorCode } from '@shared/types'

/** Помилка, для якої інтерфейс уміє запропонувати дію. */
export class AppError extends Error {
  constructor(
    message: string,
    readonly code?: ErrorCode
  ) {
    super(message)
  }
}
