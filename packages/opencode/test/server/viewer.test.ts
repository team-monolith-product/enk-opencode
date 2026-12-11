import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import os from "node:os"
import { Hono } from "hono"
import { compress } from "hono/compress"
import { createHmac } from "node:crypto"
import { HubAuth } from "../../src/server/hub-auth"
import { Viewer } from "../../src/server/viewer"

const pkgRoot = path.resolve(import.meta.dir, "../..")

let rails: ReturnType<typeof Bun.serve>
const seen: { authorization: string | null; body: unknown }[] = []
const operators = new Set(["op"])
let failing = false
const iframe = { "sec-fetch-dest": "iframe" }
const renewing = { "x-viewer-ticket": "good" }

beforeAll(() => {
  rails = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { ticket?: string; user_id?: string }
      if (new URL(req.url).pathname.endsWith("/check")) {
        if (failing || body.user_id === "flaky") return Response.json({ errors: [] }, { status: 500 })
        if (!operators.has(body.user_id ?? "")) return Response.json({ errors: [] }, { status: 403 })
        return Response.json({ operator: true })
      }
      seen.push({ authorization: req.headers.get("authorization"), body })
      if (body.ticket === "down") return Response.json({ errors: [] }, { status: 502 })
      if (body.ticket !== "good") return Response.json({ errors: [] }, { status: 403 })
      return Response.json({ viewer: { id: "op", name: "운영자" } })
    },
  })
  process.env["ENK_HACKATHON_RAILS_URL"] = `http://localhost:${rails.port}`
  process.env["ENK_AI_USAGE_TOKEN"] = "team-token"
})

afterEach(() => {
  failing = false
  operators.clear()
  operators.add("op")
})

afterAll(() => {
  rails.stop(true)
  delete process.env["ENK_HACKATHON_RAILS_URL"]
  delete process.env["ENK_AI_USAGE_TOKEN"]
})

function app() {
  return new Hono().use(Viewer.auth()).all("/*", (c) => c.json({ viewer: Viewer.is(c.req.raw) }))
}

async function enter() {
  const res = await app().request("/session/abc?viewer_ticket=good&user=op||운영자", { headers: iframe })
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? ""
  return { res, cookie }
}

describe("Viewer.auth", () => {
  test("유효한 티켓이면 관전 세션 쿠키를 주고 티켓을 뺀 readonly 주소로 보낸다", async () => {
    const { res, cookie } = await enter()

    expect(res.status).toBe(302)
    expect(cookie).toStartWith("opencode-viewer-session=")
    const location = new URL(res.headers.get("location")!, "http://x")
    expect(location.pathname).toBe("/session/abc")
    expect(location.searchParams.get("viewer_ticket")).toBeNull()
    expect(location.searchParams.get("readonly")).toBe("true")
    expect(location.searchParams.get("user")).toBe("op||운영자")
    expect(res.headers.get("referrer-policy")).toBe("no-referrer")
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(seen.at(-1)).toEqual({ authorization: "token team-token", body: { ticket: "good" } })
  })

  test("rails 가 거절한 티켓은 403", async () => {
    const res = await app().request("/?viewer_ticket=bad", { headers: iframe })
    expect(res.status).toBe(403)
    expect(res.headers.get("set-cookie")).toBeNull()
  })

  test("쿠키 없는 요청은 관전 세션이 아니다", async () => {
    const res = await app().request("/session", { method: "POST" })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ viewer: false })
  })

  test("모르는 쿠키는 관전 세션이 아니다", async () => {
    const res = await app().request("/session", { headers: { cookie: "opencode-viewer-session=forged" } })
    expect(await res.json()).toEqual({ viewer: false })
  })

  test("관전 세션은 조회만 통과하고 쓰기·터미널·키 조회는 403", async () => {
    const { cookie } = await enter()
    const call = (url: string, init: RequestInit = {}) =>
      app().request(url, { ...init, headers: { cookie, ...(init.headers ?? {}) } })

    const read = await call("/session/abc/message")
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual({ viewer: true })

    expect((await call("/session/abc/message", { method: "POST" })).status).toBe(403)
    expect((await call("/session/abc/abort", { method: "POST" })).status).toBe(403)
    expect((await call("/session/abc", { method: "DELETE" })).status).toBe(403)
    expect((await call("/file/content", { method: "PATCH" })).status).toBe(403)
    expect((await call("/file", { method: "DELETE" })).status).toBe(403)
    expect((await call("/pty")).status).toBe(403)
    expect((await call("/env-file/OPENAI_API_KEY/value")).status).toBe(403)
    expect((await call("/provider/auth")).status).toBe(403)
    expect((await call("/find?pattern=KEY")).status).toBe(403)
    expect((await call("/github/repositories")).status).toBe(403)
    expect((await call("/PTY")).status).toBe(403)
    expect((await call("/env-file/A/%76alue")).status).toBe(403)
    expect((await call("/find/file?query=a")).status).toBe(200)
  })

  test("관전 세션의 웹소켓은 관전용 채널만 열린다", async () => {
    const { cookie } = await enter()
    const upgrade = (url: string) => app().request(url, { headers: { cookie, upgrade: "websocket" } })

    expect((await upgrade("/doc/d1/connect")).status).toBe(403)
    expect((await upgrade("/session/abc/prompt-doc/submit/connect")).status).toBe(200)
    expect((await upgrade("/session/abc/question/submit/connect")).status).toBe(200)
    expect((await upgrade("/session/abc/question/draft/connect")).status).toBe(200)
    expect(Viewer.allowed("GET", "/doc/d1/connect", true)).toBe(true)
    expect((await upgrade("/pty/p1/connect")).status).toBe(403)
    expect((await upgrade("/session/abc/env-request/draft/connect")).status).toBe(403)
    expect((await upgrade("/mcp/github/connect")).status).toBe(403)
  })

  test("allowed 는 GET/HEAD 만 조회로 본다", () => {
    expect(Viewer.allowed("GET", "/session", false)).toBe(true)
    expect(Viewer.allowed("HEAD", "/session", false)).toBe(true)
    expect(Viewer.allowed("PUT", "/session", false)).toBe(false)
    expect(Viewer.allowed("GET", "/tui/next", false)).toBe(false)
  })

  test("관전 쿠키는 서명이라 pod 가 재시작돼도 유효하고, 위조·만료는 거절한다", () => {
    const now = Date.now()
    const value = Viewer.seal({ id: "op", name: "운영자" }, now)!
    expect(Viewer.open(value, now + 1000)).toMatchObject({ id: "op", name: "운영자", iat: now })

    const [body, mac] = value.split(".")
    const forged = Buffer.from(JSON.stringify({ id: "x", name: "x", exp: now + 10_000 })).toString("base64url")
    expect(Viewer.open(`${forged}.${mac}`, now)).toBeUndefined()
    expect(Viewer.open(`${body}.AAAA`, now)).toBeUndefined()
    expect(Viewer.open(value, now + Viewer.MAX_AGE_MS + 1)).toBeUndefined()
  })

  test("관전 세션은 처음 입장부터 12시간을 넘겨 연장할 수 없다", async () => {
    const now = Date.now()
    const iat = now - Viewer.LIFETIME_MS + 60_000
    const near = Viewer.seal({ id: "op", name: "운영자" }, now, iat)!
    expect(Viewer.open(near, now)!.exp).toBe(iat + Viewer.LIFETIME_MS)
    expect(Viewer.seal({ id: "op", name: "운영자" }, now, now - Viewer.LIFETIME_MS)).toBeUndefined()

    await enter()
    const renew = await app().request(Viewer.RENEW_PATH, {
      headers: { cookie: `opencode-viewer-session=${near}`, ...renewing },
    })
    expect(renew.status).toBe(200)
    const renewed = renew.headers.get("set-cookie")!.split(";")[0].split("=")[1]
    expect(Viewer.open(renewed)!.exp).toBe(iat + Viewer.LIFETIME_MS)
    expect(Viewer.open(renewed)!.iat).toBe(iat)
  })

  test("열린 스트림은 권한이 빠지면 감시 주기에 닫힌다", async () => {
    const { cookie } = await enter()
    let closed = 0
    const watching = new Hono().use(Viewer.auth()).get("/event", (c) => {
      Viewer.watch(c.req.raw, () => closed++, 10)
      return c.json({ ok: true })
    })
    await watching.request("/event", { headers: { cookie } })
    await Bun.sleep(30)
    expect(closed).toBe(0)

    operators.delete("op")
    await Viewer.authorized("op", Date.now() + Viewer.CHECK_INTERVAL_MS + 1)
    await Bun.sleep(30)
    expect(closed).toBe(1)
  })

  test("다른 관전 세션이 연장해도 만료된 세션의 스트림은 닫힌다", async () => {
    const { cookie: fresh } = await enter()
    const now = Date.now()
    const dying = Viewer.seal({ id: "op", name: "운영자" }, now - Viewer.MAX_AGE_MS + 80)!
    let closed = 0
    const watching = new Hono().use(Viewer.auth()).get("/event", (c) => {
      Viewer.watch(c.req.raw, () => closed++, 20)
      return c.json({ ok: true })
    })
    await watching.request("/event", { headers: { cookie: `opencode-viewer-session=${dying}` } })
    await app().request(Viewer.RENEW_PATH, { headers: { cookie: fresh, ...renewing } })
    await Bun.sleep(150)
    expect(closed).toBe(1)
  })

  test("관전자가 아닌 요청은 감시하지 않는다", () => {
    let closed = 0
    const stop = Viewer.watch(new Request("http://x/event"), () => closed++, 1)
    stop()
    expect(closed).toBe(0)
  })

  test("관전 세션이 폴더를 지정하지 않으면 서버 기본 폴더 대신 팀 작업 폴더로 고정한다", async () => {
    const { cookie } = await enter()
    const pinned = new Hono()
      .use(Viewer.auth())
      .get("/*", (c) =>
        c.json({ directory: c.req.header("x-opencode-directory") ?? null, viewer: Viewer.is(c.req.raw) }),
      )
    const none = await pinned.request("/file/content?path=a", { headers: { cookie } })
    const body = (await none.json()) as { directory: string | null; viewer: boolean }
    expect(body.viewer).toBe(true)
    expect(decodeURIComponent(body.directory ?? "")).toBe(Viewer.roots()[0])

    const own = await pinned.request("/file/content?path=a", {
      headers: { cookie, "x-opencode-directory": encodeURIComponent(Viewer.roots()[0]) },
    })
    expect(((await own.json()) as { directory: string }).directory).toBe(encodeURIComponent(Viewer.roots()[0]))
  })

  test("심볼릭 링크로 작업 폴더 밖을 가리키는 파일은 관전 세션이 읽을 수 없다", async () => {
    const root = Viewer.roots()[0]
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "viewer-outside-"))
    await fs.writeFile(path.join(outside, "secret.txt"), "x")
    const link = path.join(root, `.viewer-link-${Date.now()}`)
    await fs.symlink(outside, link)
    try {
      expect(Viewer.inside(root, `${path.basename(link)}/secret.txt`)).toBe(false)
      const encoded = path.join(root, `${path.basename(link)}%2Fx`)
      await fs.symlink(outside, encoded)
      try {
        expect(Viewer.inside(root, `${path.basename(encoded)}/secret.txt`)).toBe(false)
      } finally {
        await fs.rm(encoded, { force: true })
      }
      expect(Viewer.inside(root, "package.json")).toBe(true)
      expect(Viewer.inside(root, `/${path.basename(link)}/secret.txt`)).toBe(false)
      expect(Viewer.inside(root, "../../../../etc/passwd")).toBe(false)
      expect(Viewer.inside(root, undefined)).toBe(true)

      const { cookie } = await enter()
      const res = await app().request(`/file/content?path=${encodeURIComponent(path.basename(link) + "/secret.txt")}`, {
        headers: { cookie },
      })
      expect(res.status).toBe(403)
    } finally {
      await fs.rm(link, { force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  test("관전 세션에는 .env 내용이 diff·도구 출력·파일 열기 어디로도 나가지 않는다", async () => {
    const diff = { file: "app/.env", before: "KEY=old\n", after: "KEY=new\n", patch: "x", additions: 1, deletions: 1 }
    const clean = Viewer.sanitize({ summary: { diffs: [diff, { file: "index.html", before: "a", after: "b" }] } }) as {
      summary: { diffs: { file: string; before: string; after: string; patch: string }[] }
    }
    expect(clean.summary.diffs[0].before).not.toContain("old")
    expect(clean.summary.diffs[0].after).not.toContain("new")
    expect(clean.summary.diffs[0].patch).not.toContain("new")
    expect(clean.summary.diffs[1].after).toBe("b")

    const read = Viewer.sanitize({
      type: "tool",
      tool: "read",
      state: { input: { filePath: "/w/.env.local" }, output: "KEY=v" },
    }) as {
      state: { output: string }
    }
    expect(read.state.output).toBe(Viewer.SECRET_TEXT)
    const shell = Viewer.sanitize({
      type: "tool",
      tool: "bash",
      state: { input: { command: "cat .env" }, output: "KEY=v" },
    }) as {
      state: { output: string }
    }
    expect(shell.state.output).toBe(Viewer.SECRET_TEXT)
    const other = Viewer.sanitize({
      type: "tool",
      tool: "read",
      state: { input: { filePath: "index.html" }, output: "ok" },
    }) as {
      state: { output: string }
    }
    expect(other.state.output).toBe("ok")

    const { cookie } = await enter()
    const res = await app().request("/file/content?path=.env", { headers: { cookie } })
    expect(res.status).toBe(403)
    const root = Viewer.roots()[0]
    const alias = path.join(root, `.viewer-alias-${Date.now()}.txt`)
    const secret = path.join(root, `.env.viewer-${Date.now()}`)
    await fs.writeFile(secret, "KEY=value\n")
    await fs.symlink(secret, alias)
    try {
      const linked = await app().request(`/file/content?path=${encodeURIComponent(path.basename(alias))}`, {
        headers: { cookie },
      })
      expect(linked.status).toBe(403)
    } finally {
      await fs.rm(alias, { force: true })
      await fs.rm(secret, { force: true })
    }

    const sessions = new Hono()
      .use(Viewer.auth())
      .get("/session/:id/message", (c) => c.json([{ info: { summary: { diffs: [diff] } } }]))
    const masked = await (await sessions.request("/session/ses_x/message", { headers: { cookie } })).text()
    expect(masked).not.toContain("KEY=new")
    const plain = await (await sessions.request("/session/ses_x/message")).text()
    expect(plain).toContain("KEY=new")
  })

  test("전역 이벤트는 팀 작업 폴더와 서버 전체 이벤트만 관전 세션에 보낸다", () => {
    const event = (directory: unknown, properties: Record<string, unknown> = {}) => ({
      directory,
      payload: { type: "x", properties },
    })
    expect(Viewer.visible(event(Viewer.roots()[0]))).toBe(true)
    expect(Viewer.visible(event("global"))).toBe(true)
    expect(Viewer.visible(event(undefined))).toBe(true)
    expect(Viewer.visible(event("/tmp/other-project"))).toBe(false)
    expect(Viewer.visible(event("wrk_123"))).toBe(false)
    expect(Viewer.visible(event(undefined, { worktree: "/tmp/other-project" }))).toBe(false)
    expect(Viewer.visible(event(undefined, { worktree: Viewer.roots()[0] }))).toBe(true)
  })

  test("세션 목록은 팀 작업 폴더의 세션만 관전 세션에 남긴다", () => {
    const list = [{ id: "a", directory: Viewer.roots()[0] }, { id: "b", directory: "/tmp/other-project" }, { id: "c" }]
    expect((Viewer.within(list) as { id: string }[]).map((item) => item.id)).toEqual(["a", "c"])
    expect(Viewer.within({ directory: "/tmp/other-project" })).toEqual({ directory: "/tmp/other-project" })
    const projects = [
      { id: "own", worktree: Viewer.roots()[0] },
      { id: "parent", worktree: "/" },
      { id: "other", worktree: "/tmp/other-project" },
    ]
    expect((Viewer.within(projects) as { id: string }[]).map((item) => item.id)).toEqual(["own", "parent"])
  })

  test("폴더 구분 없이 대화를 모아 주는 경로는 관전 세션에 막힌다", () => {
    expect(Viewer.allowed("GET", "/experimental/session", false)).toBe(false)
    expect(Viewer.allowed("GET", "/experimental/worktree", false)).toBe(false)
    expect(Viewer.allowed("GET", "/global/sync-event", false)).toBe(false)
    expect(Viewer.allowed("GET", "/global/event", false)).toBe(true)
  })

  test("운영자 재확인이 오류면 쿠키를 남기고 503 으로 막았다가 복구되면 이어진다", async () => {
    const cookie = `opencode-viewer-session=${Viewer.seal({ id: "flaky", name: "운영자" })}`
    let closed = 0
    const res = await app().request("/session", { headers: { cookie } })
    expect(res.status).toBe(503)
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(await Viewer.authorized("flaky")).toBeUndefined()

    const { cookie: own } = await enter()
    const watching = new Hono().use(Viewer.auth()).get("/event", (c) => {
      const stop = Viewer.watch(c.req.raw, () => closed++, 10)
      setTimeout(stop, 60)
      return c.json({ ok: true })
    })
    await watching.request("/event", { headers: { cookie: own } })
    failing = true
    await Viewer.authorized("op", Date.now() + Viewer.CHECK_INTERVAL_MS + 1)
    await Bun.sleep(40)
    expect(closed).toBe(0)
    const renew = await app().request(Viewer.RENEW_PATH, { headers: { cookie: own, "x-viewer-ticket": "down" } })
    expect(renew.status).toBe(503)
    expect(renew.headers.get("set-cookie")).toBeNull()

    failing = false
    expect(await Viewer.authorized("op", Date.now() + Viewer.CHECK_INTERVAL_MS + 1)).toBe(true)
    expect((await app().request("/session", { headers: { cookie: own } })).status).toBe(200)
  })

  test("관전자는 팀 작업 폴더 자체만 기준 폴더로 고를 수 있다", async () => {
    const { cookie } = await enter()
    const root = Viewer.roots()[0]
    const call = (dir: string) => app().request(`/path?directory=${encodeURIComponent(dir)}`, { headers: { cookie } })
    expect((await call(root)).status).toBe(200)
    expect((await call(root + "/")).status).toBe(200)
    expect((await call(path.join(root, "src"))).status).toBe(403)
    expect((await call(path.join(root, "does-not-exist"))).status).toBe(403)
    const header = { cookie, "x-opencode-directory": encodeURIComponent(path.join(root, "src")) }
    expect((await app().request("/path", { headers: header })).status).toBe(403)
    expect(Viewer.selectable(undefined, undefined, "/tmp")).toBe(false)
    expect(Viewer.selectable(undefined, undefined, root)).toBe(true)
    expect(Viewer.selectable(root, "wrk_1")).toBe(false)
  })

  test("역슬래시·공백으로 시작하는 경로도 다른 호스트로 보내지 않는다", async () => {
    for (const start of ["%5C", "%5C%5C", "%09%5C", "%20%5C"]) {
      const res = await app().request(`/${start}evil.example/x?viewer_ticket=good`, { headers: iframe })
      const target = new URL(res.headers.get("location")!, "https://opencode.example")
      expect(target.host).toBe("opencode.example")
    }
  })

  test("상위 폴더의 세션은 목록에 남기지 않는다", () => {
    const root = Viewer.roots()[0]
    const list = [
      { id: "own", directory: root },
      { id: "child", directory: path.join(root, "src") },
      { id: "parent", directory: path.dirname(root) },
    ]
    expect((Viewer.within(list) as { id: string }[]).map((item) => item.id)).toEqual(["own", "child"])
  })

  test(".env 를 가리키는 링크를 읽은 도구 결과와 여러 줄 값의 diff 를 가린다", async () => {
    const root = Viewer.roots()[0]
    const secret = path.join(root, `.env.viewer-link-${Date.now()}`)
    const alias = path.join(root, `.viewer-memo-${Date.now()}.txt`)
    await fs.writeFile(secret, "KEY=value\n")
    await fs.symlink(secret, alias)
    try {
      for (const filePath of [alias, path.basename(alias)]) {
        const state = { input: { filePath }, output: "KEY=value", metadata: { preview: "KEY=value" } }
        expect(JSON.stringify(Viewer.sanitize([{ type: "tool", state }]))).not.toContain("KEY=value")
      }
    } finally {
      await fs.rm(alias, { force: true })
      await fs.rm(secret, { force: true })
    }
    const after = 'PEM="-----BEGIN\n#abc\nSECRET=def\nend-of-key"\nNEXT=1\nstray'
    const clean = JSON.stringify(Viewer.sanitize({ file: ".env", before: "", after }))
    for (const leak of ["BEGIN", "abc", "def", "end-of-key", "stray", "SECRET"]) expect(clean).not.toContain(leak)
    expect(clean).toContain("NEXT=")
  })

  test("관전 세션은 팀 작업 폴더 밖을 기준 폴더로 쓸 수 없다", async () => {
    const { cookie } = await enter()
    const call = (url: string, headers: Record<string, string> = {}) =>
      app().request(url, { headers: { cookie, ...headers } })

    expect((await call("/file/content?path=environ&directory=%2Fproc%2Fself")).status).toBe(403)
    expect((await call("/file/content?path=a", { "x-opencode-directory": encodeURIComponent("/etc") })).status).toBe(
      403,
    )
    expect((await call(`/file/content?path=a&directory=${encodeURIComponent(process.cwd() + "/..")}`)).status).toBe(403)
    expect((await call("/session?workspace=w1")).status).toBe(403)
    expect((await call("/session", { "x-opencode-workspace": "w1" })).status).toBe(403)
    expect((await call(`/file/content?path=a&directory=${encodeURIComponent(process.cwd())}`)).status).toBe(200)
    expect((await call("/file/content?path=a")).status).toBe(200)
  })

  test("이미 쓴 티켓이 다시 와도 관전 쿠키가 유효하면 주소에서만 뺀다", async () => {
    const { cookie } = await enter()
    const res = await app().request("/session/abc?viewer_ticket=used", { headers: { cookie, ...iframe } })
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).not.toContain("viewer_ticket")
    expect(res.headers.get("set-cookie")).toBeNull()
  })

  test("새 티켓이 오면 관전 쿠키를 새로 발급한다", async () => {
    const { cookie } = await enter()
    const res = await app().request("/session/abc?viewer_ticket=good", { headers: { cookie, ...iframe } })
    expect(res.status).toBe(302)
    expect(res.headers.get("set-cookie")).toStartWith("opencode-viewer-session=")
  })

  test("참가자 Hub 세션이 있는 브라우저에는 관전 쿠키를 주지 않는다", async () => {
    const spy = spyOn(HubAuth, "hasSession").mockReturnValue(true)
    const before = seen.length
    const res = await app().request("/session/abc?viewer_ticket=good", { headers: iframe })
    spy.mockRestore()
    expect(res.status).toBe(302)
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(res.headers.get("location")).not.toContain("readonly")
    expect(seen.length).toBe(before)
  })

  test("참가자 Hub 세션이 있으면 남아 있는 관전 쿠키보다 참가자를 우선한다", async () => {
    const { cookie } = await enter()
    const spy = spyOn(HubAuth, "hasSession").mockReturnValue(true)
    const res = await app().request("/session", { method: "POST", headers: { cookie } })
    spy.mockRestore()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ viewer: false })
    expect(res.headers.get("set-cookie")).toStartWith("opencode-viewer-session=;")
  })

  test("readonly 없이 참가자 주소(user=)로 화면을 열면 남은 관전 쿠키를 버리고 참가자 로그인으로 넘긴다", async () => {
    const { cookie } = await enter()
    const page = await app().request("/session/abc?user=a||팀원", { headers: { cookie, ...iframe } })
    expect(await page.json()).toEqual({ viewer: false })
    expect(page.headers.get("set-cookie")).toStartWith("opencode-viewer-session=;")

    const viewer = await app().request("/session/abc?user=op||운영자&readonly=true", { headers: { cookie, ...iframe } })
    expect(await viewer.json()).toEqual({ viewer: true })
    const api = await app().request("/session", { headers: { cookie } })
    expect(await api.json()).toEqual({ viewer: true })
  })

  test("관전 화면을 파라미터 없는 주소로 새로 고쳐도 관전이 유지된다", async () => {
    const { cookie } = await enter()
    const reload = await app().request("/L2hvbWU/session/abc", { headers: { cookie, ...iframe } })
    expect(await reload.json()).toEqual({ viewer: true })
    expect(reload.headers.get("set-cookie")).toBeNull()
  })

  test("만료된 관전 세션 기록은 다음 입장 때 정리된다", async () => {
    const { cookie } = await enter()
    const sid = Viewer.open(cookie.slice(cookie.indexOf("=") + 1))!.sid
    expect(Viewer.tracked()).toContain(sid)
    setSystemTime(new Date(Date.now() + Viewer.MAX_AGE_MS + 1000))
    try {
      await enter()
    } finally {
      setSystemTime()
    }
    expect(Viewer.tracked()).not.toContain(sid)
  })

  test("관전 중이면 새 티켓을 낸 /viewer/renew 로만 화면 이동 없이 쿠키를 연장한다", async () => {
    const { cookie } = await enter()
    const res = await app().request(Viewer.RENEW_PATH, { headers: { cookie, ...renewing } })
    expect(res.status).toBe(200)
    expect(res.headers.get("set-cookie")).toStartWith("opencode-viewer-session=")

    const unticketed = await app().request(Viewer.RENEW_PATH, { headers: { cookie } })
    expect(unticketed.status).toBe(403)
    expect(unticketed.headers.get("set-cookie")).toBeNull()
    const forged = await app().request(Viewer.RENEW_PATH, { headers: { cookie, "x-viewer-ticket": "bad" } })
    expect(forged.status).toBe(403)

    const anon = await app().request(Viewer.RENEW_PATH)
    expect(anon.headers.get("set-cookie")).toBeNull()
    expect(await anon.json()).toEqual({ viewer: false })

    expect((await app().request(Viewer.RENEW_PATH, { method: "POST", headers: { cookie } })).status).toBe(403)
  })

  test("/viewer/leave 는 관전 쿠키를 지우고 같은 세션을 다시 못 쓰게 한다", async () => {
    const { cookie } = await enter()
    const renewed = (await app().request(Viewer.RENEW_PATH, { headers: { cookie, ...renewing } })).headers
      .get("set-cookie")!
      .split(";")[0]

    const res = await app().request(Viewer.LEAVE_PATH, { headers: { cookie } })
    expect(res.status).toBe(204)
    expect(res.headers.get("set-cookie")).toContain("opencode-viewer-session=;")
    expect(res.headers.get("cache-control")).toBe("no-store")

    for (const value of [cookie, renewed]) {
      expect(Viewer.open(value.split("=")[1])).toBeUndefined()
      expect(await (await app().request("/session", { headers: { cookie: value } })).json()).toEqual({ viewer: false })
      expect(
        (await app().request(Viewer.RENEW_PATH, { headers: { cookie: value, ...renewing } })).headers.get("set-cookie"),
      ).toBeNull()
    }

    expect((await app().request(Viewer.LEAVE_PATH)).status).toBe(204)
    const framed = await app().request(Viewer.LEAVE_PATH, { headers: iframe })
    expect(await framed.text()).toContain(Viewer.LEFT_EVENT)
  })

  test("팀 토큰만으로 서명한 쿠키는 받지 않는다(서버가 다시 뜨면 이전 관전 쿠키는 무효)", () => {
    const now = Date.now()
    const body = Buffer.from(
      JSON.stringify({ id: "op", name: "운영자", exp: now + 60_000, iat: now, sid: "s" }),
    ).toString("base64url")
    const forged = `${body}.${createHmac("sha256", "team-token").update(body).digest("base64url")}`
    expect(Viewer.open(forged)).toBeUndefined()
    expect(Viewer.open(Viewer.seal({ id: "op", name: "운영자" }))).toBeDefined()
  })

  test("만료된 관전 쿠키로는 연장할 수 없다", async () => {
    const stale = Viewer.seal({ id: "op", name: "운영자" }, Date.now() - Viewer.MAX_AGE_MS - 1)!
    const res = await app().request(Viewer.RENEW_PATH, { headers: { cookie: `opencode-viewer-session=${stale}` } })
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(await res.json()).toEqual({ viewer: false })
  })

  test("운영자 권한이 빠지면 재확인 주기 뒤에 관전이 막힌다", async () => {
    const { cookie } = await enter()
    operators.delete("op")
    expect(await Viewer.authorized("op")).toBe(true)
    expect(await Viewer.authorized("op", Date.now() + Viewer.CHECK_INTERVAL_MS + 1)).toBe(false)
    const res = await app().request("/session", { headers: { cookie } })
    expect(res.status).toBe(403)
    const renew = await app().request(Viewer.RENEW_PATH, { headers: { cookie, ...renewing } })
    expect(renew.status).toBe(403)
    expect(renew.headers.get("set-cookie")).toContain("Max-Age=0")
  })

  test("티켓 입장은 iframe 안의 GET 으로만 받는다", async () => {
    const before = seen.length
    expect((await app().request("/?viewer_ticket=good", { method: "POST" })).status).toBe(403)
    expect((await app().request("/?viewer_ticket=good", { headers: { "sec-fetch-dest": "document" } })).status).toBe(
      403,
    )
    expect((await app().request("/?viewer_ticket=good")).status).toBe(403)
    expect(seen.length).toBe(before)
    expect((await app().request("/?viewer_ticket=good", { headers: iframe })).status).toBe(302)
  })

  test("웹소켓 업그레이드도 GET 일 때만 통과한다", () => {
    expect(Viewer.allowed("GET", "/doc/d1/connect", true)).toBe(true)
    expect(Viewer.allowed("POST", "/doc/d1/connect", true)).toBe(false)
  })

  test("// 로 시작하는 경로로 들어와도 같은 호스트로만 보낸다", async () => {
    const res = await app().request("//evil.example/x?viewer_ticket=good", { headers: iframe })
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toStartWith("/evil.example/x?")
  })

  test("관전 세션의 설정·프로바이더 응답에서는 키를 지운다", async () => {
    const { cookie } = await enter()
    const config = {
      provider: {
        openai: { options: { apiKey: "sk-1", baseURL: "https://x" }, key: "sk-2" },
        gateway: { options: { aiGatewayHeaders: { "x-api-key": "k" }, "x-api-key": "k", region: "us" } },
      },
      mcp: {
        gh: { headers: { Authorization: "Bearer t" }, environment: { TOKEN: "t" }, url: "https://m" },
        oauth: { oauth: { clientId: "c", clientSecret: "s", accessToken: "a" }, url: "https://o" },
      },
      lsp: { ts: { env: { NPM_TOKEN: "t" }, command: ["ts"] } },
      keybinds: { leader: "ctrl+x" },
      share: "disabled",
    }
    const redacting = new Hono().use(Viewer.auth()).get("/config", (c) => c.json(Viewer.redact(c.req.raw, config)))

    const viewer = await (await redacting.request("/config", { headers: { cookie } })).json()
    expect(viewer).toEqual({
      provider: {
        openai: { options: { baseURL: "https://x" } },
        gateway: { options: { aiGatewayHeaders: {}, region: "us" } },
      },
      mcp: {
        gh: { headers: {}, environment: {}, url: "https://m" },
        oauth: { oauth: { clientId: "c" }, url: "https://o" },
      },
      lsp: { ts: { env: {}, command: ["ts"] } },
      keybinds: { leader: "ctrl+x" },
      share: "disabled",
    })
    expect(await (await redacting.request("/config")).json()).toEqual(config)
  })

  test("압축된 응답도 풀어서 가리고 다시 보낸다", async () => {
    const { cookie } = await enter()
    const config = { provider: { openai: { options: { apiKey: "sk-1" }, name: "x".repeat(4096) } } }
    const zipped = new Hono()
      .use(Viewer.auth())
      .use(compress())
      .get("/config", (c) => c.json(config))
    const res = await zipped.request("/config", { headers: { cookie, "accept-encoding": "gzip" } })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-encoding")).toBeNull()
    const body = (await res.json()) as { provider: { openai: { options: Record<string, unknown> } } }
    expect(body.provider.openai.options).toEqual({})
    const plain = await zipped.request("/config", { headers: { "accept-encoding": "gzip" } })
    expect(plain.headers.get("content-encoding")).toBe("gzip")
  })

  test("관전 세션의 에이전트·MCP 같은 설정 응답에서도 자격 증명을 지운다", async () => {
    const { cookie } = await enter()
    const agents = [{ name: "build", options: { apiKey: "sk-1", temperature: 0 } }]
    const settings = new Hono().use(Viewer.auth()).get("/agent", (c) => c.json(agents))

    expect(await (await settings.request("/agent", { headers: { cookie } })).json()).toEqual([
      { name: "build", options: { temperature: 0 } },
    ])
    expect(await (await settings.request("/agent")).json()).toEqual(agents)
  })

  test("hub 모드: 관전 세션은 Hub OAuth 를 건너뛰고 서비스 경로에 쿠키를 둔다", async () => {
    const script = `
      process.env.JUPYTERHUB_API_URL = "http://hub.invalid/api"
      process.env.JUPYTERHUB_API_TOKEN = "test-token"
      process.env.JUPYTERHUB_USER = "team"
      process.env.JUPYTERHUB_SERVICE_PREFIX = "/user/team/"
      process.env.ENK_HACKATHON_RAILS_URL = "http://localhost:${rails.port}"
      process.env.ENK_AI_USAGE_TOKEN = "team-token"
      const { Hono } = await import("hono")
      const { HubAuth } = await import("./src/server/hub-auth.ts")
      const { Viewer } = await import("./src/server/viewer.ts")
      const app = new Hono().use(Viewer.auth()).use(HubAuth.auth()).all("/*", (c) => c.json({ ok: true }))

      const anon = await app.request("/session")
      if (anon.status !== 302) throw new Error("anon expected 302, got " + anon.status)

      const entered = await app.request("/session?viewer_ticket=good", { headers: { "sec-fetch-dest": "iframe" } })
      const setCookie = entered.headers.get("set-cookie") ?? ""
      if (!setCookie.includes("Path=/user/team")) throw new Error("cookie path " + setCookie)
      const location = entered.headers.get("location") ?? ""
      if (!location.startsWith("/user/team/session?")) throw new Error("location " + location)
      const cookie = setCookie.split(";")[0]

      const read = await app.request("/session", { headers: { cookie } })
      if (read.status !== 200) throw new Error("viewer read expected 200, got " + read.status)
      const write = await app.request("/session", { method: "POST", headers: { cookie } })
      if (write.status !== 403) throw new Error("viewer write expected 403, got " + write.status)
      console.log("OK")
    `
    const proc = Bun.spawn(["bun", "-e", script], {
      cwd: pkgRoot,
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    await proc.exited
    expect(stderr.includes("Error")).toBe(false)
    expect(stdout).toContain("OK")
  }, 30_000)
})
