import {
  getCachedDecode,
  invalidateAllCache,
  invalidateCache,
  setCachedDecode,
} from '@/cache'
import { getExpires, removeExpires, setExpires } from '@/extends/expires'
import { activeEffect, deleteFunc, getPrefix, getShouldTrack, proxyMap } from '@/shared'
import { hasChanged, hasOwn, isObject, propertyIsInPrototype, transformJSON } from '@/utils'
import { emit, off, on, once } from '@/extends/watch'
import type { StorageLike } from '@/types'
import { decode, encode } from '@/proxy/transform'
import { setDisposable } from '@/extends/disposable'

function readDecoded(
  target: Record<string, any>,
  property: string,
  raw: string,
) {
  const key = `${getPrefix()}${property}`
  return getCachedDecode(target, property, raw, r =>
    decode(r, deleteFunc(target, key)))
}

function baseSetter(
  target: Record<string, any>,
  property: string,
  value: any,
  encodeValue: string,
  receiver: any,
) {
  const key = `${getPrefix()}${property}`
  const rawOld = target[key]
  let oldValue: any
  if (rawOld && hasOwn(target, key)) {
    oldValue = readDecoded(target, property, rawOld)
    oldValue = proxyMap.get(oldValue) || oldValue
  }
  const result = Reflect.set(target, key, encodeValue, receiver)
  if (result) {
    setCachedDecode(target, property, encodeValue, value)
    if (hasChanged(value, oldValue) && getShouldTrack())
      emit(target, property, value, oldValue)
  }

  return result
}

function createInstrumentations(
  target: Record<string, any>,
  receiver: any,
) {
  const instrumentations: Record<string, Function> = {}

  instrumentations.key = target.key.bind(target)
  instrumentations.clear = function () {
    invalidateAllCache(target)
    return target.clear.call(target)
  }

  const methods: Record<string, Function> = {
    removeItem: deleteProperty,
    getExpires,
    off,
    on,
    once,
    getOptions,
  }
  Object.keys(methods).forEach((key) => {
    instrumentations[key] = function (...args: unknown[]) {
      return methods[key](target, ...args)
    }
  })

  const specialMethods: Record<string, Function> = {
    getItem: get,
    setItem,
    setExpires,
    removeExpires,
    setDisposable,
  }
  Object.keys(specialMethods).forEach((key) => {
    instrumentations[key] = function (...args: unknown[]) {
      return specialMethods[key](target, ...args, receiver)
    }
  })

  return instrumentations
}

const storageInstrumentations: Map<object, Record<string, Function>> = new Map()
function get(
  target: Record<string, any>,
  property: string,
  receiver: any,
) {
  // records the parent of array and object
  if (getShouldTrack()) {
    activeEffect.storage = target
    activeEffect.key = property
    activeEffect.proxy = receiver
  }

  let instrumentations = storageInstrumentations.get(target)
  if (!instrumentations) {
    instrumentations = createInstrumentations(target, receiver)
    storageInstrumentations.set(target, instrumentations)
  }
  if (hasOwn(instrumentations, property))
    return Reflect.get(instrumentations, property, receiver)

  if (!has(target, property))
    return undefined

  const key = `${getPrefix()}${property}`
  const value = target[key] || target[property]
  if (!value)
    return value

  return readDecoded(target, property, value)
}

function set(
  target: Record<string, any>,
  property: string,
  value: any,
  receiver: any,
) {
  return baseSetter(target, property, value, encode(value), receiver)
}

// only prefixed properties are accepted in the instance
function has(
  target: object,
  property: string,
): boolean {
  return hasOwn(target, `${getPrefix()}${property}`) || propertyIsInPrototype(target, property)
}

function deleteProperty(
  target: Record<string, any>,
  property: string,
) {
  const key = `${getPrefix()}${property}`
  const hadKey = hasOwn(target, key)
  let oldValue: any
  if (hadKey && target[key]) {
    oldValue = readDecoded(target, property, target[key])
    oldValue = proxyMap.get(oldValue) || oldValue
  }
  const result = Reflect.deleteProperty(target, key)
  if (result && hadKey) {
    invalidateCache(target, property)
    emit(target, property, undefined, oldValue)
  }

  return result
}

function setItem(
  target: Record<string, any>,
  property: string,
  value: any,
  ...args: any[]
) {
  const receiver = args.at(-1)
  const rawOptions = args.length > 1 ? args[0] : undefined
  let options = rawOptions
  if (isObject(rawOptions) && rawOptions.expires != null) {
    options = {
      ...rawOptions,
      expires: +rawOptions.expires + Date.now(),
    }
  }
  return baseSetter(target, property, value, encode(value, options), receiver)
}

function getOptions(
  target: Record<string, any>,
  property: string,
) {
  const key = `${getPrefix()}${property}`
  const value = transformJSON(target[key])

  if (!isObject(value))
    return {}

  return value.options || {}
}

export function createProxyStorage(storage: StorageLike) {
  if (!storage)
    return null

  const proxy = new Proxy(storage, {
    get,
    set,
    has,
    deleteProperty,
  })

  return proxy
}

export function purgeExpiredStorage(storage: StorageLike) {
  const prefix = getPrefix()
  const keys: string[] = []
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)
    if (key && key.startsWith(prefix))
      keys.push(key)
  }
  keys.forEach((key) => {
    const raw = storage.getItem(key)
    if (raw)
      decode(raw, deleteFunc(storage, key))
  })
}
