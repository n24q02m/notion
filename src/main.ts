/**
 * Unified entry point for the notion MCP server
 *
 * TRANSPORT_MODE selects the transport:
 *   - "stdio" (default): single-user. Token from NOTION_TOKEN env or from
 *     `notion auth`. Uses the MCP SDK StdioServerTransport directly.
 *   - "http": multi-user Streamable HTTP. Auth mode from MCP_AUTH_MODE
 *     (see transports/http.ts).
 */

import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { type StdioServerHandle, serveStdio } from '@modelcontextprotocol/server/stdio'
import { assertValidAccountAlias } from '@n24q02m/hull/storage'
import { runCli } from './cli.js'
import { createMCPServer, loadServerSkillsCatalog } from './create-server.js'
import {
  assertNamespace,
  DEFAULT_NAMESPACE,
  getState,
  resolveCredentialState,
  saveAccountToken,
  saveNamespaceToken
} from './credential-state.js'
import { prepareDataDir } from './data-dir.js'
import { createNotionClient, notionClientForCaller } from './notion-client.js'

const SERVER_NAME = 'notion'

function getPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const pkgPath = join(here, '..', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * Checks if the current module is the main entry point.
 */
export function isMain(importMetaUrl: string): boolean {
  const entrypoint = process.argv[1]
  if (!entrypoint) return false

  try {
    const mainPath = realpathSync(fileURLToPath(importMetaUrl))
    const entryPath = realpathSync(entrypoint)

    if (process.platform === 'win32') {
      // Normalize slashes and casing for Windows
      const normalize = (p: string) => p.replace(/\\/g, '/').toLowerCase()
      return normalize(mainPath) === normalize(entryPath)
    }

    return mainPath === entryPath
  } catch {
    return false
  }
}

/**
 * Validates and returns the transport mode from the environment.
 */
export function getTransportMode(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv): string {
  const isHttp = argv.includes('--http') || env.MCP_TRANSPORT === 'http' || env.TRANSPORT_MODE === 'http'
  return isHttp ? 'http' : 'stdio'
}

/**
 * Dynamically imports and starts the server for the specified mode.
 */
export async function startServer(mode: string): Promise<void> {
  // `NOTION_DATA_DIR`, if set, must be in force before the first credential read,
  // and a store written by an earlier release moves across once.
  await prepareDataDir()
  if (process.env.BETTER_NOTION_MCP_BOOTSTRAPPED) {
    console.error(`[${SERVER_NAME}] Startup aborted: server already running in this process tree.`)
    return
  }
  process.env.BETTER_NOTION_MCP_BOOTSTRAPPED = 'true'

  if (mode === 'http') {
    const { startHttp } = await import('./transports/http.js')
    await startHttp()
    return
  }

  // Stdio is single-user. Fail fast when no token is available from the env
  // or from `notion auth`, instead of starting a server that cannot serve tools.
  await resolveCredentialState()
  if (getState() !== 'configured') {
    const msg = `[${SERVER_NAME}] Notion integration token required for stdio mode but not set.

Options:
  1. Set env in plugin config:
     {"command": "npx", "args": [...], "env": {"NOTION_TOKEN": "ntn_..."}}

  2. Store a token once on this machine:
     npx -y @n24q02m/notion auth

Documentation: https://docs.n24q02m.com/servers/notion/
`
    process.stderr.write(msg)
    process.exit(1)
    return
  }

  const skillsCatalog = await loadServerSkillsCatalog()
  activeStdioHandle = serveStdio(() => createMCPServer(notionClientForCaller, { skillsCatalog }), {
    onerror: (error) => {
      console.error(`[${SERVER_NAME}] stdio error:`, error.message)
    }
  })
  console.error(`[${SERVER_NAME}] Server started in stdio mode (v${getPackageVersion()})`)
}

let activeStdioHandle: StdioServerHandle | null = null

// Global state for the selected mode
export const mode = getTransportMode()

/**
 * Bootstrap function to start the server with error handling.
 */
export async function bootstrap(selectedMode: string = mode) {
  try {
    await startServer(selectedMode)
  } catch (error) {
    console.error('Failed to start server:', error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

/**
 * `serve` entry point for the CLI (`src/cli.ts`).
 *
 * `bootstrap()` resolves as soon as the transport is ready. For stdio,
 * `serveStdio` attaches stdin listeners asynchronously, so this keeps the
 * promise pending until SIGINT/SIGTERM. Otherwise the CLI's `.then(...)`
 * would kill the process right after startup. HTTP blocks inside
 * `startHttp()` until its own shutdown.
 */
async function serve(): Promise<void> {
  await bootstrap()
  if (mode === 'http') return
  await new Promise<void>((resolve) => {
    const shutdown = async () => {
      console.error(`[${SERVER_NAME}] shutting down`)
      await activeStdioHandle?.close()
      activeStdioHandle = null
      resolve()
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
}

function parseUserFlag(argv: string[]): string {
  const idx = argv.indexOf('--user')
  if (idx === -1) return DEFAULT_NAMESPACE
  const value = argv[idx + 1]
  if (!value || value.startsWith('--')) {
    throw new Error('--user requires a namespace value, e.g. --user alice')
  }
  return assertNamespace(value)
}

function parseAccountFlag(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--account') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('--account requires an alias value, e.g. --account work')
      }
      assertValidAccountAlias(value)
      return value
    }
    if (arg.startsWith('--account=')) {
      const value = arg.slice('--account='.length)
      if (!value) {
        throw new Error('--account requires an alias value, e.g. --account work')
      }
      assertValidAccountAlias(value)
      return value
    }
  }
  return undefined
}

async function readTokenInteractively(): Promise<string> {
  const fromEnv = process.env.NOTION_TOKEN?.trim()
  if (fromEnv) return fromEnv
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return (await rl.question('Notion integration token (ntn_... or secret_...): ')).trim()
  } finally {
    rl.close()
  }
}

/**
 * `notion auth [--user <namespace>] [--account <alias>]`: store a Notion integration token.
 *
 * The token is read from NOTION_TOKEN or prompted for (never accepted as an
 * argv value, so it stays out of shell history). It is verified with
 * Notion `users.me` before it is saved. Credential values are never printed.
 */
export async function authCommand(argv: string[]): Promise<number> {
  let namespace: string
  let account: string | undefined
  try {
    namespace = parseUserFlag(argv)
    account = parseAccountFlag(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 2
  }

  const token = await readTokenInteractively()
  if (!/^(ntn_|secret_)[A-Za-z0-9]+$/.test(token)) {
    console.error('Token must be a Notion integration token starting with "ntn_" or "secret_".')
    return 2
  }

  try {
    await createNotionClient(token).users.me({})
  } catch {
    console.error('Notion rejected this token (users.me failed). Nothing was saved.')
    return 1
  }

  if (account) {
    await saveAccountToken(namespace, account, token)
    console.log(`Saved Notion token for namespace "${namespace}" (account "${account}").`)
  } else {
    await saveNamespaceToken(namespace, token)
    console.log(`Saved Notion token for namespace "${namespace}".`)
  }
  return 0
}

/**
 * Runs the Notion CLI entry point with pre-flight data-dir preparation.
 */
export function runMain(argv: string[] = process.argv.slice(2)): Promise<void> {
  // Before the CLI parses argv: its built-in `config`, `status` and `doctor`
  // commands and every tool subcommand read the credential store, and a store
  // written by an earlier release has to move across first.
  return (async () => {
    await prepareDataDir()
    return runCli(argv, {
      serve,
      version: getPackageVersion(),
      operator: { auth: authCommand }
    })
  })().then(
    (code) => process.exit(code),
    (error: unknown) => {
      // A store that cannot be read or migrated must stop startup, not leave a
      // server running that silently reports "not configured".
      console.error(`[${SERVER_NAME}] ${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    }
  )
}

// Only execute the CLI if we're the main module and not in a test environment.
if (isMain(import.meta.url) && process.env.NODE_ENV !== 'test') {
  void runMain()
}
