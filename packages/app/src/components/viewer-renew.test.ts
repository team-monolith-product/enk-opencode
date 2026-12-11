import { afterEach, describe, expect, mock, test } from "bun:test"
import { parentOrigin, renewViewer, ticketFrom, VIEWER_TICKET } from "./viewer-renew"

const original = globalThis.fetch

afterEach(() => {
  globalThis.fetch = original
})

describe("renewViewer", () => {
  test("같은 출처의 viewer/renew 를 쿠키와 새 티켓을 실어 부른다", async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return new Response("{}")
    }) as unknown as typeof fetch

    await renewViewer("t1", "https://opencode.example/user/team/")

    expect(calls).toHaveLength(1)
    expect(new Headers(calls[0].init?.headers).get("x-viewer-ticket")).toBe("t1")
    expect(calls[0].url).toBe("https://opencode.example/user/team/viewer/renew")
    expect(calls[0].init?.credentials).toBe("same-origin")
    expect(calls[0].init?.redirect).toBe("manual")
  })

  test("쿠키가 만료돼 리다이렉트되면 false 를 돌려준다", async () => {
    globalThis.fetch = mock(async () => new Response(null, { status: 302 })) as unknown as typeof fetch
    expect(await renewViewer("t", "https://opencode.example/user/team/")).toBe(false)
  })

  test("서버 일시 오류(503)는 만료로 보지 않는다", async () => {
    globalThis.fetch = mock(async () => new Response(null, { status: 503 })) as unknown as typeof fetch
    expect(await renewViewer("t", "https://opencode.example/user/team/")).toBeUndefined()
  })

  test("실패해도 던지지 않는다", async () => {
    globalThis.fetch = mock(async () => {
      throw new Error("offline")
    }) as unknown as typeof fetch

    expect(await renewViewer("t", "https://opencode.example/user/team/")).toBeUndefined()
  })
})

describe("ticketFrom", () => {
  const parent = {}
  const event = (data: unknown, origin = "https://dev.jitda.io", source: unknown = parent) =>
    ({ data, origin, source }) as unknown as MessageEvent

  test("부모 창이 보낸 티켓만 받는다", () => {
    expect(ticketFrom(event({ type: VIEWER_TICKET, ticket: "t" }), "https://dev.jitda.io", parent)).toBe("t")
  })

  test("출처·보낸 창·형식이 다르면 버린다", () => {
    expect(
      ticketFrom(event({ type: VIEWER_TICKET, ticket: "t" }, "https://evil.example"), "https://dev.jitda.io", parent),
    ).toBeUndefined()
    expect(
      ticketFrom(event({ type: VIEWER_TICKET, ticket: "t" }, undefined, {}), "https://dev.jitda.io", parent),
    ).toBeUndefined()
    expect(ticketFrom(event({ type: "other", ticket: "t" }), "https://dev.jitda.io", parent)).toBeUndefined()
    expect(ticketFrom(event({ type: VIEWER_TICKET, ticket: 1 }), "https://dev.jitda.io", parent)).toBeUndefined()
    expect(ticketFrom(event({ type: VIEWER_TICKET, ticket: "t" }), undefined, parent)).toBeUndefined()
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
