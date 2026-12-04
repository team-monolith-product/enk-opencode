import { afterEach, describe, expect, mock, test } from "bun:test"
import { entryDirectory, outsideViewer, parentOrigin, renewViewer, VIEWER_RENEW_MS, viewerDenied } from "./viewer-renew"

const original = globalThis.fetch

afterEach(() => {
  globalThis.fetch = original
})

describe("renewViewer", () => {
  test("같은 출처의 viewer/renew 를 쿠키와 함께 부른다", async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return new Response("{}")
    }) as unknown as typeof fetch

    await renewViewer("https://opencode.example/user/team/")

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe("https://opencode.example/user/team/viewer/renew")
    expect(calls[0].init?.credentials).toBe("same-origin")
    expect(calls[0].init?.redirect).toBe("manual")
  })

  test("쿠키가 만료돼 리다이렉트되면 false 를 돌려준다", async () => {
    globalThis.fetch = mock(async () => new Response(null, { status: 302 })) as unknown as typeof fetch
    expect(await renewViewer("https://opencode.example/user/team/")).toBe(false)
  })

  test("실패해도 던지지 않는다", async () => {
    globalThis.fetch = mock(async () => {
      throw new Error("offline")
    }) as unknown as typeof fetch

    expect(await renewViewer("https://opencode.example/user/team/")).toBeUndefined()
  })

  test("쿠키 수명(30분)보다 짧은 주기로 연장한다", () => {
    expect(VIEWER_RENEW_MS).toBeLessThan(30 * 60 * 1000)
  })
})

describe("parentOrigin", () => {
  test("부모 창 출처를 ancestorOrigins 에서 먼저 찾는다", () => {
    expect(parentOrigin(["https://dev.jitda.io"], "https://other.example/x")).toBe("https://dev.jitda.io")
  })

  test("ancestorOrigins 가 없으면 referrer 의 출처를 쓴다", () => {
    expect(parentOrigin(undefined, "https://dev.jitda.io/hackathons/1/operator")).toBe("https://dev.jitda.io")
  })

  test("알 수 없으면 undefined 라 알림을 보내지 않는다", () => {
    expect(parentOrigin(undefined, "")).toBeUndefined()
    expect(parentOrigin([], "not a url")).toBeUndefined()
  })
})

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
