import { getPrefix } from '@/shared'

export type DbBroadcastAction = 'set' | 'del'

export interface DbBroadcastMessage {
  tabId: string
  dbName: string
  storeName: string
  key: IDBValidKey
  action: DbBroadcastAction
}

const tabId = `${Date.now()}-${Math.random().toString(36).slice(2)}`

let channel: BroadcastChannel | null = null

function getChannelName() {
  return `${getPrefix()}ux-web-storage:db`
}

export function broadcastDbChange(
  message: Omit<DbBroadcastMessage, 'tabId'>,
) {
  if (!channel)
    return
  channel.postMessage({ ...message, tabId })
}

export function initDbBroadcast(
  onMessage: (message: DbBroadcastMessage) => void,
) {
  if (typeof BroadcastChannel === 'undefined')
    return

  channel = new BroadcastChannel(getChannelName())
  channel.onmessage = (event: MessageEvent<DbBroadcastMessage>) => {
    const message = event.data
    if (!message || message.tabId === tabId)
      return
    onMessage(message)
  }
}
