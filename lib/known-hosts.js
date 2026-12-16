/**
 * Host-key trust on first use (TOFU).
 *
 * The first time a host is seen its SHA-256 fingerprint is recorded; every
 * later connection must present the same one. A changed key is a hard failure
 * (it is either a rebuilt host — which a human must re-trust — or a
 * man-in-the-middle). Unknown keys are only accepted when the caller passes
 * `acceptNewHost`, so a deploy never silently trusts a new machine.
 *
 * @module dsh-deploy/known-hosts
 */
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readJson, writeJson } from './core.js'
import { deployHome } from './config.js'

export const KNOWN_HOSTS_FILE = 'known_hosts.json'

export function knownHostsPath() {
  return join(deployHome(), KNOWN_HOSTS_FILE)
}

/** Normalize whatever ssh2 hands the verifier into `SHA256:<base64>`. */
export function fingerprintOf(keyHash) {
  if (typeof keyHash === 'string') return keyHash.startsWith('SHA256:') ? keyHash : `SHA256:${keyHash}`
  if (Buffer.isBuffer(keyHash)) return `SHA256:${keyHash.toString('base64').replace(/=+$/, '')}`
  return `SHA256:${createHash('sha256').update(String(keyHash)).digest('base64').replace(/=+$/, '')}`
}

export function hostKey(host, port) {
  return `${host}:${port}`
}

export function loadKnownHosts(path = knownHostsPath()) {
  return readJson(path, {}) ?? {}
}

export function saveKnownHosts(store, path = knownHostsPath()) {
  writeJson(path, store)
  return path
}

/** `match` | `new` | `changed` */
export function checkHost(store, host, port, fingerprint) {
  const recorded = store[hostKey(host, port)]
  if (recorded === undefined) return 'new'
  return recorded === fingerprint ? 'match' : 'changed'
}

/** Record (or replace) a host key. Only call after a human or explicit config allows it. */
export function acceptHost(store, host, port, fingerprint) {
  store[hostKey(host, port)] = fingerprint
  return store
}

/**
 * Build the ssh2 `hostVerifier`. Unknown hosts are accepted only when
 * `acceptNewHost` is true; a mismatch is always rejected.
 *
 * @returns {{ verify: (keyHash: unknown, callback: (ok: boolean) => void) => void, failure: () => string | null }}
 */
export function createHostVerifier({ host, port, store, acceptNewHost = false, onAccept = () => {} }) {
  let failure = null
  return {
    failure: () => failure,
    verify(keyHash, callback) {
      const fingerprint = fingerprintOf(keyHash)
      const verdict = checkHost(store, host, port, fingerprint)
      if (verdict === 'match') return callback(true)
      if (verdict === 'new' && acceptNewHost) {
        acceptHost(store, host, port, fingerprint)
        onAccept(host, port, fingerprint)
        return callback(true)
      }
      failure =
        verdict === 'changed'
          ? `host key CHANGED for ${host}:${port} (recorded ${store[hostKey(host, port)]}, presented ${fingerprint}) — refusing to connect`
          : `unknown host ${host}:${port} (${fingerprint}); confirm the fingerprint before deploying`
      return callback(false)
    },
  }
}
