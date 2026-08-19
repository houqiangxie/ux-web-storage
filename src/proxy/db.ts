import type { MediatorProps } from '@/extends/mediator'
import mediator from '@/extends/mediator'
import { type DbBroadcastMessage, broadcastDbChange, initDbBroadcast } from '@/extends/db-broadcast'

const createMediator = () => mediator.install({})

const defaultEvents: MediatorProps = createMediator()

interface StoredRecord {
  expire: number | null
  value: any
}

class DatabaseManager {
  private db: IDBDatabase | null = null
  private readonly requiredStores = new Set<string>()
  private queue: Promise<IDBDatabase> = Promise.resolve(null as unknown as IDBDatabase)

  constructor(private readonly dbName: string) {}

  ensureStore(storeName: string): Promise<IDBDatabase> {
    this.requiredStores.add(storeName)
    const task = this.queue.then(() => this.ensureStoresReady())
    this.queue = task
    return task
  }

  private hasAllStores(): boolean {
    if (!this.db)
      return false
    return [...this.requiredStores].every(name => this.db!.objectStoreNames.contains(name))
  }

  private async ensureStoresReady(): Promise<IDBDatabase> {
    if (this.db && this.hasAllStores())
      return this.db

    if (!this.db)
      this.db = await this.openDatabase()

    if (this.hasAllStores())
      return this.db

    const nextVersion = this.db.version + 1
    this.db.close()
    this.db = null
    this.db = await this.openDatabase(nextVersion)
    return this.db
  }

  private openDatabase(version?: number): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = version === undefined
        ? indexedDB.open(this.dbName)
        : indexedDB.open(this.dbName, version)

      request.onupgradeneeded = () => {
        const db = request.result
        for (const name of this.requiredStores) {
          if (!db.objectStoreNames.contains(name))
            db.createObjectStore(name)
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  }
}

const dbManagers = new Map<string, DatabaseManager>()

function getDbManager(dbName: string) {
  let manager = dbManagers.get(dbName)
  if (!manager) {
    manager = new DatabaseManager(dbName)
    dbManagers.set(dbName, manager)
  }
  return manager
}

export function promisifyRequest<T = undefined>(
  request: IDBRequest<T> | IDBTransaction,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // @ts-expect-error - file size hacks
    request.oncomplete = request.onsuccess = () => resolve(request.result)
    // @ts-expect-error - file size hacks
    request.onabort = request.onerror = () => reject(request.error)
  })
}

type UseStore = <T>(
  txMode: IDBTransactionMode,
  callback: (store: IDBObjectStore) => T | PromiseLike<T>,
) => Promise<T>

interface DbContext {
  dbName: string
  storeName: string
  store: UseStore
  events: MediatorProps
}

export interface DbInstance {
  get: <T = any>(key: IDBValidKey) => Promise<T | undefined>
  set: (key: IDBValidKey, value: any, expire?: number) => Promise<void>
  setMany: (entries: [IDBValidKey, any][], expire?: number) => Promise<void>
  getMany: <T = any>(keys: IDBValidKey[]) => Promise<T[]>
  update: <T = any>(
    key: IDBValidKey,
    updater: (oldValue: T | undefined) => T,
    expire?: number,
  ) => Promise<void>
  del: (key: IDBValidKey) => Promise<void>
  delMany: (keys: IDBValidKey[]) => Promise<void>
  clear: () => Promise<void>
  keys: <KeyType extends IDBValidKey>() => Promise<KeyType[]>
  values: <T = any>() => Promise<T[]>
  entries: <KeyType extends IDBValidKey, ValueType = any>() => Promise<[KeyType, ValueType][]>
  on: (key: string, callback?: (...args: unknown[]) => void) => void
  off: (key: string, callback?: (...args: unknown[]) => void) => void
}

function buildStoreKey(dbName: string, storeName: string) {
  return `${dbName}\0${storeName}`
}

const dbInstanceRegistry = new Map<string, DbInstance>()
const dbContextRegistry = new Map<string, DbContext>()
const namedDbRegistry = new Map<string, DbInstance>()
const storeRegistry = new Map<string, UseStore>()

function createStore(dbName: string, storeName: string): UseStore {
  const cacheKey = buildStoreKey(dbName, storeName)
  const cached = storeRegistry.get(cacheKey)
  if (cached)
    return cached

  const manager = getDbManager(dbName)
  const useStore: UseStore = (txMode, callback) =>
    manager.ensureStore(storeName).then(db =>
      callback(db.transaction(storeName, txMode).objectStore(storeName)),
    )

  storeRegistry.set(cacheKey, useStore)
  return useStore
}

let defaultContext: DbContext | undefined
let defaultDbConfig = { dbName: 'indexdb-store', storeName: 'indexdb' }

function buildDbKey(dbName: string, storeName: string) {
  return `${dbName}\0${storeName}`
}

function isDefaultDbConfig(dbName: string, storeName: string) {
  return dbName === defaultDbConfig.dbName && storeName === defaultDbConfig.storeName
}

function registerDbContext(ctx: DbContext) {
  const cacheKey = buildDbKey(ctx.dbName, ctx.storeName)
  dbContextRegistry.set(cacheKey, ctx)
  if (!dbInstanceRegistry.has(cacheKey))
    dbInstanceRegistry.set(cacheKey, createDbContext(ctx))
}

function getDefaultContext(): DbContext {
  if (!defaultContext) {
    const { dbName, storeName } = defaultDbConfig
    const store = createStore(dbName, storeName)
    defaultContext = { dbName, storeName, store, events: defaultEvents }
    registerDbContext(defaultContext)
  }
  return defaultContext
}

function getDefaultDb(): DbInstance {
  getDefaultContext()
  const { dbName, storeName } = defaultDbConfig
  return getDb(dbName, storeName)
}

/**
 * Configure the default db store used by `db.get/set/...`.
 * Must be called before the first default db operation.
 */
export function configureDefaultStore(dbName: string, storeName: string) {
  if (defaultContext) {
    console.warn(
      '[ux-web-storage] configureDefaultStore() called after the default store was already used. '
      + 'Use getDb() for additional stores, or call configureDefaultStore() earlier.',
    )
    return
  }
  defaultDbConfig = { dbName, storeName }
  const store = createStore(dbName, storeName)
  defaultContext = { dbName, storeName, store, events: defaultEvents }
  registerDbContext(defaultContext)
}

/**
 * Get a shared db instance for the given database and object store.
 * The same `(dbName, storeName)` always returns the same instance,
 * so different modules can import and call this without re-initializing.
 * Missing object stores are created automatically — no manual version bump needed.
 */
export function getDb(dbName: string, storeName: string): DbInstance {
  const cacheKey = buildDbKey(dbName, storeName)
  let instance = dbInstanceRegistry.get(cacheKey)
  if (!instance) {
    const store = createStore(dbName, storeName)
    const events = isDefaultDbConfig(dbName, storeName) ? defaultEvents : createMediator()
    const ctx: DbContext = { dbName, storeName, store, events }
    dbContextRegistry.set(cacheKey, ctx)
    instance = createDbContext(ctx)
    dbInstanceRegistry.set(cacheKey, instance)
  }
  return instance
}

/**
 * Alias of `getDb()`. Returns a cached singleton instance per store.
 */
export function createDb(dbName: string, storeName: string): DbInstance {
  return getDb(dbName, storeName)
}

/**
 * Register a db instance under a short name for cross-module access.
 *
 * @example
 * // init.ts
 * db.registerDb('users', 'my-app', 'users')
 *
 * // any module
 * db.useDb('users').set('uid', 1)
 */
export function registerDb(
  name: string,
  dbName: string,
  storeName: string,
): DbInstance {
  const instance = getDb(dbName, storeName)
  namedDbRegistry.set(name, instance)
  return instance
}

/**
 * Get a previously registered db instance by name.
 */
export function useDb(name: string): DbInstance {
  const instance = namedDbRegistry.get(name)
  if (!instance) {
    throw new Error(
      `[ux-web-storage] Db "${name}" is not registered. Call registerDb("${name}", dbName, storeName) first.`,
    )
  }
  return instance
}

function createDbContext(ctx: DbContext): DbInstance {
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

function parseStoredRecord(record: StoredRecord | undefined) {
  if (!record)
    return { exists: false as const, value: undefined as any, expired: false }

  const expire = record.expire ?? null
  const value = record.value
  if (expire != null && expire < Date.now())
    return { exists: true as const, value: undefined as any, expired: true }

  return { exists: true as const, value, expired: false }
}

function wrapStoredValue(
  data: any,
  expire?: number,
  previousRecord?: StoredRecord,
): StoredRecord {
  let expireAt: number | null = null

  if (expire !== undefined)
    expireAt = expire > 0 ? expire + Date.now() : null
  else if (previousRecord?.expire != null && previousRecord.expire > Date.now())
    expireAt = previousRecord.expire

  return { expire: expireAt, value: data }
}

interface PublishOptions {
  broadcast?: boolean
}

async function resolveRecord(
  key: IDBValidKey,
  record: StoredRecord | undefined,
  ctx: DbContext,
) {
  const parsed = parseStoredRecord(record)
  if (parsed.expired)
    delWithContext(key, ctx).catch(() => {})

  if (!parsed.exists || parsed.expired)
    return undefined

  return parsed.value
}

function publishAfterWrite(
  ctx: DbContext,
  key: IDBValidKey,
  value: any,
  options?: PublishOptions,
) {
  ctx.events.publish?.(String(key), value)
  if (options?.broadcast === false)
    return
  broadcastDbChange({
    dbName: ctx.dbName,
    storeName: ctx.storeName,
    key,
    action: 'set',
  })
}

function publishDelete(
  ctx: DbContext,
  key: IDBValidKey,
  options?: PublishOptions,
) {
  ctx.events.publish?.(String(key), null)
  if (options?.broadcast === false)
    return
  broadcastDbChange({
    dbName: ctx.dbName,
    storeName: ctx.storeName,
    key,
    action: 'del',
  })
}

async function readStoredValue(
  key: IDBValidKey,
  ctx: DbContext,
): Promise<any | undefined> {
  return ctx.store('readonly', async (objectStore) => {
    const record = await promisifyRequest(objectStore.get(key)) as StoredRecord | undefined
    const parsed = parseStoredRecord(record)
    if (!parsed.exists || parsed.expired)
      return undefined
    return parsed.value
  })
}

async function getWithContext<T = any>(
  key: IDBValidKey,
  ctx: DbContext,
): Promise<T | undefined> {
  return ctx.store('readonly', async (objectStore) => {
    const record = await promisifyRequest(objectStore.get(key)) as StoredRecord | undefined
    return await resolveRecord(key, record, ctx) as T | undefined
  })
}

function setWithContext(
  key: IDBValidKey,
  value: any,
  expire: number | undefined,
  ctx: DbContext,
): Promise<void> {
  return ctx.store('readwrite', (objectStore) => {
    objectStore.put(wrapStoredValue(value, expire), key)
    return promisifyRequest(objectStore.transaction).then(() => {
      publishAfterWrite(ctx, key, value)
    })
  })
}

function setManyWithContext(
  entries: [IDBValidKey, any][],
  expire: number | undefined,
  ctx: DbContext,
): Promise<void> {
  return ctx.store('readwrite', (objectStore) => {
    const expireAt = expire !== undefined
      ? (expire > 0 ? expire + Date.now() : null)
      : null

    entries.forEach((entry) => {
      objectStore.put({ expire: expireAt, value: entry[1] }, entry[0])
    })
    return promisifyRequest(objectStore.transaction).then(() => {
      entries.forEach(([entryKey, entryValue]) => publishAfterWrite(ctx, entryKey, entryValue))
    })
  })
}

function getManyWithContext<T = any>(
  keys: IDBValidKey[],
  ctx: DbContext,
): Promise<T[]> {
  return ctx.store('readonly', objectStore =>
    Promise.all(
      keys.map(async (entryKey) => {
        const record = await promisifyRequest(objectStore.get(entryKey)) as StoredRecord | undefined
        return await resolveRecord(entryKey, record, ctx) as T
      }),
    ),
  )
}

function updateWithContext<T = any>(
  key: IDBValidKey,
  updater: (oldValue: T | undefined) => T,
  expire: number | undefined,
  ctx: DbContext,
): Promise<void> {
  return ctx.store(
    'readwrite',
    objectStore =>
      new Promise((resolve, reject) => {
        const request = objectStore.get(key)
        request.onerror = () => reject(request.error)
        request.onsuccess = function () {
          try {
            const record = this.result as StoredRecord | undefined
            const parsed = parseStoredRecord(record)
            if (parsed.expired)
              objectStore.delete(key)

            const oldValue = (!parsed.exists || parsed.expired)
              ? undefined
              : parsed.value as T | undefined
            const newValue = updater(oldValue)
            const previousRecord = (!parsed.exists || parsed.expired) ? undefined : record
            objectStore.put(wrapStoredValue(newValue, expire, previousRecord), key)
            resolve(promisifyRequest(objectStore.transaction).then(() => {
              publishAfterWrite(ctx, key, newValue)
            }))
          }
          catch (err) {
            reject(err)
          }
        }
      }),
  )
}

function delWithContext(
  key: IDBValidKey,
  ctx: DbContext,
  options?: PublishOptions,
): Promise<void> {
  return ctx.store('readwrite', (objectStore) => {
    objectStore.delete(key)
    return promisifyRequest(objectStore.transaction).then(() => {
      publishDelete(ctx, key, options)
    })
  })
}

function delManyWithContext(
  keys: IDBValidKey[],
  ctx: DbContext,
): Promise<void> {
  return ctx.store('readwrite', (objectStore) => {
    keys.forEach(entryKey => objectStore.delete(entryKey))
    return promisifyRequest(objectStore.transaction).then(() => {
      keys.forEach(entryKey => publishDelete(ctx, entryKey))
    })
  })
}

async function collectStoreKeys<KeyType extends IDBValidKey>(
  objectStore: IDBObjectStore,
): Promise<KeyType[]> {
  if (objectStore.getAllKeys)
    return promisifyRequest(objectStore.getAllKeys() as unknown as IDBRequest<KeyType[]>)

  const items: KeyType[] = []
  await new Promise<void>((resolve, reject) => {
    const request = objectStore.openCursor()
    request.onsuccess = function () {
      if (!this.result) {
        resolve()
        return
      }
      items.push(this.result.key as KeyType)
      this.result.continue()
    }
    request.onerror = () => reject(request.error)
  })
  return items
}

function clearWithContext(ctx: DbContext): Promise<void> {
  return ctx.store('readwrite', async (objectStore) => {
    const storeKeys = await collectStoreKeys(objectStore)
    objectStore.clear()
    await promisifyRequest(objectStore.transaction)
    storeKeys.forEach(entryKey => publishDelete(ctx, entryKey))
  })
}

function eachCursor(
  objectStore: IDBObjectStore,
  callback: (cursor: IDBCursorWithValue) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = objectStore.openCursor()
    request.onsuccess = function () {
      if (!this.result) {
        resolve()
        return
      }
      callback(this.result)
      this.result.continue()
    }
    request.onerror = () => reject(request.error)
  })
}

function keysWithContext<KeyType extends IDBValidKey>(ctx: DbContext): Promise<KeyType[]> {
  return ctx.store('readwrite', async (objectStore) => {
    const storeKeys = await collectStoreKeys<KeyType>(objectStore)
    const alive: KeyType[] = []
    const expiredKeys: IDBValidKey[] = []

    for (const key of storeKeys) {
      const record = await promisifyRequest(objectStore.get(key)) as StoredRecord | undefined
      const parsed = parseStoredRecord(record)
      if (parsed.expired) {
        objectStore.delete(key)
        expiredKeys.push(key)
      }
      else if (parsed.exists) {
        alive.push(key)
      }
    }

    await promisifyRequest(objectStore.transaction)
    expiredKeys.forEach(key => publishDelete(ctx, key))
    return alive
  })
}

function valuesWithContext<T = any>(ctx: DbContext): Promise<T[]> {
  return ctx.store('readwrite', async (objectStore) => {
    const expiredKeys: IDBValidKey[] = []

    if (objectStore.getAll && objectStore.getAllKeys) {
      const [storeKeys, records] = await Promise.all([
        promisifyRequest(objectStore.getAllKeys() as unknown as IDBRequest<IDBValidKey[]>),
        promisifyRequest(objectStore.getAll() as IDBRequest<StoredRecord[]>),
      ])

      const valuesResult: T[] = []
      for (let i = 0; i < records.length; i++) {
        const parsed = parseStoredRecord(records[i])
        if (parsed.expired) {
          objectStore.delete(storeKeys[i])
          expiredKeys.push(storeKeys[i])
        }
        else if (parsed.exists) {
          valuesResult.push(parsed.value)
        }
      }

      await promisifyRequest(objectStore.transaction)
      expiredKeys.forEach(key => publishDelete(ctx, key))
      return valuesResult
    }

    const items: T[] = []
    await eachCursor(objectStore, (cursor) => {
      const parsed = parseStoredRecord(cursor.value as StoredRecord)
      if (parsed.expired) {
        objectStore.delete(cursor.key)
        expiredKeys.push(cursor.key)
      }
      else if (parsed.exists) {
        items.push(parsed.value)
      }
    })
    await promisifyRequest(objectStore.transaction)
    expiredKeys.forEach(key => publishDelete(ctx, key))
    return items
  })
}

function entriesWithContext<KeyType extends IDBValidKey, ValueType = any>(
  ctx: DbContext,
): Promise<[KeyType, ValueType][]> {
  return ctx.store('readwrite', async (objectStore) => {
    const expiredKeys: IDBValidKey[] = []

    if (objectStore.getAll && objectStore.getAllKeys) {
      const [storeKeys, records] = await Promise.all([
        promisifyRequest(objectStore.getAllKeys() as unknown as IDBRequest<KeyType[]>),
        promisifyRequest(objectStore.getAll() as IDBRequest<StoredRecord[]>),
      ])

      const items: [KeyType, ValueType][] = []
      for (let i = 0; i < records.length; i++) {
        const parsed = parseStoredRecord(records[i])
        if (parsed.expired) {
          objectStore.delete(storeKeys[i])
          expiredKeys.push(storeKeys[i])
        }
        else if (parsed.exists) {
          items.push([storeKeys[i], parsed.value])
        }
      }

      await promisifyRequest(objectStore.transaction)
      expiredKeys.forEach(key => publishDelete(ctx, key))
      return items
    }

    const items: [KeyType, ValueType][] = []
    await eachCursor(objectStore, (cursor) => {
      const parsed = parseStoredRecord(cursor.value as StoredRecord)
      if (parsed.expired) {
        objectStore.delete(cursor.key)
        expiredKeys.push(cursor.key)
      }
      else if (parsed.exists) {
        items.push([cursor.key as KeyType, parsed.value])
      }
    })
    await promisifyRequest(objectStore.transaction)
    expiredKeys.forEach(key => publishDelete(ctx, key))
    return items
  })
}

async function handleRemoteDbChange(message: DbBroadcastMessage) {
  const cacheKey = buildDbKey(message.dbName, message.storeName)
  let ctx = dbContextRegistry.get(cacheKey)
  if (!ctx) {
    getDb(message.dbName, message.storeName)
    ctx = dbContextRegistry.get(cacheKey)
  }
  if (!ctx)
    return

  if (message.action === 'del') {
    publishDelete(ctx, message.key, { broadcast: false })
    return
  }

  const value = await readStoredValue(message.key, ctx)
  if (value === undefined)
    publishDelete(ctx, message.key, { broadcast: false })
  else
    publishAfterWrite(ctx, message.key, value, { broadcast: false })
}

if (typeof window !== 'undefined')
  initDbBroadcast(handleRemoteDbChange)

/**
 * Get a value by its key.
 */
export function get<T = any>(key: IDBValidKey): Promise<T | undefined> {
  return getDefaultDb().get<T>(key)
}

/**
 * Set a value with a key.
 */
export function set(
  key: IDBValidKey,
  value: any,
  expire?: number,
): Promise<void> {
  return getDefaultDb().set(key, value, expire)
}

/**
 * Set multiple values at once.
 */
export function setMany(
  entries: [IDBValidKey, any][],
  expire?: number,
): Promise<void> {
  return getDefaultDb().setMany(entries, expire)
}

/**
 * Get multiple values by their keys
 */
export function getMany<T = any>(keys: IDBValidKey[]): Promise<T[]> {
  return getDefaultDb().getMany<T>(keys)
}

/**
 * Update a value atomically.
 */
export function update<T = any>(
  key: IDBValidKey,
  updater: (oldValue: T | undefined) => T,
  expire?: number,
): Promise<void> {
  return getDefaultDb().update(key, updater, expire)
}

/**
 * Delete a particular key from the store.
 */
export function del(key: IDBValidKey): Promise<void> {
  return getDefaultDb().del(key)
}

/**
 * Delete multiple keys at once.
 */
export function delMany(keys: IDBValidKey[]): Promise<void> {
  return getDefaultDb().delMany(keys)
}

/**
 * Clear all values in the store.
 */
export function clear(): Promise<void> {
  return getDefaultDb().clear()
}

/**
 * Get all keys in the store.
 */
export function keys<KeyType extends IDBValidKey>(): Promise<KeyType[]> {
  return getDefaultDb().keys<KeyType>()
}

/**
 * Get all values in the store.
 */
export function values<T = any>(): Promise<T[]> {
  return getDefaultDb().values<T>()
}

/**
 * Get all entries in the store.
 */
export function entries<KeyType extends IDBValidKey, ValueType = any>(): Promise<[KeyType, ValueType][]> {
  return getDefaultDb().entries<KeyType, ValueType>()
}

export function on(key: string, callback: (...args: unknown[]) => void = () => {}) {
  getDefaultDb().on(key, callback)
}

export function off(key: string, callback?: (...args: unknown[]) => void) {
  getDefaultDb().off(key, callback)
}
