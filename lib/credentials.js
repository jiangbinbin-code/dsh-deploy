/**
 * Credential access through the DSH credential service.
 *
 * Two backends, one reader:
 * - the host `credentials` service (`ctx.get('credentials')`) when present:
 *   a reference is resolved per operation, so a rotated secret reaches the
 *   next deploy without restarting the plugin;
 * - the local file vault, used by tests and by hosts without the service.
 *
 * Stored value format for a deploy credential is a JSON object
 * (`{"username":"…","password":"…","privateKey":"…"}`); a plain string is
 * accepted and interpreted as a password (or `user:password`).
 *
 * @module dsh-deploy/credentials
 */
import { credential } from './config.js'

/** Reference prefix so deploy secrets are recognizable in settings surfaces. */
export const REF_PREFIX = 'DSH_DEPLOY_'

export function refFor(name) {
  return name.startsWith(REF_PREFIX) ? name : REF_PREFIX + name.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()
}

/** Parse a stored credential string into an object. */
export function parseCredentialValue(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return { password: trimmed }
    }
  }
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(trimmed)) return { privateKey: trimmed }
  const index = trimmed.indexOf(':')
  if (index > 0 && trimmed.indexOf('\n') === -1) return { username: trimmed.slice(0, index), password: trimmed.slice(index + 1) }
  return { password: trimmed }
}

/**
 * Build the async credential reader bound to the host service.
 * @param {{ctx?: any, fallback?: (name: string) => unknown}} options
 */
export function createCredentialReader({ ctx = null, fallback = credential } = {}) {
  // `ctx.get` throws for a service the plugin did not declare, so probing an
  // optional service must never take the whole plugin down.
  let service
  try {
    service = ctx && typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
  } catch {
    service = undefined
  }
  const get = async function getCredential(name) {
    if (service && typeof service.resolve === 'function') {
      const resolved = await service.resolve(refFor(name))
      if (resolved !== undefined && typeof resolved.value === 'string' && resolved.value.length > 0) {
        return parseCredentialValue(resolved.value)
      }
    }
    const value = fallback(name)
    return typeof value === 'string' ? parseCredentialValue(value) : value
  }
  // Raw text (used for session cookies, which are not a credential object).
  get.text = async function getCredentialText(name) {
    if (service && typeof service.resolve === 'function') {
      const resolved = await service.resolve(refFor(name))
      if (resolved !== undefined && typeof resolved.value === 'string' && resolved.value.length > 0) return resolved.value
    }
    const value = fallback(name)
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
  get.describe = async function describe(name) {
    if (service && typeof service.describe === 'function') {
      const info = await service.describe(refFor(name))
      return { configured: info.configured, source: info.source ?? (info.writable ? 'store' : 'unknown'), masked: info.masked }
    }
    return { configured: true, source: 'file vault' }
  }
  get.service = service ?? null
  return get
}

let activeReader = createCredentialReader()

/** Point module-level lookups at the host-service-backed reader. */
export function configureCredentials(reader) {
  activeReader = reader
}

export function getCredential(name) {
  return activeReader(name)
}

/** Raw text form of one credential (session cookies, PEM bodies). */
export function getCredentialText(name) {
  return activeReader.text(name)
}

/** Where one credential comes from, without exposing its value. */
export function describeCredential(name) {
  return activeReader.describe(name)
}
