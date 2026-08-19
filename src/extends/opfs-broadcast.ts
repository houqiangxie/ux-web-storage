import { getPrefix } from '@/shared'

export type OpfsBroadcastAction = 'set' | 'del'

export interface OpfsBroadcastMessage {
  tabId: string
  dirName: string
  storeName: string
  key: string
  action: OpfsBroadcastAction
  /** True when `value` is included (small payloads only). */
  inline?: boolean
  value?: any
}

const tabId = `${Date.now()}-${Math.random().toString(36).slice(2)}`

let channel: BroadcastChannel | null = null

function getChannelName() {
  return `${getPrefix()}ux-web-storage:opfs`
}

export function broadcastOpfsChange(
  message: Omit<OpfsBroadcastMessage, 'tabId'>,
) {
  if (!channel)
    return
  channel.postMessage({ ...message, tabId })
}

export function initOpfsBroadcast(
  onMessage: (message: OpfsBroadcastMessage) => void,
) {
  if (typeof BroadcastChannel === 'undefined')
    return

  channel = new BroadcastChannel(getChannelName())
  channel.onmessage = (event: MessageEvent<OpfsBroadcastMessage>) => {
    const message = event.data
    if (!message || message.tabId === tabId)
      return
    onMessage(message)
  }
}
