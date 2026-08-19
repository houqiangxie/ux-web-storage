import { scheduleNestedWrite, setCachedDecode } from '@/cache'
import { activeEffect, enableTracking, getPrefix, pauseTracking, proxyMap } from '@/shared'
import { hasChanged, hasOwn, isArray, isIntegerKey, isObject } from '@/utils'
import { emit } from '@/extends/watch'
import { encode } from '@/proxy/transform'
import type { ActiveEffect } from '@/types'

/** Binds each nested object/array proxy to the storage key that owns it. */
const objectEffectMap = new WeakMap<object, ActiveEffect>()

function getObjectEffect(obj: object): ActiveEffect {
  return objectEffectMap.get(obj) || activeEffect
}

function selfEmit(
  obj: object,
  key: string,
  ...args: any[]
) {
  const effect = getObjectEffect(obj)
  let actualKey = `${effect.key}.${key}`
  if (isArray(obj) && isIntegerKey(key))
    actualKey = `${effect.key}[${key}]`

  emit(effect.storage, actualKey, ...args)
}

let lengthAltering = false
function createInstrumentations() {
  const instrumentations: Record<string, Function> = {};

  // instrument length-altering mutation methods to track length
  (['push', 'pop', 'shift', 'unshift', 'splice'] as const).forEach((key) => {
    instrumentations[key] = function (this: unknown[], ...args: unknown[]) {
      lengthAltering = true
      try {
        const oldLength: number = this.length
        const res = (proxyMap.get(this) as any)[key].apply(this, args)
        if (this.length > oldLength)
          selfEmit(this, 'length', this.length, oldLength)
        return res
      }
      finally {
        lengthAltering = false
      }
    }
  })

  return instrumentations
}

const arrayInstrumentations: Record<string, Function> = createInstrumentations()
function get(
  target: object,
  property: string,
  receiver: any,
) {
  if (isArray(target) && hasOwn(arrayInstrumentations, property))
    return Reflect.get(arrayInstrumentations, property, receiver)

  return Reflect.get(target, property, receiver)
}

function flushStorageValue(
  value: object,
  effect: ActiveEffect,
) {
  pauseTracking()
  try {
    const { storage, key, proxy } = effect
    const options = typeof proxy.getOptions === 'function'
      ? proxy.getOptions(key)
      : undefined

    // Preserve absolute expires / disposable; do not go through setExpires
    // (wrong arity) or setItem (would treat expires as relative TTL again).
    if (isObject(options) && Object.keys(options).length > 0) {
      const raw = encode(value, options)
      const storageKey = `${getPrefix()}${key}`
      ;(storage as Record<string, any>)[storageKey] = raw
      setCachedDecode(storage, key, raw, value)
    }
    else {
      proxy[key] = value
    }
  }
  finally {
    enableTracking()
  }
}

function setStorageValue(
  value: object,
  effect: ActiveEffect,
) {
  const { storage, key } = effect
  scheduleNestedWrite(storage, key, () => flushStorageValue(value, effect))
}

function set(
  target: Record<string, any>,
  key: string,
  value: unknown,
  receiver: object,
) {
  let arrayLength: number | undefined
  if (isArray(target) && !lengthAltering)
    arrayLength = target.length

  const oldValue = target[key]
  const hadKey = (isArray(target) && isIntegerKey(key)) ? Number(key) < target.length : hasOwn(target, key)

  const result = Reflect.set(target, key, value, receiver)
  if (result && hasChanged(value, oldValue)) {
    if (hadKey)
      selfEmit(target, key, value, oldValue)
    else
      selfEmit(target, key, value, undefined)

    // track `array[3] = 3` length
    if (isArray(target) && arrayLength !== undefined && Number(key) >= arrayLength)
      selfEmit(target, 'length', target.length, arrayLength)

    setStorageValue(target, getObjectEffect(target))
  }

  return result
}

function deleteProperty(
  target: Record<string, any>,
  key: string,
) {
  const hadKey = hasOwn(target, key)
  const oldValue = target[key]
  const result = Reflect.deleteProperty(target, key)
  if (result && hadKey) {
    selfEmit(target, key, undefined, oldValue)

    setStorageValue(target, getObjectEffect(target))
  }
  return result
}

export function createProxyObject(
  target: object,
) {
  const effect: ActiveEffect = {
    storage: activeEffect.storage,
    key: activeEffect.key,
    proxy: activeEffect.proxy,
  }

  const proxy = new Proxy(target, {
    get,
    set,
    deleteProperty,
  })

  proxyMap.set(proxy, target)
  objectEffectMap.set(proxy, effect)
  objectEffectMap.set(target, effect)
  return proxy
}
