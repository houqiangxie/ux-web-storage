interface CacheEntry {
  raw: string
  decoded: any
}

const decodeCache = new WeakMap<object, Map<string, CacheEntry>>()

export function getCachedDecode(
  target: object,
  property: string,
  raw: string,
  decodeFn: (raw: string) => any,
): any {
  let cacheMap = decodeCache.get(target)
  if (!cacheMap) {
    cacheMap = new Map()
    decodeCache.set(target, cacheMap)
  }

  const cached = cacheMap.get(property)
  if (cached && cached.raw === raw)
    return cached.decoded

  const decoded = decodeFn(raw)
  if (decoded !== undefined)
    cacheMap.set(property, { raw, decoded })
  return decoded
}

export function setCachedDecode(
  target: object,
  property: string,
  raw: string,
  decoded: any,
) {
  let cacheMap = decodeCache.get(target)
  if (!cacheMap) {
    cacheMap = new Map()
    decodeCache.set(target, cacheMap)
  }
  cacheMap.set(property, { raw, decoded })
}

export function invalidateCache(target: object, property: string) {
  decodeCache.get(target)?.delete(property)
}

export function invalidateAllCache(target: object) {
  decodeCache.delete(target)
}

const storageIds = new WeakMap<object, number>()
let nextStorageId = 0

function nestedWriteKey(storage: object, key: string) {
  let id = storageIds.get(storage)
  if (id === undefined) {
    id = ++nextStorageId
    storageIds.set(storage, id)
  }
  return `${id}:${key}`
}

const pendingNestedWrites = new Map<string, () => void>()
let nestedFlushScheduled = false

function flushNestedWrites() {
  nestedFlushScheduled = false
  const writes = [...pendingNestedWrites.values()]
  pendingNestedWrites.clear()
  writes.forEach(fn => fn())
}

export function scheduleNestedWrite(
  storage: object,
  key: string,
  writeFn: () => void,
) {
  pendingNestedWrites.set(nestedWriteKey(storage, key), writeFn)
  if (!nestedFlushScheduled) {
    nestedFlushScheduled = true
    queueMicrotask(flushNestedWrites)
  }
}
