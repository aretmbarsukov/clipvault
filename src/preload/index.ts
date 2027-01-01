import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { CHANNEL_PREFIX, CHANNELS, EVENT_CHANNEL, type Bridge, type BridgeApi } from '@shared/ipc'
import type { AppEvent } from '@shared/types'

const api = Object.fromEntries(
  CHANNELS.map((channel) => [channel, (...args: unknown[]) => ipcRenderer.invoke(CHANNEL_PREFIX + channel, ...args)])
) as unknown as BridgeApi

const bridge: Bridge = {
  api,
  onEvent(listener) {
    const handler = (_: IpcRendererEvent, event: AppEvent): void => listener(event)
    ipcRenderer.on(EVENT_CHANNEL, handler)
    return () => ipcRenderer.removeListener(EVENT_CHANNEL, handler)
  }
}

contextBridge.exposeInMainWorld('clipvault', bridge)
