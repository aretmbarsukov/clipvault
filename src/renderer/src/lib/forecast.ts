import { useEffect, useRef, useState } from 'react'
import { errorText } from './format'

export interface Forecast<T> {
  data: T | null
  error: string | null
  loading: boolean
  reload: (load?: () => Promise<T>) => void
}

/** Перераховує прогноз, коли змінився key. Старі числа лишаються, доки не прийшли нові. null: рахувати нічого. */
export function useForecast<T>(key: string | null, load: () => Promise<T>, delayMs = 200): Forecast<T> {
  const [state, setState] = useState<Omit<Forecast<T>, 'reload'>>({ data: null, error: null, loading: key !== null })
  const latest = useRef(0)
  const current = useRef(load)
  current.current = load

  const run = (action: () => Promise<T>): void => {
    const id = ++latest.current
    const finish = (next: Partial<Omit<Forecast<T>, 'reload'>>): void => {
      if (id === latest.current) setState((s) => ({ ...s, error: null, ...next, loading: false }))
    }
    setState((s) => ({ ...s, loading: true }))
    action().then((data) => finish({ data }), (error: unknown) => finish({ error: errorText(error) }))
  }
  useEffect(() => {
    if (key === null) {
      latest.current++
      setState({ data: null, error: null, loading: false })
      return
    }
    const timer = setTimeout(() => run(() => current.current()), delayMs)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  useEffect(() => () => void latest.current++, [])
  return { ...state, reload: (action) => run(action ?? (() => current.current())) }
}
