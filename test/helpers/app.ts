/**
 * Shared test setup: a real booted v2 `Application` with this package's provider, a real database
 * (SQLite through `node:sqlite`, or PGlite: real PostgreSQL in WebAssembly) with the installer's
 * own three migrations replayed through the framework's real migration sandbox (so the tenant
 * variant gets the tenant column and, on PostgreSQL, the ADR-0007 row-level-security policies),
 * and a local HTTP receiver standing in for Slack, Teams, Twilio and push services.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import {
  type AnyProvider,
  Application,
  DatabaseConnectionToken,
  defineConfig,
  ServiceProvider,
} from '@strutvane/framework'
import {
  type Actor,
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type LogFields,
  type Logger,
  type LogLevel,
} from '@strutvane/framework/contracts'
import { type Clock, ClockToken, HooksToken, LoggerToken } from '@strutvane/framework/core'
import {
  Connection,
  pgliteDriver,
  registerSchema,
  replayInSandbox,
  runMigrations,
  runWithoutTenant,
  runWithTenant,
  sql,
  sqliteDriver,
  unsafeRaw,
} from '@strutvane/framework/database'
import { afterEach } from 'vitest'
import { MIGRATIONS, migrationSources } from '../../src/install/stubs.ts'
import { NotificationChannelsServiceProvider } from '../../src/provider.ts'

/** A generated 32-byte key (never a fixed test value). */
export const APP_KEY: string = `base64:${randomBytes(32).toString('base64')}`

/** Tenant ids (the framework requires UUIDs). */
export const TENANT_A = '01937e2a-0000-7000-8000-00000000000a'
export const TENANT_B = '01937e2a-0000-7000-8000-00000000000b'
export const TENANT_C = '01937e2a-0000-7000-8000-00000000000c'

/** A logger that keeps every entry. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  /** Every entry as one JSON text (to assert what never appears in logs). */
  dump(): string {
    return JSON.stringify(this.entries)
  }
}

/** A clock that only moves when told to. */
export class StepClock implements Clock {
  #now: number
  constructor(start: number = Date.UTC(2026, 11, 28, 12, 0, 0)) {
    this.#now = start
  }
  now(): number {
    return this.#now
  }
  set(ms: number): void {
    this.#now = ms
  }
  advance(ms: number): void {
    this.#now += ms
  }
}

const temps: string[] = []
const cleanups: (() => Promise<void>)[] = []

/** A fresh temp folder, removed after the test. */
export function tempDir(prefix = 'nc-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

/** Run `cleanup` after the current test. */
export function onCleanup(cleanup: () => Promise<void>): void {
  cleanups.push(cleanup)
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** An actor for `call()`; `tenantId` becomes the request's tenant (the test hook below). */
export function actor(id: string, tenantId?: string, roles: readonly string[] = []): Actor {
  return {
    id,
    type: 'user',
    roles: [...roles],
    attrs: {},
    ...(tenantId === undefined ? {} : { tenantId }),
  } as Actor
}

/** One request the receiver got. */
export interface Received {
  readonly method: string
  readonly path: string
  readonly headers: IncomingHttpHeaders
  readonly body: Buffer
}

/** What the receiver answers: a status, headers and a body, per request. */
export type Answer = (request: Received) => {
  readonly status: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
}

/** A local HTTP server standing in for a provider. */
export interface Receiver {
  /** `http://127.0.0.1:<port>`. */
  readonly origin: string
  readonly requests: Received[]
  /** Change what it answers. */
  answer(answer: Answer): void
}

/** Start a receiver (closed after the test). Answers 200 `ok` until told otherwise. */
export async function receiver(): Promise<Receiver> {
  let current: Answer = () => ({ status: 200, body: 'ok' })
  const requests: Received[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const received: Received = {
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks),
      }
      requests.push(received)
      const reply = current(received)
      res.writeHead(reply.status, reply.headers ?? {})
      res.end(reply.body ?? '')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  const { port } = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    answer(answer) {
      current = answer
    },
  }
}

type Replay = Awaited<ReturnType<typeof replayInSandbox>>
const replays = new Map<boolean, Promise<Replay>>()

/** The replayed migrations for a variant (the sandbox runs once per variant per file). */
function replayFor(tenancy: boolean): Promise<Replay> {
  let found = replays.get(tenancy)
  if (found === undefined) {
    found = (async () => {
      const dir = mkdtempSync(join(tmpdir(), 'nc-migrations-'))
      const sources = migrationSources(tenancy)
      for (const [name, path] of Object.entries(MIGRATIONS) as [keyof typeof MIGRATIONS, string][])
        writeFileSync(join(dir, path.slice(path.lastIndexOf('/') + 1)), sources[name])
      try {
        // 60 s: on a loaded machine the sandbox child alone can take longer than 10 s to start.
        return await replayInSandbox(dir, { timeoutMs: 60_000 })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })()
    replays.set(tenancy, found)
  }
  return found
}

/** Database engines the suites run on. */
export type EngineName = 'sqlite' | 'pglite'

/** Options for {@link ncApp}. */
export interface NcAppOptions {
  readonly engine?: EngineName
  readonly tenancy?: boolean
  /** `config/notification-channels.ts`, keyed `notificationChannels` (`null`: none at all). */
  readonly settings?: Readonly<Record<string, unknown>> | null
  /** Skip creating the tables. */
  readonly tables?: boolean
  /** Create the tables as installed with tenancy on or off (default: as `tenancy`). */
  readonly tablesTenancy?: boolean
  /** Run as a non-owner role after migrating (PostgreSQL: row-level security applies). */
  readonly runtimeRole?: boolean
  /** `APP_ENV` (default `testing`). */
  readonly environment?: string
  /** Extra providers, after this package's. */
  readonly providers?: readonly AnyProvider[]
  /** Called before boot, to bind test doubles. */
  readonly before?: (app: Application) => void
  /** More config files by key (for example `queue`, `cache`). */
  readonly config?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}

/** What {@link ncApp} returns. */
export interface NcApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly clock: StepClock
  readonly connection: Connection
  readonly basePath: string
  /** Call the app's API as `actor` (anonymous by default). */
  call(
    method: string,
    path: string,
    init?: {
      readonly actor?: Actor | null
      readonly body?: unknown
      readonly raw?: string
      readonly headers?: Record<string, string>
    },
  ): Promise<Response>
  /** Call and parse JSON. */
  json(
    method: string,
    path: string,
    init?: { readonly actor?: Actor | null; readonly body?: unknown },
  ): Promise<{ status: number; body: Record<string, unknown> }>
  /** Run `work` inside the app, in `tenant` when given. */
  run<T>(tenant: string | undefined, work: () => Promise<T>): Promise<T>
  /** Run raw SQL as the connection's role, outside any tenant (test inspection). */
  raw(statement: ReturnType<typeof sql>): Promise<Record<string, unknown>[]>
}

/** A real Application with this package's provider, booted. */
export async function ncApp(options: NcAppOptions = {}): Promise<NcApp> {
  const tenancy = options.tenancy ?? false
  const engine = options.engine ?? 'sqlite'
  const environment = options.environment ?? 'testing'
  const basePath = tempDir('nc-app-')
  mkdirSync(join(basePath, 'storage', 'framework'), { recursive: true })
  mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
  const replay = await replayFor(options.tablesTenancy ?? tenancy)
  const connection =
    engine === 'sqlite'
      ? new Connection(sqliteDriver(':memory:'))
      : new Connection(pgliteDriver(await PGlite.create()))
  cleanups.push(() => connection.close())
  if (options.tables !== false) await runMigrations(connection, replay)
  if (options.runtimeRole === true && engine === 'pglite') {
    await runWithoutTenant('test setup', async () => {
      await connection.run(sql`CREATE ROLE app_runtime NOLOGIN`)
      await connection.run(sql`GRANT USAGE ON SCHEMA public TO app_runtime`)
      await connection.run(
        sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(
        sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(sql`SET ROLE app_runtime`)
    })
  }
  registerSchema({
    version: 1,
    tables:
      options.tables === false
        ? {}
        : Object.fromEntries(replay.state.tables.map((table) => [table.name, table])),
  })
  class TestProvider extends ServiceProvider {
    override boot(app: Application): void {
      // The auth package's job in a real app: the actor's tenant becomes the request's tenant.
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        (payload) => {
          const p = payload as HttpRequestHookPayload
          const tenantId = (p.actor as { tenantId?: string } | null)?.tenantId
          if (tenantId === undefined) return undefined
          return { ...p, tenant: { id: tenantId } } as HttpRequestHookPayload
        },
        { name: 'test.tenant' },
      )
    }
  }
  const settings = options.settings === undefined ? {} : options.settings
  const app = Application.configure({
    basePath,
    env: { APP_ENV: environment, APP_KEY, APP_URL: 'http://localhost' },
  })
    .withConfig({
      app: defineConfig(() => ({
        name: 'nc',
        env: environment,
        debug: false,
        url: 'http://localhost',
        key: APP_KEY,
      })),
      tenancy: defineConfig(() => ({ enabled: tenancy, column: 'tenant_id' })),
      ...(settings === null ? {} : { notificationChannels: defineConfig(() => settings) }),
      ...Object.fromEntries(
        Object.entries(options.config ?? {}).map(([key, value]) => [
          key,
          defineConfig(() => value),
        ]),
      ),
    })
    .withProviders([
      NotificationChannelsServiceProvider,
      TestProvider,
      ...(options.providers ?? []),
    ])
    .create()
  const logger = new MemoryLogger()
  const clock = new StepClock()
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, clock)
  app.container.value(DatabaseConnectionToken, connection)
  options.before?.(app)
  await app.boot()
  cleanups.push(async () => {
    await app.shutdown()
  })
  const call: NcApp['call'] = (method, path, init = {}) => {
    const { actor: who = null, body, raw } = init
    const text = raw ?? (body === undefined ? undefined : JSON.stringify(body))
    return app.handle(
      new Request(`http://localhost${path}`, {
        method,
        ...(text === undefined
          ? {}
          : { body: text, headers: { 'content-type': 'application/json', ...init.headers } }),
      }),
      { testing: { withoutCsrf: true, ...(who === null ? {} : { actor: who }) } },
    )
  }
  return {
    app,
    logger,
    clock,
    connection,
    basePath,
    call,
    async json(method, path, init) {
      const response = await call(method, path, init)
      const text = await response.text()
      return {
        status: response.status,
        body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
      }
    },
    run(tenant, work) {
      return app.run(() => (tenant === undefined ? work() : runWithTenant(tenant, work)))
    },
    async raw(statement) {
      const result = await runWithoutTenant('test inspection', () =>
        connection.run(unsafeRaw('test inspection', statement)),
      )
      return result.rows.map((row) => ({ ...row }))
    },
  }
}
