/**
 * Configuration and secrets for dsh-deploy.
 *
 * Two layers, deliberately separate:
 * - infra (machine-wide): which bastion, which base URL, which credential name.
 *   Lives in `$DSH_HOME/deploy/infra.json`, reused by every project.
 * - project (per repository): how to build, what the artifact is, where it goes
 *   and how to restart it. Lives in `<project>/.dsh/deploy.json`.
 *
 * Secrets never appear in either file: they live in `$DSH_HOME/deploy/credentials.json`
 * (mode 0600) and are referenced by name.
 *
 * @module dsh-deploy/config
 */
import { chmodSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ensureDir, readJson } from './core.js'

export function dshHome() {
  const override = process.env.DSH_HOME
  return resolve(override !== undefined && override.length > 0 ? override : join(homedir(), '.dsh'))
}

export function deployHome() {
  return join(dshHome(), 'deploy')
}

export function infraPath() {
  return join(deployHome(), 'infra.json')
}

export function vaultPath() {
  return join(deployHome(), 'credentials.json')
}

/** All named secrets. Missing file means "no secrets yet", not an error. */
export function readVault() {
  return readJson(vaultPath(), {}) ?? {}
}

/** Read one secret by name; the value is either a JSON object or a plain string. */
export function credential(name) {
  const vault = readVault()
  const value = vault[name]
  if (value === undefined) throw new Error(`credential reference is not configured in ${vaultPath()}`)
  return value
}

/** Store a secret (kept for tooling/tests; the CLI path is documented in README). */
export function writeCredential(name, value) {
  const vault = readVault()
  vault[name] = value
  ensureDir(deployHome())
  writeFileSync(vaultPath(), `${JSON.stringify(vault, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(vaultPath(), 0o600)
  } catch {
    /* Windows has no POSIX mode; the file still lives under the user profile. */
  }
}

/** The infra registry: `{ instances: { name: {...} } }` with a single-instance shorthand. */
export function loadInfra() {
  const document = readJson(infraPath(), null)
  if (document === null) throw new Error(`infra config not found: ${infraPath()}`)
  const instances = document.instances ?? document
  return { path: infraPath(), instances }
}

/** The project's profiles: `{ profiles: { name: {...} } }`. */
export function loadProjectConfig(projectRoot) {
  const path = join(resolve(projectRoot), '.dsh', 'deploy.json')
  const document = readJson(path, null)
  if (document === null) throw new Error(`project config not found: ${path}`)
  const profiles = document.profiles ?? {}
  if (Object.keys(profiles).length === 0) throw new Error(`no profiles defined in ${path}`)
  return { path, profiles }
}

/** Resolve one named profile together with its infra instance. */
export function resolveProfile(projectRoot, profileName) {
  const { path, profiles } = loadProjectConfig(projectRoot)
  const names = Object.keys(profiles)
  const name = profileName ?? names[0]
  const profile = profiles[name]
  if (profile === undefined) throw new Error(`profile "${name}" not found in ${path}; available: ${names.join(', ')}`)
  const infraName = profile.infra
  if (!infraName) throw new Error(`profile "${name}" does not declare an "infra" instance`)
  const { instances } = loadInfra()
  const infra = instances[infraName]
  if (infra === undefined) throw new Error(`infra instance "${infraName}" not found in ${infraPath()}; available: ${Object.keys(instances).join(', ')}`)
  return { name, profile, infra, infraName }
}
