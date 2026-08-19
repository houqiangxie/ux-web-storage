// mediator.ts
export interface MediatorProps {
  uuid?: number
  publish?: (topic: string, ...args: unknown[]) => void
  subscribe?: (topic: string, callback: (...args: unknown[]) => void) => void
  unsubscribe?: (topic: string, callback?: (...args: unknown[]) => void) => void
}

function createMediatorInstance() {
  const topics: Record<string, { callback: (...args: unknown[]) => void; uuid: number }[]> = {}
  let uuid = 0

  function subscribe(topic: string, callback: (...args: unknown[]) => void) {
    uuid++
    topics[topic] = topics[topic]
      ? [...topics[topic], { callback, uuid }]
      : [{ callback, uuid }]
  }

  function unsubscribe(topic: string, callback?: (...args: unknown[]) => void) {
    if (!topics[topic])
      return

    if (!callback) {
      delete topics[topic]
      return
    }

    topics[topic] = topics[topic].filter(item => item.callback !== callback)
    if (!topics[topic].length)
      delete topics[topic]
  }

  function publish(topic: string, ...args: unknown[]) {
    if (topics[topic])
      topics[topic].forEach(item => item.callback(...args))
  }

  return { subscribe, unsubscribe, publish, getUuid: () => uuid }
}

const mediator = {
  install(obj: MediatorProps) {
    const instance = createMediatorInstance()
    obj.uuid = instance.getUuid()
    obj.publish = instance.publish
    obj.subscribe = instance.subscribe
    obj.unsubscribe = instance.unsubscribe
    return obj
  },
}

export default mediator
