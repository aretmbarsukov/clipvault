import { useEffect, useRef } from 'react'
import { useStore } from '../store'

/** Поле, у яке справді вводять текст або вибирають значення. */
const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLTextAreaElement ||
  target instanceof HTMLSelectElement ||
  (target instanceof HTMLInputElement && !['checkbox', 'range'].includes(target.type))

/** Поки відкрито вікно, клавіші належать йому. */
const blocked = (): boolean => useStore.getState().modal !== null || document.querySelector('dialog[open]') !== null

/**
 * Клавіші плеєра. Мають працювати, де б не був фокус після кліку мишею, але не заважати
 * вводу тексту, меню та модальним вікнам. Після Tab пробіл і Enter натискають вибраний елемент.
 */
export function usePlayerKeys(actions: (shift: boolean) => Record<string, () => void>): void {
  const tabbing = useRef(false)
  useEffect(() => {
    const onPointerDown = (): void => void (tabbing.current = false)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.ctrlKey || event.altKey || event.metaKey || blocked()) return
      if (event.code === 'Tab') return void (tabbing.current = true)
      const { target } = event
      if (isTyping(target) || (target instanceof Element && target.closest('[role=menu]'))) return
      const control = target instanceof HTMLButtonElement || target instanceof HTMLInputElement
      if (tabbing.current && control && ['Enter', 'Space'].includes(event.code)) return
      // code, а не key: клавіші мають працювати і в українській розкладці.
      const action = actions(event.shiftKey)[event.code === 'NumpadEnter' ? 'Enter' : event.code]
      if (!action) return
      event.preventDefault()
      // Утримана клавіша має перемотувати далі, а не вмикати й вимикати паузу.
      if (event.repeat && !/^(Arrow|Comma|Period)/.test(event.code)) return
      tabbing.current = false
      action()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', onPointerDown)
    }
  })
}

/** Ctrl+Z скасовує дію, а в полі вводу лишається звичайним скасуванням тексту. */
export function useUndoKey(undo: () => void): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.ctrlKey || event.altKey || event.shiftKey || event.code !== 'KeyZ' || event.repeat || blocked() || isTyping(event.target)) return
      event.preventDefault()
      undo()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })
}
