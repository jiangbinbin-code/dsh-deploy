/**
 * Host loader entry for dsh-deploy.
 *
 * Registers four agent tools. Everything they do is configured per project in
 * `.dsh/deploy.json` plus a machine-wide `.dsh`-home `deploy/infra.json`; the
 * module itself contains no project names, hosts or commands.
 *
 * @module dsh-deploy
 */
import { createDeployTools } from './tools.js'
import { configureCredentials, createCredentialReader } from './credentials.js'
import { writeCredential } from './config.js'
import { registerDeployRoutes } from './routes.js'

export const name = 'dsh-deploy'

/** Required host services (the tool registry). */
export const inject = ['tools', 'workspaceRegistry', 'credentials']

export function apply(ctx) {
  // Resolve secrets through the host credential service when it is present;
  // the file vault remains the fallback for hosts without it.
  configureCredentials(createCredentialReader({ ctx }))
  // Tools are bound to this host context so they can resolve the calling
  // session's workspace through the injected workspaceRegistry.
  const disposers = createDeployTools({ ctx }).map(tool => ctx.tools.register(tool))
  // The management page needs its own JSON API; absent on a host without a web
  // server. `ctx.get` throws for an undeclared service, so probe defensively.
  let webServer
  try {
    webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
  } catch {
    webServer = undefined
  }
  if (webServer) disposers.push(registerDeployRoutes({ ctx, webServer, credentialWriter: async (name, value) => writeCredential(name, value) }))
  return () => {
    for (const dispose of disposers) {
      try {
        dispose?.()
      } catch {
        /* best effort on unload */
      }
    }
  }
}
