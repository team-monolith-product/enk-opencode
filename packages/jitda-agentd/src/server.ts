import { execFileSync } from "node:child_process"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { Bus } from "./bus"
import * as Files from "./files"
import { Id } from "./id"
import { providerList } from "./provider"
import * as Runner from "./runner"
import { root, Store, VERSION, type SessionRecord } from "./store"

type Handler = (ctx: Ctx) => Response | Promise<Response> | unknown | Promise<unknown>

type Ctx = {
  req: Request
  url: URL
  params: Record<string, string>
  directory: string
  body: () => Promise<any>
}

const routes: { method: string; pattern: RegExp; keys: string[]; handler: Handler }[] = []

function route(method: string, path: string, handler: Handler) {
  const keys: string[] = []
  const pattern = new RegExp(
    "^" +
      path.replace(/:([a-zA-Z]+)/g, (_, key) => {
        keys.push(key)
        return "([^/]+)"
      }) +
      "$",
  )
  routes.push({ method, pattern, keys, handler })
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
}

function notFound(message: string) {
  return json({ name: "NotFoundError", data: { message } }, 404)
}

function directoryOf(req: Request, url: URL) {
  const raw = url.searchParams.get("directory") ?? req.headers.get("x-opencode-directory")
  if (!raw) return process.cwd()
  return resolve(decodeURIComponent(raw))
}

function gitBranch(directory: string) {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: directory,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim()
  } catch {
    return undefined
  }
}

function session(id: string) {
  const record = Store.session(id)
  if (!record) throw notFound(`Session not found: ${id}`)
  return record
}

function words() {
  const a = ["brave", "calm", "eager", "gentle", "happy", "lucky", "quiet", "swift", "bright", "silent"]
  const b = ["otter", "tiger", "rocket", "river", "forest", "comet", "panda", "falcon", "maple", "harbor"]
  return `${a[Math.floor(Math.random() * a.length)]}-${b[Math.floor(Math.random() * b.length)]}`
}

const agents = [
  {
    name: "build",
    description: "기본 에이전트",
    mode: "primary",
    native: true,
    permission: [{ permission: "*", action: "allow", pattern: "*" }],
    options: {},
  },
]

route("GET", "/global/health", () => ({ healthy: true, version: VERSION }))
route("GET", "/global/config", () => ({}))
route("PATCH", "/global/config", () => ({}))
route("POST", "/global/dispose", () => {
  Runner.disposeAll()
  return true
})
route("POST", "/instance/dispose", () => true)
route("POST", "/log", () => true)

route("GET", "/path", ({ directory }) => ({
  home: homedir(),
  state: root(),
  config: root(),
  worktree: directory,
  directory,
}))
route("GET", "/vcs", ({ directory }) => {
  const branch = gitBranch(directory)
  return branch ? { branch } : {}
})
route("GET", "/project", () => Store.projects())
route("GET", "/project/current", ({ directory }) => Store.project(directory))
route("PATCH", "/project/:id", async ({ params, body }) => {
  const patch = await body()
  return Store.updateProject(params.id, patch) ?? notFound(params.id)
})
route("POST", "/project/git/init", ({ directory }) => {
  execFileSync("git", ["init"], { cwd: directory, stdio: "ignore" })
  return Store.updateProject(Store.project(directory).id, { vcs: "git" })
})

route("GET", "/config", () => ({ agent: {}, mode: {}, plugin: [], command: {}, username: process.env.USER ?? "jitda" }))
route("PATCH", "/config", () => ({}))
route("GET", "/provider", () => {
  const { provider, defaults } = providerList()
  return { all: [provider], default: defaults, connected: [provider.id] }
})
route("GET", "/config/providers", () => {
  const { provider, defaults } = providerList()
  return { providers: [provider], default: defaults }
})
route("GET", "/provider/auth", () => ({}))
route("GET", "/agent", () => agents)
route("GET", "/command", () => [])
route("GET", "/skill", () => [])
route("GET", "/mcp", () => ({}))
route("GET", "/lsp", () => [])
route("GET", "/formatter", () => [])
route("GET", "/permission", () => [])
route("GET", "/question", () => [])
route("GET", "/env-request", () => [])
route("GET", "/env", () => ({ sessionLimit: 1 }))
route("GET", "/env-file", () => ({ keys: [], updated_at: {}, empty: [] }))
route("GET", "/image-quota", () => ({ enabled: false, on: false }))
route("GET", "/github", () => ({ enabled: false }))
route("GET", "/dev-server/status", () => ({ state: "none" }))
route("GET", "/dev-server/logs", () => ({ lines: [] }))
route("GET", "/experimental/tool/ids", () => Runner.TOOLS)
route("GET", "/experimental/resource", () => ({}))
route("GET", "/history", () => ({ items: [], hasMore: false }))

route("GET", "/file", ({ url, directory }) => Files.list(directory, url.searchParams.get("path") ?? ""))
route("GET", "/file/content", ({ url, directory }) => Files.content(directory, url.searchParams.get("path") ?? ""))
route("GET", "/file/status", () => [])
route("GET", "/find/file", ({ url, directory }) =>
  Files.find(
    directory,
    url.searchParams.get("query") ?? "",
    url.searchParams.get("type") === "directory" || url.searchParams.get("dirs") === "true",
    Number(url.searchParams.get("limit") ?? 50),
  ),
)
route("GET", "/find", () => [])
route("GET", "/find/symbol", () => [])

route("GET", "/session/status", () => Runner.statusMap())
route("GET", "/session", ({ url, directory }) => {
  const filterDirectory = url.searchParams.has("directory") ? directory : undefined
  const roots = url.searchParams.get("roots") === "true"
  const search = url.searchParams.get("search")?.toLowerCase()
  const limit = Number(url.searchParams.get("limit") ?? 0)
  const list = Store.sessions()
    .map((record) => record.info)
    .filter((info) => !filterDirectory || info.directory === filterDirectory)
    .filter((info) => !roots || !info.parentID)
    .filter((info) => !search || info.title.toLowerCase().includes(search))
    .sort((a, b) => b.time.updated - a.time.updated)
  return limit > 0 ? list.slice(0, limit) : list
})
route("POST", "/session", async ({ directory, body }) => {
  const input = (await body()) ?? {}
  const now = Date.now()
  const project = Store.project(directory)
  const record: SessionRecord = {
    info: {
      id: Id.descending("session"),
      slug: words(),
      projectID: project.id,
      directory,
      parentID: input.parentID,
      title: input.title ?? `New session - ${new Date(now).toISOString()}`,
      version: VERSION,
      time: { created: now, updated: now },
    },
    messages: [],
  }
  Store.put(record)
  Bus.publish(directory, { type: "session.created", properties: { sessionID: record.info.id, info: record.info } })
  return record.info
})
route("GET", "/session/:id", ({ params }) => session(params.id).info)
route("PATCH", "/session/:id", async ({ params, body }) => {
  const record = session(params.id)
  const patch = await body()
  if (typeof patch?.title === "string") record.info.title = patch.title
  if (patch?.time?.archived !== undefined) record.info.time.archived = patch.time.archived ?? undefined
  Runner.touchSession(record)
  return record.info
})
route("DELETE", "/session/:id", async ({ params }) => {
  const record = session(params.id)
  await Runner.abort(params.id)
  Runner.dispose(params.id)
  Store.remove(params.id)
  Bus.publish(record.info.directory, {
    type: "session.deleted",
    properties: { sessionID: params.id, info: record.info },
  })
  return true
})
route("GET", "/session/:id/children", ({ params }) =>
  Store.sessions()
    .filter((record) => record.info.parentID === params.id)
    .map((record) => record.info),
)
route("GET", "/session/:id/message", ({ params, url }) => {
  const messages = session(params.id).messages
  const limit = Number(url.searchParams.get("limit") ?? 0)
  return limit > 0 ? messages.slice(-limit) : messages
})
route("GET", "/session/:id/message/:messageID", ({ params }) => {
  const message = session(params.id).messages.find((item) => item.info.id === params.messageID)
  return message ?? notFound(params.messageID)
})
route("POST", "/session/:id/prompt_async", async ({ params, body }) => {
  await Runner.prompt(session(params.id), await body())
  return new Response(null, { status: 204 })
})
route("POST", "/session/:id/message", async ({ params, body }) => {
  const message = await Runner.prompt(session(params.id), await body())
  return message
})
route("POST", "/session/:id/abort", async ({ params }) => {
  await Runner.abort(params.id)
  return true
})
route("GET", "/session/:id/todo", () => [])
route("GET", "/session/:id/diff", ({ params }) => Runner.sessionDiff(params.id))
route("POST", "/session/:id/actor", ({ params }) => ({
  actorID: Id.ascending("actor"),
  sessionID: params.id,
  name: process.env.USER ?? "me",
  color: "#2f9e44",
  autoConsent: true,
}))
route("GET", "/session/:id/prompt-doc", () => notFound("prompt doc is not available"))

function cors(req: Request, res: Response) {
  const origin = req.headers.get("origin")
  if (!origin) return res
  const headers = new Headers(res.headers)
  headers.set("access-control-allow-origin", origin)
  headers.set("access-control-allow-credentials", "true")
  headers.set("vary", "origin")
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

function authorized(req: Request, url: URL) {
  const password = process.env.OPENCODE_SERVER_PASSWORD
  if (!password) return true
  const username = process.env.OPENCODE_SERVER_USERNAME ?? "opencode"
  const expected = "Basic " + Buffer.from(`${username}:${password}`).toString("base64")
  if (req.headers.get("authorization") === expected) return true
  const token = url.searchParams.get("auth_token")
  return token === Buffer.from(`${username}:${password}`).toString("base64")
}

function events(req: Request, directory?: string) {
  const encoder = new TextEncoder()
  let unsubscribe = () => {}
  let heartbeat: ReturnType<typeof setInterval> | undefined
  const stream = new ReadableStream({
    start(controller) {
      const send = (value: unknown) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
        } catch {
          unsubscribe()
        }
      }
      const wrap = (payload: unknown) => (directory ? payload : { payload })
      send(wrap({ type: "server.connected", properties: { time: Date.now() } }))
      unsubscribe = (() => {
        const off = Bus.subscribe((event) => {
          if (directory && event.directory !== directory) return
          send(directory ? event.payload : event)
        })
        return () => {
          off()
        }
      })()
      heartbeat = setInterval(() => send(wrap({ type: "server.heartbeat", properties: {} })), 10_000)
      req.signal.addEventListener("abort", () => {
        unsubscribe()
        if (heartbeat) clearInterval(heartbeat)
        try {
          controller.close()
        } catch {}
      })
    },
    cancel() {
      unsubscribe()
      if (heartbeat) clearInterval(heartbeat)
    },
  })
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
  })
}

export function serve(hostname: string, port: number) {
  return Bun.serve({
    hostname,
    port,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (req.method === "OPTIONS") {
        return cors(
          req,
          new Response(null, {
            status: 204,
            headers: {
              "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
              "access-control-allow-headers": req.headers.get("access-control-request-headers") ?? "*",
            },
          }),
        )
      }
      if (!authorized(req, url)) return cors(req, new Response("Unauthorized", { status: 401 }))
      const directory = directoryOf(req, url)
      if (url.pathname === "/global/event") return cors(req, events(req))
      if (url.pathname === "/event") return cors(req, events(req, directory))
      const match = routes.find((item) => item.method === req.method && item.pattern.test(url.pathname))
      if (!match) {
        if (process.env.JITDA_AGENTD_DEBUG) console.warn(`[agentd] unhandled ${req.method} ${url.pathname}`)
        return cors(req, notFound(`${req.method} ${url.pathname}`))
      }
      const values = match.pattern.exec(url.pathname)!.slice(1)
      const params = Object.fromEntries(match.keys.map((key, index) => [key, decodeURIComponent(values[index])]))
      const ctx: Ctx = {
        req,
        url,
        params,
        directory,
        body: async () => {
          const text = await req.text()
          return text ? JSON.parse(text) : undefined
        },
      }
      try {
        const result = await match.handler(ctx)
        if (result instanceof Response) return cors(req, result)
        return cors(req, json(result ?? null))
      } catch (error) {
        if (error instanceof Response) return cors(req, error)
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[agentd] ${req.method} ${url.pathname}`, error)
        return cors(req, json({ name: "UnknownError", data: { message } }, 500))
      }
    },
  })
}
