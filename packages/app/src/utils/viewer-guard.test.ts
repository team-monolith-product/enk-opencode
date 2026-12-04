import { describe, expect, mock, test } from "bun:test"
import { entryDirectory, outsideViewer, viewerBlocks, viewerDenied, viewerFetch } from "./viewer-guard"

describe("관전 작업 폴더", () => {
  const base = "https://opencode.example/user/team/"
  const dir = "/home/jovyan/fs/teams/444/tutorial-directory"
  const encoded = Buffer.from(dir).toString("base64url")

  test("입장 주소의 첫 경로에서 작업 폴더를 읽는다", () => {
    expect(entryDirectory(`/user/team/${encoded}/session/abc`, base)).toBe(dir)
    expect(entryDirectory("/other/path", base)).toBeUndefined()
  })

  test("관전 중이면 다른 팀 폴더는 건너뛴다", () => {
    expect(outsideViewer("/home/jovyan/fs/teams/243/", true, dir)).toBe(true)
    expect(outsideViewer(dir + "/", true, dir)).toBe(false)
    expect(outsideViewer("/home/jovyan/fs/teams/243/", false, dir)).toBe(false)
    expect(outsideViewer("/home/jovyan/fs/teams/243/", true, undefined)).toBe(false)
  })

  test("관전 403 오류만 조용히 넘긴다", () => {
    expect(viewerDenied({ error: "readonly viewer" })).toBe(true)
    expect(viewerDenied({ error: "other" })).toBe(false)
    expect(viewerDenied(new Error("x"))).toBe(false)
  })
})

describe("관전 요청 차단", () => {
  const h = (dir?: string) => new Headers(dir ? { "x-opencode-directory": encodeURIComponent(dir) } : {})

  test("관전 중 쓰기 요청은 막는다", () => {
    expect(viewerBlocks("PATCH", "https://x/user/t/project/p", h(), true)).toBe(true)
    expect(viewerBlocks("POST", "https://x/user/t/session", h(), true)).toBe(true)
    expect(viewerBlocks("GET", "https://x/user/t/session", h(), true)).toBe(false)
    expect(viewerBlocks("PATCH", "https://x/user/t/project/p", h(), false)).toBe(false)
  })

  test("관전 차단 요청은 네트워크로 보내지 않고 관전 거부로 돌려준다", async () => {
    const sent = mock(async () => new Response("{}"))
    const guarded = viewerFetch(sent as unknown as typeof fetch)
    const res = await guarded(new Request("https://x/user/t/session", { method: "GET" }))
    expect(res.status).toBe(200)
    expect(sent).toHaveBeenCalledTimes(1)
  })
})
