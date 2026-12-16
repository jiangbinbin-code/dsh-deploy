/**
 * Shared primitives for dsh-deploy: tool definition compilation, file hashing,
 * small JSON helpers, VCS revision lookup and artifact selection.
 *
 * @module dsh-deploy/core
 */
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { execFile } from 'node:child_process'

/** Compile an author-facing parameter spec into the JSON-Schema subset the registry expects. */
function compileValue(spec) {
  const node = {}
  if (typeof spec.description === 'string' && spec.description.length > 0) node.description = spec.description
  const type = spec.type
  if (type === undefined || type === 'json') return node
  if (type === 'object') {
    node.type = 'object'
    node.additionalProperties = spec.additionalProperties !== false
    if (spec.properties !== undefined) {
      const compiled = compileProperties(spec.properties)
      node.properties = compiled.properties
      if (compiled.required !== undefined) node.required = compiled.required
    }
    return node
  }
  if (type === 'array') {
    node.type = 'array'
    if (spec.items !== undefined) node.items = compileValue(spec.items)
    return node
  }
  node.type = type
  if (Array.isArray(spec.enum)) node.enum = [...spec.enum]
  return node
}

function compileProperties(spec) {
  const properties = {}
  const required = []
  for (const [name, entry] of Object.entries(spec)) {
    const { required: isRequired, ...rest } = entry
    properties[name] = compileValue(rest)
    if (isRequired === true) required.push(name)
  }
  return required.length > 0 ? { properties, required } : { properties }
}

/**
 * Define an agent tool. `render` is the model-facing result: it must carry
 * every fact the caller needs, because the structured value never reaches it.
 */
export function defineTool(options) {
  const compiled = compileProperties(options.parameters ?? {})
  const parameters = { type: 'object', properties: compiled.properties }
  if (compiled.required !== undefined) parameters.required = compiled.required
  return {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: {},
      render: (args, value) => options.output.render(args, value),
    },
    execute: options.execute,
  }
}

/** SHA-256 of a file, streamed so a 300 MB artifact does not sit in memory. */
export function sha256File(path) {
  return new Promise((done, fail) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('error', fail)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => done(hash.digest('hex')))
  })
}

/** SHA-256 of an in-memory value (stable string form). */
export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function ensureDir(path) {
  mkdirSync(path, { recursive: true })
}

export function readJson(path, fallback = undefined) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return fallback
    throw new Error(`cannot read ${path}: ${error.message}`)
  }
}

export function writeJson(path, value) {
  ensureDir(dirname(path))
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

export function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Resolve `path` against `base` unless it is already absolute. */
export function resolveFrom(base, path) {
  return isAbsolute(path) ? path : resolve(join(base, path))
}

/**
 * Current revision of the working copy: git or svn, otherwise null.
 * Never throws — a deploy must not fail because metadata is unavailable.
 */
export async function currentRevision(root) {
  const run = command => new Promise(done => {
    execFile(command[0], command.slice(1), { cwd: root, timeout: 8000, windowsHide: true }, (error, stdout) => {
      done(error ? null : String(stdout).trim())
    })
  })
  // Both commands walk up to the enclosing working copy, which matters when a
  // project lives in a subdirectory (demo-app is `…/code/demo-app/trunk/demo-app` while
  // the SVN checkout root is `…/code/demo-app`).
  const sha = await run(['git', 'rev-parse', 'HEAD'])
  if (sha) return { vcs: 'git', revision: sha }
  const rev = await run(['svn', 'info', '--show-item', 'revision'])
  if (rev) return { vcs: 'svn', revision: rev }
  return { vcs: 'none', revision: null }
}

/** Expand a minimal glob: `dir/*.jar`, `dir/prefix*.jar`, or a literal path. */
export function expandPick(root, pattern) {
  const absolute = resolveFrom(root, pattern)
  const star = absolute.indexOf('*')
  if (star === -1) return isFile(absolute) ? [absolute] : []
  const dir = dirname(absolute)
  const mask = absolute.slice(dir.length + 1)
  const prefix = mask.slice(0, mask.indexOf('*'))
  const suffix = mask.slice(mask.lastIndexOf('*') + 1)
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names
    .filter(name => name.startsWith(prefix) && name.endsWith(suffix))
    .map(name => join(dir, name))
    .filter(isFile)
}

/** Human byte size. */
export function humanBytes(bytes) {
  if (!Number.isFinite(bytes)) return '?'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

/** Single-quote a value for POSIX sh, escaping embedded quotes. */
export function quote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}
