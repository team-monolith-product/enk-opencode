import type { Context, MiddlewareHandler } from "hono"
import { createHmac, timingSafeEqual } from "node:crypto"
import { isAbsolute, join } from "node:path"
import { deleteCookie, getCookie, setCookie } from "hono/cookie"
import { eq } from "drizzle-orm"
import z from "zod"
import { DocSubmitTable, PromptCycleInputTable, PromptCycleTable, SessionPromptDocTable } from "../doc/doc.sql"
import type { CycleID, DocID } from "../doc/schema"
import { Rails } from "../enk/rails"
import { ServeTargets } from "../enk/serve-targets"
import { Flag } from "../flag/flag"
import { Filesystem } from "../util/filesystem"
import { lazy } from "../util/lazy"
import { Log } from "../util/log"
import type { SessionID } from "../session/schema"
import { SessionTable } from "../session/session.sql"
import { Snapshot } from "../snapshot"
import { Database } from "../storage/db"
import { EnvFile } from "../util/env-file"
import { HubActivity } from "./hub-activity"
import { HubAuth } from "./hub-auth"

export namespace Viewer {
  const log = Log.create({ service: "viewer" })

  export const QUERY = "viewer_ticket"
  const COOKIE = "opencode-viewer-session"
  export const RENEW_PATH = "/viewer/renew"
  export const LEAVE_PATH = "/viewer/leave"
  export const LEFT_EVENT = "opencode.viewer.left"
  export const RENEW_HEADER = "x-viewer-ticket"
  const VERIFY_ROUTE = "/api/v1/opencode/viewer_ticket/verify"
  const CHECK_ROUTE = "/api/v1/opencode/viewer_ticket/check"
  export const CHECK_INTERVAL_MS = 5 * 60 * 1000
  export const MAX_AGE_MS = 5 * 60 * 1000
  export const LIFETIME_MS = 12 * 60 * 60 * 1000
  export const WATCH_MS = 60 * 1000
  export const EXPIRED_EVENT = "server.viewer.expired"
  const TIMEOUT_MS = 10_000
  const RETRY_MS = 15_000

  export const Info = z.object({ id: z.string(), name: z.string() })
  export type Info = z.infer<typeof Info>

  const Payload = Info.extend({ exp: z.number(), iat: z.number(), sid: z.string() })
  export type Session = z.infer<typeof Payload>

  const marked = new WeakMap<Request, Session>()
  const expiry = new Map<string, number>()
  const revoked = new Map<string, number>()
  const checks = new Map<string, { ok: boolean | undefined; at: number; pending?: Promise<boolean | undefined> }>()

  const SOCKETS = [
    /^\/doc\/[^/]+\/connect$/i,
    /^\/session\/[^/]+\/prompt-doc\/submit\/connect$/i,
    /^\/session\/[^/]+\/question\/submit\/connect$/i,
    /^\/session\/[^/]+\/question\/draft\/connect$/i,
  ]

  const HIDDEN = [
    /^\/pty(\/|$)/i,
    /^\/env-file\/[^/]+\/value$/i,
    /^\/provider\/auth$/i,
    /^\/auth(\/|$)/i,
    /^\/tui(\/|$)/i,
    /^\/find$/i,
    /^\/github\/repositories$/i,
    /^\/experimental\/(session|worktree|resource)(\/|$)/i,
    /^\/global\/sync-event$/i,
  ]

  const SECRET_FIELD =
    /(^key|api[-_]?key|access[-_]?key|private[-_]?key|secret|token|password|passwd|authorization|credentials?|cookie)$/i
  const SECRET_MAPS = /(headers|^environment|^env)$/i
  const BOOT = crypto.randomUUID()
  const SETTINGS = /^\/(config|provider|global\/config|agent|mcp|lsp|formatter|command|skill|experimental\/tool)(\/|$)/i

  export function tracked(): string[] {
    return [...expiry.keys()]
  }

  export function is(req: Request): boolean {
    return marked.has(req)
  }

  export function allowed(method: string, path: string, upgrade: boolean): boolean {
    if (upgrade) return method === "GET" && SOCKETS.some((rule) => rule.test(path))
    if (method !== "GET" && method !== "HEAD") return false
    return !HIDDEN.some((rule) => rule.test(path))
  }

  export function redact<T>(req: Request, value: T): T {
    return is(req) ? (scrub(value) as T) : value
  }

  function scrub(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(scrub)
    if (!value || typeof value !== "object") return value
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) => {
        if (SECRET_FIELD.test(key)) return []
        return [[key, SECRET_MAPS.test(key) ? {} : scrub(item)]]
      }),
    )
  }

  function prefix(): string {
    return Flag.JUPYTERHUB_SERVICE_PREFIX?.replace(/\/+$/, "") ?? ""
  }

  function relative(path: string): string {
    const base = prefix()
    if (base && (path === base || path.startsWith(base + "/"))) return path.slice(base.length) || "/"
    return path
  }

  function decode(value: string): string {
    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }

  export const roots = lazy(() => {
    const dirs = [ServeTargets.project()?.dir, ServeTargets.tutorial()?.dir].filter((dir): dir is string => !!dir)
    return (dirs.length ? dirs : [process.cwd()]).map((dir) => Filesystem.resolve(dir))
  })

  export function scoped(directory: string | undefined, workspace: string | undefined): boolean {
    if (workspace) return false
    if (!directory) return true
    const dir = Filesystem.resolve(decode(directory))
    return roots().some((root) => Filesystem.contains(root, dir))
  }

  export function selectable(directory: string | undefined, workspace: string | undefined, fallback?: string): boolean {
    if (workspace) return false
    const value = directory || fallback
    if (!value) return true
    return roots().includes(Filesystem.resolve(directory ? decode(value) : value))
  }

  function sessionDirectory(session: string): string | undefined {
    return Database.use((db) =>
      db
        .select({ directory: SessionTable.directory })
        .from(SessionTable)
        .where(eq(SessionTable.id, session as SessionID))
        .get(),
    )?.directory
  }

  function docSession(doc: string): string | undefined {
    return Database.use((db) => {
      const current = db
        .select({ session: SessionPromptDocTable.session_id })
        .from(SessionPromptDocTable)
        .where(eq(SessionPromptDocTable.doc_id, doc as DocID))
        .get()
      if (current) return current.session
      const input = db
        .select({ session: PromptCycleInputTable.session_id })
        .from(PromptCycleInputTable)
        .where(eq(PromptCycleInputTable.doc_id, doc as DocID))
        .get()
      if (input) return input.session
      return db
        .select({ session: DocSubmitTable.session_id })
        .from(DocSubmitTable)
        .where(eq(DocSubmitTable.doc_id, doc as DocID))
        .get()?.session
    })
  }

  function cycleSession(cycle: string): string | undefined {
    return Database.use((db) =>
      db
        .select({ session: PromptCycleTable.session_id })
        .from(PromptCycleTable)
        .where(eq(PromptCycleTable.id, cycle as CycleID))
        .get(),
    )?.session
  }

  function sessionOwned(session: string | undefined): boolean {
    if (!session) return false
    const directory = sessionDirectory(session)
    return !!directory && scoped(directory, undefined)
  }

  export function inside(directory: string, path: string | undefined): boolean {
    if (!path) return true
    const target = Filesystem.resolve(join(decode(directory), path))
    return roots().some((root) => Filesystem.contains(root, target))
  }

  export const SECRET_TEXT = "(관전 중에는 .env 내용을 볼 수 없어요)"

  function secretRead(path: string, directory: string, file: string | undefined): boolean {
    if (!/^\/file\/content$/i.test(path) || !file) return false
    const target = Filesystem.resolve(join(decode(directory), file))
    return EnvFile.isSecretFile(file) || EnvFile.isSecretFile(target)
  }

  function secretLink(file: string, seen: Map<string, boolean>): boolean {
    if (EnvFile.isSecretFile(file)) return true
    const known = seen.get(file)
    if (known !== undefined) return known
    const linked = (isAbsolute(file) ? [file] : roots().map((root) => join(root, file))).some((path) => {
      try {
        return EnvFile.isSecretFile(Filesystem.resolve(path))
      } catch {
        return true
      }
    })
    seen.set(file, linked)
    return linked
  }

  function secretTool(state: unknown, seen: Map<string, boolean>): boolean {
    const input = (state as { input?: Record<string, unknown> } | undefined)?.input
    if (!input) return false
    const file = [input["filePath"], input["path"], input["file"]].find((item) => typeof item === "string")
    if (typeof file === "string" && secretLink(file, seen)) return true
    const command = input["command"]
    return typeof command === "string" && /(^|[\s/'"])\.env(\.[\w-]+)?\b/.test(command)
  }

  export function sanitize(value: unknown, seen = new Map<string, boolean>()): unknown {
    if (Array.isArray(value)) return value.map((item) => sanitize(item, seen))
    if (!value || typeof value !== "object") return value
    const item = value as Record<string, unknown>
    if (
      typeof item["file"] === "string" &&
      ("before" in item || "after" in item || "patch" in item) &&
      EnvFile.isSecretFile(item["file"])
    ) {
      const before = EnvFile.mask(String(item["before"] ?? ""), true)
      const after = EnvFile.mask(String(item["after"] ?? ""), true)
      return { ...item, before, after, patch: Snapshot.unifiedPatch(item["file"], before, after) }
    }
    if (item["type"] === "tool" && secretTool(item["state"], seen)) {
      const state = item["state"] as Record<string, unknown>
      return { ...item, state: { ...state, output: SECRET_TEXT, metadata: {}, attachments: undefined } }
    }
    return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, sanitize(child, seen)]))
  }

  export function owned(path: string, query: (name: string) => string | undefined = () => undefined): boolean {
    if (/^\/doc\/cycle$/i.test(path)) {
      const session = query("sessionID")
      const doc = query("docID")
      if (!session && !doc) return false
      return (!session || sessionOwned(session)) && (!doc || sessionOwned(docSession(doc)))
    }
    const cycle = path.match(/^\/doc\/cycle\/([^/]+)/i)?.[1]
    if (cycle) return sessionOwned(cycleSession(decode(cycle)))
    const doc = path.match(/^\/doc\/([^/]+)/i)?.[1]
    if (doc) return sessionOwned(docSession(decode(doc)))
    const session = path.match(/^\/session\/(ses_[^/]+)/i)?.[1]
    if (!session) return true
    return sessionOwned(decode(session))
  }

  export function within(value: unknown): unknown {
    if (!Array.isArray(value)) return value
    return value.filter((item) => {
      const entry = item as { directory?: unknown; worktree?: unknown } | null
      return visibleEntry(entry?.directory, entry?.worktree)
    })
  }

  function visibleEntry(directory: unknown, worktree: unknown): boolean {
    return (
      (typeof directory !== "string" || scoped(directory, undefined)) &&
      (typeof worktree !== "string" || visibleProject(worktree))
    )
  }

  function visibleProject(directory: string): boolean {
    if (scoped(directory, undefined)) return true
    const dir = Filesystem.resolve(decode(directory))
    return roots().some((root) => Filesystem.contains(dir, root))
  }

  export function visible(event: unknown): boolean {
    const item = event as { directory?: unknown; payload?: { properties?: Record<string, unknown> } } | undefined
    const directory = item?.directory
    if (directory === "global") return true
    if (typeof directory === "string") return isAbsolute(decode(directory)) && scoped(directory, undefined)
    if (directory !== undefined) return false
    const properties = item?.payload?.properties
    return visibleEntry(properties?.["directory"], properties?.["worktree"])
  }

  function secret(): string | undefined {
    return process.env["ENK_AI_USAGE_TOKEN"] || undefined
  }

  function sign(body: string, key: string): string {
    return createHmac("sha256", `${key}:${BOOT}`).update(body).digest("base64url")
  }

  export function seal(info: Info, now = Date.now(), iat = now, sid: string = crypto.randomUUID()): string | undefined {
    const key = secret()
    if (!key) return
    const exp = Math.min(now + MAX_AGE_MS, iat + LIFETIME_MS)
    if (exp <= now) return
    const body = Buffer.from(JSON.stringify({ id: info.id, name: info.name, exp, iat, sid })).toString("base64url")
    return `${body}.${sign(body, key)}`
  }

  export function open(value: string | undefined, now = Date.now()): Session | undefined {
    const key = secret()
    if (!key || !value) return
    const [body, mac] = value.split(".")
    if (!body || !mac) return
    const expected = Buffer.from(sign(body, key))
    const actual = Buffer.from(mac)
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return
    try {
      const parsed = Payload.safeParse(JSON.parse(Buffer.from(body, "base64url").toString()))
      if (!parsed.success || parsed.data.exp <= now || revoked.has(parsed.data.sid)) return
      return parsed.data
    } catch {
      return
    }
  }

  export async function verify(ticket: string): Promise<Info | false | undefined> {
    const endpoint = Rails.endpoint(VERIFY_ROUTE)
    if (!endpoint || !ticket) return false
    try {
      const res = await fetch(endpoint.url, {
        method: "POST",
        headers: { ...endpoint.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ ticket }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!res.ok) {
        log.warn("ticket rejected", { status: res.status })
        return res.status >= 500 ? undefined : false
      }
      const parsed = z.object({ viewer: Info }).safeParse(await res.json())
      return parsed.success ? parsed.data.viewer : false
    } catch (error) {
      log.error("ticket verify error", { error })
      return
    }
  }

  async function recheck(id: string): Promise<boolean | undefined> {
    const endpoint = Rails.endpoint(CHECK_ROUTE)
    if (!endpoint) return false
    try {
      const res = await fetch(endpoint.url, {
        method: "POST",
        headers: { ...endpoint.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ user_id: id }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (res.ok) return true
      if (res.status === 401 || res.status === 403) return false
      log.warn("viewer check failed", { status: res.status })
      return undefined
    } catch (error) {
      log.error("viewer check error", { error })
      return undefined
    }
  }

  export async function authorized(id: string, now = Date.now()): Promise<boolean | undefined> {
    const cached = checks.get(id)
    if (cached && now - cached.at < CHECK_INTERVAL_MS) return cached.ok
    if (cached?.pending) return cached.pending
    const pending = recheck(id).then((result) => {
      checks.set(id, {
        ok: result,
        at: result === undefined ? Date.now() - CHECK_INTERVAL_MS + RETRY_MS : Date.now(),
      })
      return result
    })
    checks.set(id, { ok: cached?.ok, at: cached?.at ?? 0, pending })
    return pending
  }

  function prune(now: number) {
    for (const [sid, exp] of expiry) if (exp <= now) expiry.delete(sid)
    for (const [sid, exp] of revoked) if (exp <= now) revoked.delete(sid)
    for (const [id, check] of checks) if (!check.pending && now - check.at > MAX_AGE_MS) checks.delete(id)
  }

  function remember(session: Session) {
    prune(Date.now())
    expiry.set(session.sid, Math.max(expiry.get(session.sid) ?? 0, session.exp))
  }

  export function watch(req: Request, close: () => void, every = WATCH_MS): () => void {
    const session = marked.get(req)
    if (!session) return () => {}
    const timer = setInterval(() => {
      void (async () => {
        const alive =
          !revoked.has(session.sid) &&
          Date.now() < (expiry.get(session.sid) ?? session.exp) &&
          (await authorized(session.id)) !== false
        if (alive) return
        clearInterval(timer)
        log.info("viewer stream closed", { viewer: session.id })
        close()
      })()
    }, every)
    timer.unref?.()
    return () => clearInterval(timer)
  }

  function pin(c: Context) {
    const headers = new Headers(c.req.raw.headers)
    headers.set("x-opencode-directory", encodeURIComponent(roots()[0]))
    c.req.raw = new Request(c.req.raw, { headers })
  }

  function strip(c: Context, readonly: boolean): Response {
    const url = new URL(c.req.url)
    url.searchParams.delete(QUERY)
    if (readonly) url.searchParams.set("readonly", "true")
    const path = "/" + relative(c.req.path).replace(/^[/\\\s]+/, "")
    c.header("Cache-Control", "no-store")
    c.header("Referrer-Policy", "no-referrer")
    return c.redirect(`${prefix()}${path}${url.search}`)
  }

  function issue(c: Context, value: string) {
    const session = open(value)
    if (session) remember(session)
    setCookie(c, COOKIE, value, {
      path: prefix() || "/",
      httpOnly: true,
      sameSite: "Lax",
      secure: c.req.url.startsWith("https") || c.req.header("x-forwarded-proto") === "https",
      maxAge: MAX_AGE_MS / 1000,
    })
  }

  async function enter(c: Context, ticket: string): Promise<Response> {
    if (c.req.method !== "GET") return c.text("Forbidden", 403)
    if (c.req.header("sec-fetch-dest") !== "iframe") return c.text("Forbidden", 403)
    if (HubAuth.hasSession(c)) return strip(c, false)

    const info = await verify(ticket)
    const value = info && seal(info)
    if (!info || !value) {
      const current = open(getCookie(c, COOKIE))
      if (current && (await authorized(current.id))) return strip(c, true)
      return c.text("Forbidden", 403)
    }

    issue(c, value)
    checks.set(info.id, { ok: true, at: Date.now() })
    log.info("viewer entered", { viewer: info.id })
    return strip(c, true)
  }

  function unavailable(c: Context): Response {
    c.header("Cache-Control", "no-store")
    c.header("Retry-After", String(RETRY_MS / 1000))
    return c.json({ error: "readonly viewer check unavailable" }, 503)
  }

  function participantPage(c: Context): boolean {
    const dest = c.req.header("sec-fetch-dest")
    if (c.req.method !== "GET" || (dest !== "iframe" && dest !== "document")) return false
    return c.req.query("readonly") !== "true" && c.req.query("user") !== undefined
  }

  async function read(res: Response): Promise<unknown> {
    const body = res.clone().body
    if (!body) return
    const encoding = res.headers.get("content-encoding")
    const stream = encoding ? body.pipeThrough(new DecompressionStream(encoding as CompressionFormat)) : body
    const text = await new Response(stream).text()
    return text ? JSON.parse(text) : undefined
  }

  function leave(c: Context): Response {
    const session = open(getCookie(c, COOKIE))
    if (session) {
      prune(Date.now())
      revoked.set(session.sid, session.iat + LIFETIME_MS)
      expiry.delete(session.sid)
    }
    deleteCookie(c, COOKIE, { path: prefix() || "/" })
    c.header("Cache-Control", "no-store")
    if (c.req.header("sec-fetch-dest") !== "iframe") return c.body(null, 204)
    return c.html(`<!doctype html><script>parent.postMessage({type:"${LEFT_EVENT}"},"*")</script>`)
  }

  export function auth(): MiddlewareHandler {
    return async (c, next) => {
      if (c.req.method === "OPTIONS") return next()
      if (c.req.method === "GET" && relative(c.req.path) === LEAVE_PATH) return leave(c)

      const ticket = c.req.query(QUERY)
      if (ticket !== undefined) return enter(c, ticket)

      const value = getCookie(c, COOKIE)
      if (value && (participantPage(c) || HubAuth.hasSession(c))) {
        deleteCookie(c, COOKIE, { path: prefix() || "/" })
        return next()
      }
      const session = open(value)
      if (!session) return next()
      const operator = await authorized(session.id)
      if (operator === undefined) return unavailable(c)
      if (!operator) {
        deleteCookie(c, COOKIE, { path: prefix() || "/" })
        return c.json({ error: "readonly viewer revoked" }, 403)
      }

      remember(session)
      const upgrade = !!c.req.header("upgrade")
      const directory = c.req.query("directory") || c.req.header("x-opencode-directory")
      if (!directory && !upgrade) pin(c)
      marked.set(c.req.raw, session)
      HubActivity.untrack(c.req.raw)
      if (c.req.method === "GET" && relative(c.req.path) === RENEW_PATH) {
        c.header("Cache-Control", "no-store")
        const info = await verify(c.req.header(RENEW_HEADER) ?? "")
        if (info === undefined) return unavailable(c)
        if (!info || info.id !== session.id) return c.json({ error: "readonly viewer expired" }, 403)
        const value = seal(info, Date.now(), session.iat, session.sid)
        if (!value) return c.json({ error: "readonly viewer expired" }, 403)
        issue(c, value)
        return c.json({ ok: true })
      }
      const workspace = c.req.query("workspace") || c.req.header("x-opencode-workspace")
      const path = relative(c.req.path)
      const base = c.req.query("directory") || c.req.header("x-opencode-directory") || roots()[0]
      if (
        !allowed(c.req.method, path, upgrade) ||
        !selectable(directory, workspace, upgrade ? process.cwd() : undefined) ||
        !owned(path, (name) => c.req.query(name)) ||
        !inside(base, c.req.query("path")) ||
        secretRead(path, base, c.req.query("path"))
      ) {
        return c.json({ error: "readonly viewer" }, 403)
      }
      await next()
      const settings = SETTINGS.test(path)
      if (!settings && !/^\/(session|project)(\/|$)/i.test(path)) return
      if (!c.res.headers.get("content-type")?.includes("application/json")) return
      const json = await read(c.res)
      if (json === undefined) return
      const body = settings ? scrub(json) : sanitize(within(json))
      const headers = new Headers(c.res.headers)
      headers.delete("content-length")
      headers.delete("content-encoding")
      const status = c.res.status
      c.res = undefined
      c.res = new Response(JSON.stringify(body), { status, headers })
    }
  }
}
