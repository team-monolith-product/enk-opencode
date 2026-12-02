import type { Context, MiddlewareHandler } from "hono"
import { createHmac, timingSafeEqual } from "node:crypto"
import { getCookie, setCookie } from "hono/cookie"
import z from "zod"
import { Rails } from "../enk/rails"
import { ServeTargets } from "../enk/serve-targets"
import { Flag } from "../flag/flag"
import { Filesystem } from "../util/filesystem"
import { Log } from "../util/log"
import { HubActivity } from "./hub-activity"
import { HubAuth } from "./hub-auth"

export namespace Viewer {
  const log = Log.create({ service: "viewer" })

  export const QUERY = "viewer_ticket"
  const COOKIE = "opencode-viewer-session"
  const VERIFY_ROUTE = "/api/v1/opencode/viewer_ticket/verify"
  export const MAX_AGE_MS = 8 * 60 * 60 * 1000
  const TIMEOUT_MS = 10_000

  export const Info = z.object({ id: z.string(), name: z.string() })
  export type Info = z.infer<typeof Info>

  const Payload = Info.extend({ exp: z.number() })

  const marked = new WeakSet<Request>()

  const SOCKETS = [
    /^\/doc\/[^/]+\/connect$/i,
    /^\/session\/[^/]+\/prompt-doc\/submit\/connect$/i,
    /^\/session\/[^/]+\/question\/submit\/connect$/i,
    /^\/session\/[^/]+\/question\/draft\/connect$/i,
  ]

  const HIDDEN = [
    /^\/pty(\/|$)/i,
    /^\/provider\/auth$/i,
    /^\/auth(\/|$)/i,
    /^\/tui(\/|$)/i,
    /^\/github\/repositories$/i,
  ]

  export function is(req: Request): boolean {
    return marked.has(req)
  }

  export function allowed(method: string, path: string, upgrade: boolean): boolean {
    if (upgrade) return method === "GET" && SOCKETS.some((rule) => rule.test(path))
    if (method !== "GET" && method !== "HEAD") return false
    return !HIDDEN.some((rule) => rule.test(path))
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

  function roots(): string[] {
    const dirs = [ServeTargets.project()?.dir, ServeTargets.tutorial()?.dir].filter((dir): dir is string => !!dir)
    return (dirs.length ? dirs : [process.cwd()]).map((dir) => Filesystem.resolve(dir))
  }

  export function scoped(directory: string | undefined, workspace: string | undefined): boolean {
    if (workspace) return false
    if (!directory) return true
    const dir = Filesystem.resolve(decode(directory))
    return roots().some((root) => Filesystem.contains(root, dir))
  }

  function secret(): string | undefined {
    return process.env["ENK_AI_USAGE_TOKEN"] || undefined
  }

  function sign(body: string, key: string): string {
    return createHmac("sha256", key).update(body).digest("base64url")
  }

  export function seal(info: Info, now = Date.now()): string | undefined {
    const key = secret()
    if (!key) return
    const body = Buffer.from(JSON.stringify({ ...info, exp: now + MAX_AGE_MS })).toString("base64url")
    return `${body}.${sign(body, key)}`
  }

  export function open(value: string | undefined, now = Date.now()): Info | undefined {
    const key = secret()
    if (!key || !value) return
    const [body, mac] = value.split(".")
    if (!body || !mac) return
    const expected = Buffer.from(sign(body, key))
    const actual = Buffer.from(mac)
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return
    try {
      const parsed = Payload.safeParse(JSON.parse(Buffer.from(body, "base64url").toString()))
      if (!parsed.success || parsed.data.exp <= now) return
      return { id: parsed.data.id, name: parsed.data.name }
    } catch {
      return
    }
  }

  export async function verify(ticket: string): Promise<Info | undefined> {
    const endpoint = Rails.endpoint(VERIFY_ROUTE)
    if (!endpoint || !ticket) return
    try {
      const res = await fetch(endpoint.url, {
        method: "POST",
        headers: { ...endpoint.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ ticket }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!res.ok) {
        log.warn("ticket rejected", { status: res.status })
        return
      }
      const parsed = z.object({ viewer: Info }).safeParse(await res.json())
      return parsed.success ? parsed.data.viewer : undefined
    } catch (error) {
      log.error("ticket verify error", { error })
      return
    }
  }

  function strip(c: Context, readonly: boolean): Response {
    const url = new URL(c.req.url)
    url.searchParams.delete(QUERY)
    if (readonly) url.searchParams.set("readonly", "true")
    const path = "/" + relative(c.req.path).replace(/^\/+/, "")
    return c.redirect(`${prefix()}${path}${url.search}`)
  }

  async function enter(c: Context, ticket: string): Promise<Response> {
    if (c.req.method !== "GET") return c.text("Forbidden", 403)
    const dest = c.req.header("sec-fetch-dest")
    if (dest && dest !== "iframe") return c.text("Forbidden", 403)
    if (open(getCookie(c, COOKIE))) return strip(c, true)
    if (HubAuth.hasSession(c)) return strip(c, false)

    const info = await verify(ticket)
    const value = info && seal(info)
    if (!info || !value) return c.text("Forbidden", 403)

    setCookie(c, COOKIE, value, {
      path: prefix() || "/",
      httpOnly: true,
      sameSite: "Lax",
      secure: c.req.url.startsWith("https") || c.req.header("x-forwarded-proto") === "https",
      maxAge: MAX_AGE_MS / 1000,
    })
    log.info("viewer entered", { viewer: info.id })
    return strip(c, true)
  }

  export function auth(): MiddlewareHandler {
    return async (c, next) => {
      if (c.req.method === "OPTIONS") return next()

      const ticket = c.req.query(QUERY)
      if (ticket !== undefined) return enter(c, ticket)

      if (!open(getCookie(c, COOKIE))) return next()

      marked.add(c.req.raw)
      HubActivity.untrack(c.req.raw)
      const directory = c.req.query("directory") || c.req.header("x-opencode-directory")
      const workspace = c.req.query("workspace") || c.req.header("x-opencode-workspace")
      if (!allowed(c.req.method, relative(c.req.path), !!c.req.header("upgrade")) || !scoped(directory, workspace)) {
        return c.json({ error: "readonly viewer" }, 403)
      }
      return next()
    }
  }
}
