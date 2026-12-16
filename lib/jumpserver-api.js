/**
 * Minimal HTTPS JSON client for the JumpServer REST API (v1 paths, v3/v4/v5).
 *
 * Authentication is the Web session cookie (`jms_sessionid` + `jms_csrftoken`),
 * which is exactly what the browser uses; an access key is optional and not
 * required by this client. Nothing here retries authentication: an expired
 * session must surface as a typed error so the caller can ask a human for one
 * OTP instead of silently failing.
 *
 * @module dsh-deploy/jumpserver-api
 */
import { request as httpsRequest } from 'node:https'
import { URL } from 'node:url'

/** Thrown when the session cookie is missing or expired. */
export class SessionExpiredError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SessionExpiredError'
    this.code = 'SESSION_EXPIRED'
  }
}

function parseCookies(cookieHeader) {
  const jar = {}
  for (const part of String(cookieHeader ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    jar[part.slice(0, index).trim()] = part.slice(index + 1).trim()
  }
  return jar
}

/** The CSRF token the API expects in `X-CSRFToken` for unsafe methods. */
export function csrfFromCookie(cookieHeader) {
  const jar = parseCookies(cookieHeader)
  return jar.jms_csrftoken ?? jar.csrftoken ?? ''
}

export class JumpServerApi {
  /**
   * @param {{baseUrl: string, cookie: string, insecureTls?: boolean, timeoutMs?: number}} options
   */
  constructor(options) {
    const url = new URL(options.baseUrl)
    this.baseUrl = `${url.protocol}//${url.host}`
    this.host = url.hostname
    this.port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
    this.cookie = options.cookie ?? ''
    this.insecureTls = options.insecureTls !== false
    this.timeoutMs = options.timeoutMs ?? 30000
    this.csrf = csrfFromCookie(this.cookie)
  }

  /** Low-level JSON request. Resolves with parsed JSON (or text) and the status. */
  request(method, path, body) {
    const url = new URL(path, this.baseUrl)
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const headers = {
      Accept: 'application/json',
      Cookie: this.cookie,
    }
    if (payload !== null) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = String(payload.length)
    }
    if (method !== 'GET' && method !== 'HEAD' && this.csrf) headers['X-CSRFToken'] = this.csrf
    return new Promise((done, fail) => {
      const req = httpsRequest(
        {
          method,
          hostname: this.host,
          port: this.port,
          path: `${url.pathname}${url.search}`,
          headers,
          rejectUnauthorized: !this.insecureTls,
          timeout: this.timeoutMs,
        },
        res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let json = null
            try {
              json = text.length > 0 ? JSON.parse(text) : null
            } catch {
              json = null
            }
            if (res.statusCode === 401 || res.statusCode === 403 && json && json.code === 'permission_denied') {
              // 403 is a real permission answer; only 401 means "log in again".
            }
            if (res.statusCode === 401) {
              fail(new SessionExpiredError('JumpServer session expired or missing; sign in again in the browser and re-export the session cookie'))
              return
            }
            done({ status: res.statusCode, json, text })
          })
        },
      )
      req.on('timeout', () => req.destroy(new Error(`request timeout after ${this.timeoutMs} ms: ${method} ${path}`)))
      req.on('error', fail)
      if (payload !== null) req.write(payload)
      req.end()
    })
  }

  /** GET that throws on non-2xx. */
  async getJson(path) {
    const res = await this.request('GET', path)
    if (res.status >= 400) throw new Error(`GET ${path} -> ${res.status}: ${res.text.slice(0, 300)}`)
    return res.json
  }

  /** POST that throws on non-2xx, carrying the server's validation body. */
  async postJson(path, body) {
    const res = await this.request('POST', path, body)
    if (res.status >= 400) {
      const detail = res.json ? JSON.stringify(res.json) : res.text.slice(0, 300)
      throw new Error(`POST ${path} -> ${res.status}: ${detail}`)
    }
    return res.json
  }

  /** Verify the session and return the signed-in user. */
  async profile() {
    return this.getJson('/api/v1/users/profile/')
  }

  /** Assets the signed-in user may connect to. */
  async listAssets() {
    return this.getJson('/api/v1/perms/users/self/assets/')
  }

  /** Find an authorized asset by address (or name), with its permitted protocols. */
  async findAsset(addressOrName) {
    const assets = await this.listAssets()
    const list = Array.isArray(assets) ? assets : (assets?.results ?? [])
    const hit = list.find(asset => asset.address === addressOrName) ?? list.find(asset => asset.name === addressOrName)
    if (!hit) throw new Error(`asset "${addressOrName}" is not in the signed-in user's authorized list`)
    return hit
  }

  /** Asset detail: permitted protocols and accounts. */
  async assetDetail(assetId) {
    return this.getJson(`/api/v1/perms/users/self/assets/${assetId}/`)
  }

  /**
   * Create a one-time connection token bound to asset + account.
   * The token lets an SSH client log in as `JMS-<id>` with `value` as password;
   * no MFA challenge is presented at that point.
   */
  async createConnectionToken({ assetId, account, protocol = 'ssh', connectMethod = 'ssh_client' }) {
    return this.postJson('/api/v1/authentication/connection-token/', {
      asset: assetId,
      account,
      protocol,
      connect_method: connectMethod,
    })
  }
}
