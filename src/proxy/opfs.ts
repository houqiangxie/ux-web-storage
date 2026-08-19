import type { MediatorProps } from '@/extends/mediator'
import mediator from '@/extends/mediator'
import { type OpfsBroadcastMessage, broadcastOpfsChange, initOpfsBroadcast } from '@/extends/opfs-broadcast'
import { deserializeValue, serializeValue } from '@/proxy/transform'
import { runOpfsWorker } from '@/proxy/opfs-worker'

const createMediator = () => mediator.install({})

const defaultEvents: MediatorProps = createMediator()

const LIB_ROOT = 'ux-web-storage'
const FILE_PREFIX = 'k_'
const BINARY_MAGIC = [0x55, 0x58, 0x57, 0x53] // UXWS
const BINARY_HEADER_SIZE = 9
const INLINE_BROADCAST_MAX = 64 * 1024

type BinaryKind = 'arraybuffer' | 'view' | 'blob' | 'file'

interface BinaryMeta {
  expire: number | null
  kind: BinaryKind
  mime?: string
  name?: string
  lastModified?: number
  ctor?: string
}

interface JsonRecord {
  expire: number | null
  type: string
  value: any
}

interface ReadResult {
  exists: boolean
  expired: boolean
  expire: number | null
  value: any
}

interface WritePayload {
  chunks: ArrayBuffer[]
  transfer: Transferable[]
}

type WorkerOp =
  | 'write'
  | 'writeMany'
  | 'read'
  | 'readMany'
  | 'remove'
  | 'removeMany'
  | 'listValid'
  | 'clear'

interface WorkerRequest {
  id: number
  op: WorkerOp
  dirParts: string[]
  fileName?: string
  chunks?: ArrayBuffer[]
  files?: Array<{ fileName: string; chunks: ArrayBuffer[] }>
  fileNames?: string[]
}

interface WorkerResponse {
  id: number
  ok: boolean
  error?: string
  buffer?: ArrayBuffer
  missing?: boolean
  items?: Array<{ fileName: string; buffer?: ArrayBuffer; missing?: boolean }>
  keys?: string[]
  purged?: string[]
}

class PromiseLock {
  private chain: Promise<void> = Promise.resolve()

  run<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.chain.then(fn, fn)
    this.chain = task.then(() => undefined, () => undefined)
    return task
  }
}

/**
 * Reader-writer lock: shared for file ops, exclusive for clear / listValid.
 * Admission is serialized on `chain` so a queued exclusive cannot race a
 * shared waiter that resumed from the same predecessor promise.
 */
class StoreCoordinator {
  private chain: Promise<void> = Promise.resolve()
  private activeShared = 0
  private sharedDrainWaiters: Array<() => void> = []

  private waitForSharedDrain(): Promise<void> {
    if (this.activeShared === 0)
      return Promise.resolve()
    return new Promise((resolve) => {
      this.sharedDrainWaiters.push(resolve)
    })
  }

  private releaseShared() {
    this.activeShared--
    if (this.activeShared === 0) {
      const waiters = this.sharedDrainWaiters
      this.sharedDrainWaiters = []
      waiters.forEach(wake => wake())
    }
  }

  runShared<T>(fn: () => Promise<T>): Promise<T> {
    let admit!: () => void
    const admitted = new Promise<void>((resolve) => {
      admit = resolve
    })

    this.chain = this.chain.then(() => {
      this.activeShared++
      admit()
    }, () => {
      this.activeShared++
      admit()
    })

    return admitted.then(fn).finally(() => this.releaseShared())
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let start!: () => void
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    let release!: () => void
    const done = new Promise<void>((resolve) => {
      release = resolve
    })

    this.chain = this.chain
      .then(() => this.waitForSharedDrain(), () => this.waitForSharedDrain())
      .then(() => {
        start()
        return done
      })

    return started.then(fn).finally(() => release())
  }
}

const fileLocks = new Map<string, PromiseLock>()
const storeCoordinators = new Map<string, StoreCoordinator>()

function getFileLock(lockName: string) {
  let lock = fileLocks.get(lockName)
  if (!lock) {
    lock = new PromiseLock()
    fileLocks.set(lockName, lock)
  }
  return lock
}

function getStoreCoordinator(storeKey: string) {
  let coordinator = storeCoordinators.get(storeKey)
  if (!coordinator) {
    coordinator = new StoreCoordinator()
    storeCoordinators.set(storeKey, coordinator)
  }
  return coordinator
}

async function withFileLock<T>(
  storeKey: string,
  fileKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const coordinator = getStoreCoordinator(storeKey)
  const fileLock = getFileLock(`${storeKey}\0${fileKey}`)
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined

  return coordinator.runShared(() => fileLock.run(async () => {
    if (!locks?.request)
      return fn()

    return locks.request(`ux-web-storage:opfs:store:${storeKey}`, { mode: 'shared' }, () =>
      locks.request(`ux-web-storage:opfs:file:${storeKey}:${fileKey}`, { mode: 'exclusive' }, fn),
    )
  }))
}

async function withStoreExclusive<T>(
  storeKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const coordinator = getStoreCoordinator(storeKey)
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined

  return coordinator.runExclusive(async () => {
    if (!locks?.request)
      return fn()
    return locks.request(`ux-web-storage:opfs:store:${storeKey}`, { mode: 'exclusive' }, fn)
  })
}

function encodeFileName(key: string) {
  return `${FILE_PREFIX}${encodeURIComponent(key)}`
}

function isBinaryValue(value: unknown): value is ArrayBuffer | ArrayBufferView | Blob {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value))
    return true
  return typeof Blob !== 'undefined' && value instanceof Blob
}

function resolveExpireAt(expire?: number, previousExpire?: number | null) {
  if (expire !== undefined)
    return expire > 0 ? expire + Date.now() : null
  // Ignore already-expired timestamps so update() does not revive a dead TTL.
  if (previousExpire != null && previousExpire > Date.now())
    return previousExpire
  return null
}

function getTypedArrayCtor(name: string) {
  const ctor = (globalThis as Record<string, unknown>)[name]
  if (typeof ctor === 'function')
    return ctor as new (buffer: ArrayBuffer) => ArrayBufferView
  return Uint8Array
}

function canInlineBroadcast(value: any): boolean {
  if (typeof value === 'function' || typeof value === 'symbol')
    return false

  if (isBinaryValue(value)) {
    if (typeof Blob !== 'undefined' && value instanceof Blob)
      return value.size <= INLINE_BROADCAST_MAX
    if (value instanceof ArrayBuffer)
      return value.byteLength <= INLINE_BROADCAST_MAX
    return (value as ArrayBufferView).byteLength <= INLINE_BROADCAST_MAX
  }

  try {
    return JSON.stringify(serializeValue(value)).length <= INLINE_BROADCAST_MAX
  }
  catch {
    return false
  }
}

interface OpfsContext {
  dirName: string
  storeName: string
  events: MediatorProps
  dirParts: string[]
  storeKey: string
  purged?: Promise<void>
}

export interface OpfsInstance {
  get: <T = any>(key: string) => Promise<T | undefined>
  set: (key: string, value: any, expire?: number) => Promise<void>
  setMany: (entries: [string, any][], expire?: number) => Promise<void>
  getMany: <T = any>(keys: string[]) => Promise<T[]>
  update: <T = any>(
    key: string,
    updater: (oldValue: T | undefined) => T,
    expire?: number,
  ) => Promise<void>
  del: (key: string) => Promise<void>
  delMany: (keys: string[]) => Promise<void>
  clear: () => Promise<void>
  keys: () => Promise<string[]>
  values: <T = any>() => Promise<T[]>
  entries: <T = any>() => Promise<[string, T][]>
  on: (key: string, callback?: (...args: unknown[]) => void) => void
  off: (key: string, callback?: (...args: unknown[]) => void) => void
}

const opfsInstanceRegistry = new Map<string, OpfsInstance>()
const opfsContextRegistry = new Map<string, OpfsContext>()
const namedOpfsRegistry = new Map<string, OpfsInstance>()

let defaultContext: OpfsContext | undefined
let defaultOpfsConfig = { dirName: 'opfs-store', storeName: 'opfs' }

function buildOpfsKey(dirName: string, storeName: string) {
  return `${dirName}\0${storeName}`
}

function isDefaultOpfsConfig(dirName: string, storeName: string) {
  return dirName === defaultOpfsConfig.dirName && storeName === defaultOpfsConfig.storeName
}

function splitPath(name: string) {
  const parts = name.split(/[/\\]/).filter(Boolean)
  if (!parts.length || parts.some(part => part === '.' || part === '..'))
    throw new Error(`[ux-web-storage] Invalid OPFS path segment "${name}".`)
  return parts
}

function storeDirParts(dirName: string, storeName: string) {
  return [LIB_ROOT, ...splitPath(dirName), ...splitPath(storeName)]
}

/**
 * Whether the current environment supports OPFS.
 */
export function isSupported() {
  return typeof navigator !== 'undefined'
    && !!navigator.storage
    && typeof (navigator.storage as StorageManager & { getDirectory?: unknown }).getDirectory === 'function'
}

function createOpfsContextObject(dirName: string, storeName: string, events: MediatorProps): OpfsContext {
  return {
    dirName,
    storeName,
    events,
    dirParts: storeDirParts(dirName, storeName),
    storeKey: buildOpfsKey(dirName, storeName),
  }
}

function registerOpfsContext(ctx: OpfsContext) {
  opfsContextRegistry.set(ctx.storeKey, ctx)
  if (!opfsInstanceRegistry.has(ctx.storeKey))
    opfsInstanceRegistry.set(ctx.storeKey, createOpfsContext(ctx))
}

function getDefaultContext(): OpfsContext {
  if (!defaultContext) {
    const { dirName, storeName } = defaultOpfsConfig
    defaultContext = createOpfsContextObject(dirName, storeName, defaultEvents)
    registerOpfsContext(defaultContext)
  }
  return defaultContext
}

function getDefaultOpfs(): OpfsInstance {
  getDefaultContext()
  const { dirName, storeName } = defaultOpfsConfig
  return getOpfs(dirName, storeName)
}

/**
 * Configure the default OPFS store used by `opfs.get/set/...`.
 * Must be called before the first default opfs operation.
 */
export function configureDefaultStore(dirName: string, storeName: string) {
  if (defaultContext) {
    console.warn(
      '[ux-web-storage] opfs.configureDefaultStore() called after the default store was already used. '
      + 'Use getOpfs() for additional stores, or call configureDefaultStore() earlier.',
    )
    return
  }
  defaultOpfsConfig = { dirName, storeName }
  defaultContext = createOpfsContextObject(dirName, storeName, defaultEvents)
  registerOpfsContext(defaultContext)
}

/**
 * Get a shared OPFS instance for the given directory and store.
 * The same `(dirName, storeName)` always returns the same instance.
 */
export function getOpfs(dirName: string, storeName: string): OpfsInstance {
  const cacheKey = buildOpfsKey(dirName, storeName)
  let instance = opfsInstanceRegistry.get(cacheKey)
  if (!instance) {
    const ctx = createOpfsContextObject(
      dirName,
      storeName,
      isDefaultOpfsConfig(dirName, storeName) ? defaultEvents : createMediator(),
    )
    opfsContextRegistry.set(cacheKey, ctx)
    instance = createOpfsContext(ctx)
    opfsInstanceRegistry.set(cacheKey, instance)
  }
  return instance
}

/**
 * Alias of `getOpfs()`. Returns a cached singleton instance per store.
 */
export function createOpfs(dirName: string, storeName: string): OpfsInstance {
  return getOpfs(dirName, storeName)
}

/**
 * Register an OPFS instance under a short name for cross-module access.
 *
 * @example
 * // init.ts
 * opfs.registerOpfs('files', 'my-app', 'files')
 *
 * // any module
 * opfs.useOpfs('files').set('avatar', file)
 */
export function registerOpfs(
  name: string,
  dirName: string,
  storeName: string,
): OpfsInstance {
  const instance = getOpfs(dirName, storeName)
  namedOpfsRegistry.set(name, instance)
  return instance
}

/**
 * Get a previously registered OPFS instance by name.
 */
export function useOpfs(name: string): OpfsInstance {
  const instance = namedOpfsRegistry.get(name)
  if (!instance) {
    throw new Error(
      `[ux-web-storage] OPFS "${name}" is not registered. Call registerOpfs("${name}", dirName, storeName) first.`,
    )
  }
  return instance
}

function createOpfsContext(ctx: OpfsContext): OpfsInstance {
  return {
    get: key => getWithContext(key, ctx),
    set: (key, value, expire) => setWithContext(key, value, expire, ctx),
    setMany: (entries, expire) => setManyWithContext(entries, expire, ctx),
    getMany: keys => getManyWithContext(keys, ctx),
    update: (key, updater, expire) => updateWithContext(key, updater, expire, ctx),
    del: key => delWithContext(key, ctx),
    delMany: keys => delManyWithContext(keys, ctx),
    clear: () => clearWithContext(ctx),
    keys: () => keysWithContext(ctx),
    values: () => valuesWithContext(ctx),
    entries: () => entriesWithContext(ctx),
    on: (key, callback = () => {}) => ctx.events.subscribe?.(key, callback),
    off: (key, callback) => ctx.events.unsubscribe?.(key, callback),
  }
}

interface PublishOptions {
  broadcast?: boolean
}

function publishAfterWrite(
  ctx: OpfsContext,
  key: string,
  value: any,
  options?: PublishOptions,
) {
  ctx.events.publish?.(key, value)
  if (options?.broadcast === false)
    return

  const inline = canInlineBroadcast(value)
  broadcastOpfsChange({
    dirName: ctx.dirName,
    storeName: ctx.storeName,
    key,
    action: 'set',
    inline,
    value: inline ? value : undefined,
  })
}

function publishDelete(
  ctx: OpfsContext,
  key: string,
  options?: PublishOptions,
) {
  ctx.events.publish?.(key, null)
  if (options?.broadcast === false)
    return
  broadcastOpfsChange({
    dirName: ctx.dirName,
    storeName: ctx.storeName,
    key,
    action: 'del',
  })
}

function publishPurged(ctx: OpfsContext, keys: string[]) {
  keys.forEach(key => publishDelete(ctx, key))
}

/* -------------------- Worker bridge -------------------- */

let opfsWorker: Worker | null = null
let workerReqId = 0
const workerPending = new Map<number, {
  resolve: (value: WorkerResponse) => void
  reject: (error: Error) => void
}>()

function resetWorker(error: Error) {
  const pending = Array.from(workerPending.values())
  workerPending.clear()
  pending.forEach(item => item.reject(error))

  if (opfsWorker) {
    try {
      opfsWorker.terminate()
    }
    catch {}
    opfsWorker = null
  }
}

function getOpfsWorker() {
  if (opfsWorker)
    return opfsWorker

  if (typeof Worker === 'undefined') {
    throw new TypeError(
      '[ux-web-storage] OPFS requires Web Workers in this environment.',
    )
  }

  if (!isSupported())
    throw new Error('[ux-web-storage] OPFS is not supported in this environment.')

  const source = `(${runOpfsWorker.toString()})()`
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
  try {
    opfsWorker = new Worker(url)
  }
  finally {
    URL.revokeObjectURL(url)
  }

  opfsWorker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const pending = workerPending.get(event.data.id)
    if (!pending)
      return
    workerPending.delete(event.data.id)
    if (event.data.ok)
      pending.resolve(event.data)
    else
      pending.reject(new Error(event.data.error || 'OPFS worker request failed.'))
  }

  opfsWorker.onerror = (event) => {
    resetWorker(new Error(event.message || 'OPFS worker crashed.'))
  }

  opfsWorker.onmessageerror = () => {
    resetWorker(new Error('OPFS worker message error.'))
  }

  return opfsWorker
}

function callWorker(request: Omit<WorkerRequest, 'id'>, transfer: Transferable[] = []) {
  const id = ++workerReqId
  return new Promise<WorkerResponse>((resolve, reject) => {
    workerPending.set(id, { resolve, reject })
    try {
      getOpfsWorker().postMessage({ ...request, id }, transfer)
    }
    catch (err) {
      workerPending.delete(id)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

function toArrayBuffer(view: Uint8Array): ArrayBuffer {
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer
}

function createBinaryHeader(meta: BinaryMeta) {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta))
  const header = new Uint8Array(BINARY_HEADER_SIZE + metaBytes.length)
  header[0] = BINARY_MAGIC[0]
  header[1] = BINARY_MAGIC[1]
  header[2] = BINARY_MAGIC[2]
  header[3] = BINARY_MAGIC[3]
  header[4] = 1
  new DataView(header.buffer).setUint32(5, metaBytes.length, true)
  header.set(metaBytes, BINARY_HEADER_SIZE)
  return header
}

function isBinaryFile(bytes: Uint8Array) {
  return bytes.length >= BINARY_HEADER_SIZE
    && bytes[0] === BINARY_MAGIC[0]
    && bytes[1] === BINARY_MAGIC[1]
    && bytes[2] === BINARY_MAGIC[2]
    && bytes[3] === BINARY_MAGIC[3]
}

async function buildBinaryPayload(
  value: ArrayBuffer | ArrayBufferView | Blob,
  expire: number | null,
): Promise<WritePayload> {
  let meta: BinaryMeta
  let payload: ArrayBuffer

  if (typeof File !== 'undefined' && value instanceof File) {
    meta = {
      expire,
      kind: 'file',
      mime: value.type,
      name: value.name,
      lastModified: value.lastModified,
    }
    payload = await value.arrayBuffer()
  }
  else if (typeof Blob !== 'undefined' && value instanceof Blob) {
    meta = { expire, kind: 'blob', mime: value.type }
    payload = await value.arrayBuffer()
  }
  else if (value instanceof ArrayBuffer) {
    meta = { expire, kind: 'arraybuffer' }
    payload = value.slice(0)
  }
  else {
    const view = value as ArrayBufferView
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    payload = toArrayBuffer(bytes)
    meta = {
      expire,
      kind: 'view',
      ctor: Object.prototype.toString.call(value).slice(8, -1),
    }
  }

  const header = createBinaryHeader(meta)
  const headerBuffer = toArrayBuffer(header)
  return {
    chunks: [headerBuffer, payload],
    transfer: [headerBuffer, payload],
  }
}

function buildJsonPayload(value: any, expire: number | null): WritePayload {
  const serialized = serializeValue(value)
  const record: JsonRecord = {
    expire,
    type: serialized.type,
    value: serialized.value,
  }
  const bytes = new TextEncoder().encode(JSON.stringify(record))
  const buffer = toArrayBuffer(bytes)
  return { chunks: [buffer], transfer: [buffer] }
}

async function buildWritePayload(
  value: any,
  expire: number | undefined,
  previousExpire?: number | null,
): Promise<WritePayload> {
  const expireAt = resolveExpireAt(expire, previousExpire)
  if (isBinaryValue(value))
    return buildBinaryPayload(value, expireAt)
  return buildJsonPayload(value, expireAt)
}

async function restoreBinary(meta: BinaryMeta, payload: Blob) {
  if (meta.kind === 'file') {
    return new File([payload], meta.name || 'file', {
      type: meta.mime || '',
      lastModified: meta.lastModified,
    })
  }
  if (meta.kind === 'blob')
    return payload.slice(0, payload.size, meta.mime || '')

  const buffer = await payload.arrayBuffer()
  if (meta.kind === 'arraybuffer')
    return buffer
  if (meta.ctor === 'DataView')
    return new DataView(buffer)
  return new (getTypedArrayCtor(meta.ctor || 'Uint8Array'))(buffer)
}

async function parseBinaryRecord(bytes: Uint8Array): Promise<ReadResult> {
  if (bytes[4] !== 1)
    throw new Error('[ux-web-storage] Unsupported OPFS binary record version.')

  const metaLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(5, true)
  const metaEnd = BINARY_HEADER_SIZE + metaLength
  if (metaEnd > bytes.byteLength)
    throw new Error('[ux-web-storage] Invalid OPFS binary record.')

  const meta = JSON.parse(
    new TextDecoder().decode(bytes.subarray(BINARY_HEADER_SIZE, metaEnd)),
  ) as BinaryMeta
  const expired = !!(meta.expire && meta.expire <= Date.now())
  if (expired)
    return { exists: true, expired: true, expire: meta.expire, value: null }

  const payload = new Blob([toArrayBuffer(bytes.subarray(metaEnd))])
  const value = await restoreBinary(meta, payload)
  return { exists: true, expired: false, expire: meta.expire ?? null, value }
}

function parseJsonRecord(raw: string): ReadResult {
  const record = JSON.parse(raw) as JsonRecord
  const expire = record.expire ?? null
  const expired = !!(expire && expire <= Date.now())
  if (expired)
    return { exists: true, expired: true, expire, value: null }

  return {
    exists: true,
    expired: false,
    expire,
    value: deserializeValue(record.type, record.value),
  }
}

async function parseRecordBuffer(buffer: ArrayBuffer | null | undefined): Promise<ReadResult> {
  if (!buffer || !buffer.byteLength)
    return { exists: false, expired: false, expire: null, value: null }

  const bytes = new Uint8Array(buffer)
  if (isBinaryFile(bytes))
    return parseBinaryRecord(bytes)

  return parseJsonRecord(new TextDecoder().decode(bytes))
}

async function workerWrite(ctx: OpfsContext, key: string, payload: WritePayload) {
  await callWorker({
    op: 'write',
    dirParts: ctx.dirParts,
    fileName: encodeFileName(key),
    chunks: payload.chunks,
  }, payload.transfer)
}

async function workerRead(ctx: OpfsContext, key: string) {
  return callWorker({
    op: 'read',
    dirParts: ctx.dirParts,
    fileName: encodeFileName(key),
  })
}

async function workerRemove(ctx: OpfsContext, key: string) {
  await callWorker({
    op: 'remove',
    dirParts: ctx.dirParts,
    fileName: encodeFileName(key),
  })
}

async function readRecord(ctx: OpfsContext, key: string): Promise<ReadResult> {
  const response = await workerRead(ctx, key)
  if (response.missing)
    return { exists: false, expired: false, expire: null, value: null }

  try {
    return await parseRecordBuffer(response.buffer)
  }
  catch {
    await workerRemove(ctx, key)
    publishDelete(ctx, key)
    return { exists: false, expired: false, expire: null, value: null }
  }
}

async function ensurePurged(ctx: OpfsContext) {
  if (!ctx.purged) {
    const task = withStoreExclusive(ctx.storeKey, async () => {
      const response = await callWorker({
        op: 'listValid',
        dirParts: ctx.dirParts,
      })
      publishPurged(ctx, response.purged || [])
    })
    ctx.purged = task
    task.catch(() => {
      if (ctx.purged === task)
        ctx.purged = undefined
    })
  }
  await ctx.purged
}

async function listValidKeys(ctx: OpfsContext) {
  return withStoreExclusive(ctx.storeKey, async () => {
    const response = await callWorker({
      op: 'listValid',
      dirParts: ctx.dirParts,
    })
    publishPurged(ctx, response.purged || [])
    ctx.purged = Promise.resolve()
    return response.keys || []
  })
}

async function getWithContext<T = any>(
  key: string,
  ctx: OpfsContext,
): Promise<T | undefined> {
  return withFileLock(ctx.storeKey, key, async () => {
    const record = await readRecord(ctx, key)
    if (record.expired) {
      await workerRemove(ctx, key)
      publishDelete(ctx, key)
      return undefined
    }
    if (!record.exists)
      return undefined
    return record.value as T
  })
}

async function setWithContext(
  key: string,
  value: any,
  expire: number | undefined,
  ctx: OpfsContext,
): Promise<void> {
  const payload = await buildWritePayload(value, expire)
  await withFileLock(ctx.storeKey, key, async () => {
    await workerWrite(ctx, key, payload)
  })
  publishAfterWrite(ctx, key, value)
}

async function setManyWithContext(
  entries: [string, any][],
  expire: number | undefined,
  ctx: OpfsContext,
): Promise<void> {
  if (!entries.length)
    return

  const prepared = await Promise.all(entries.map(async ([key, value]) => {
    const payload = await buildWritePayload(value, expire)
    return { key, value, payload }
  }))

  await Promise.all(prepared.map(item =>
    withFileLock(ctx.storeKey, item.key, () => workerWrite(ctx, item.key, item.payload)),
  ))

  prepared.forEach(item => publishAfterWrite(ctx, item.key, item.value))
}

async function getManyWithContext<T = any>(
  keys: string[],
  ctx: OpfsContext,
): Promise<T[]> {
  if (!keys.length)
    return []

  return Promise.all(keys.map(key => getWithContext<T>(key, ctx))) as Promise<T[]>
}

async function updateWithContext<T = any>(
  key: string,
  updater: (oldValue: T | undefined) => T,
  expire: number | undefined,
  ctx: OpfsContext,
): Promise<void> {
  let newValue!: T
  await withFileLock(ctx.storeKey, key, async () => {
    const record = await readRecord(ctx, key)
    if (record.expired)
      await workerRemove(ctx, key)

    const oldValue = (!record.exists || record.expired)
      ? undefined
      : record.value as T | undefined
    newValue = updater(oldValue)
    const previousExpire = (!record.exists || record.expired) ? null : record.expire
    const payload = await buildWritePayload(newValue, expire, previousExpire)
    await workerWrite(ctx, key, payload)
  })
  publishAfterWrite(ctx, key, newValue)
}

async function delWithContext(
  key: string,
  ctx: OpfsContext,
  options?: PublishOptions,
): Promise<void> {
  await withFileLock(ctx.storeKey, key, async () => {
    await workerRemove(ctx, key)
  })
  publishDelete(ctx, key, options)
}

async function delManyWithContext(
  keys: string[],
  ctx: OpfsContext,
): Promise<void> {
  if (!keys.length)
    return

  await Promise.all(keys.map(key =>
    withFileLock(ctx.storeKey, key, () => workerRemove(ctx, key)),
  ))

  keys.forEach(key => publishDelete(ctx, key))
}

async function clearWithContext(ctx: OpfsContext): Promise<void> {
  const keys = await withStoreExclusive(ctx.storeKey, async () => {
    const listed = await callWorker({
      op: 'listValid',
      dirParts: ctx.dirParts,
    })
    await callWorker({
      op: 'clear',
      dirParts: ctx.dirParts,
    })
    ctx.purged = Promise.resolve()
    return [...(listed.keys || []), ...(listed.purged || [])]
  })

  keys.forEach(key => publishDelete(ctx, key))
}

async function keysWithContext(ctx: OpfsContext): Promise<string[]> {
  return listValidKeys(ctx)
}

async function readPresentValue<T>(
  key: string,
  ctx: OpfsContext,
): Promise<{ present: true; value: T } | { present: false }> {
  return withFileLock(ctx.storeKey, key, async () => {
    const record = await readRecord(ctx, key)
    if (record.expired) {
      await workerRemove(ctx, key)
      publishDelete(ctx, key)
      return { present: false }
    }
    if (!record.exists)
      return { present: false }
    return { present: true, value: record.value as T }
  })
}

async function valuesWithContext<T = any>(ctx: OpfsContext): Promise<T[]> {
  const storeKeys = await listValidKeys(ctx)
  if (!storeKeys.length)
    return []

  const results = await Promise.all(storeKeys.map(key => readPresentValue<T>(key, ctx)))
  const values: T[] = []
  results.forEach((result) => {
    if (result.present)
      values.push(result.value)
  })
  return values
}

async function entriesWithContext<T = any>(ctx: OpfsContext): Promise<[string, T][]> {
  const storeKeys = await listValidKeys(ctx)
  if (!storeKeys.length)
    return []

  const results = await Promise.all(storeKeys.map(key => readPresentValue<T>(key, ctx)))
  const items: [string, T][] = []
  storeKeys.forEach((key, index) => {
    const result = results[index]
    if (result.present)
      items.push([key, result.value])
  })
  return items
}

async function handleRemoteOpfsChange(message: OpfsBroadcastMessage) {
  const cacheKey = buildOpfsKey(message.dirName, message.storeName)
  let ctx = opfsContextRegistry.get(cacheKey)
  if (!ctx) {
    getOpfs(message.dirName, message.storeName)
    ctx = opfsContextRegistry.get(cacheKey)
  }
  if (!ctx)
    return

  if (message.action === 'del') {
    publishDelete(ctx, message.key, { broadcast: false })
    return
  }

  if (message.inline) {
    publishAfterWrite(ctx, message.key, message.value, { broadcast: false })
    return
  }

  const result = await readPresentValue(message.key, ctx)
  if (!result.present)
    publishDelete(ctx, message.key, { broadcast: false })
  else
    publishAfterWrite(ctx, message.key, result.value, { broadcast: false })
}

if (typeof window !== 'undefined') {
  initOpfsBroadcast(handleRemoteOpfsChange)

  const schedule = typeof requestIdleCallback === 'function'
    ? (cb: () => void) => requestIdleCallback(() => cb(), { timeout: 2000 })
    : (cb: () => void) => setTimeout(cb, 0)

  schedule(() => {
    try {
      const ctx = getDefaultContext()
      ensurePurged(ctx)
    }
    catch {}
  })
}

/**
 * Get a value by its key.
 */
export function get<T = any>(key: string): Promise<T | undefined> {
  return getDefaultOpfs().get<T>(key)
}

/**
 * Set a value with a key.
 */
export function set(
  key: string,
  value: any,
  expire?: number,
): Promise<void> {
  return getDefaultOpfs().set(key, value, expire)
}

/**
 * Set multiple values at once.
 */
export function setMany(
  entries: [string, any][],
  expire?: number,
): Promise<void> {
  return getDefaultOpfs().setMany(entries, expire)
}

/**
 * Get multiple values by their keys
 */
export function getMany<T = any>(keys: string[]): Promise<T[]> {
  return getDefaultOpfs().getMany<T>(keys)
}

/**
 * Update a value atomically.
 */
export function update<T = any>(
  key: string,
  updater: (oldValue: T | undefined) => T,
  expire?: number,
): Promise<void> {
  return getDefaultOpfs().update(key, updater, expire)
}

/**
 * Delete a particular key from the store.
 */
export function del(key: string): Promise<void> {
  return getDefaultOpfs().del(key)
}

/**
 * Delete multiple keys at once.
 */
export function delMany(keys: string[]): Promise<void> {
  return getDefaultOpfs().delMany(keys)
}

/**
 * Clear all values in the store.
 */
export function clear(): Promise<void> {
  return getDefaultOpfs().clear()
}

/**
 * Get all keys in the store.
 */
export function keys(): Promise<string[]> {
  return getDefaultOpfs().keys()
}

/**
 * Get all values in the store.
 */
export function values<T = any>(): Promise<T[]> {
  return getDefaultOpfs().values<T>()
}

/**
 * Get all entries in the store.
 */
export function entries<T = any>(): Promise<[string, T][]> {
  return getDefaultOpfs().entries<T>()
}

export function on(key: string, callback: (...args: unknown[]) => void = () => {}) {
  getDefaultOpfs().on(key, callback)
}

export function off(key: string, callback?: (...args: unknown[]) => void) {
  getDefaultOpfs().off(key, callback)
}
