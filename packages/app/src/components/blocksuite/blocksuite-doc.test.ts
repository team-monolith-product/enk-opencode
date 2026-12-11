import { ColorScheme } from "@blocksuite/affine-model"
import { DocCollection } from "@blocksuite/store"
import { afterEach, describe, expect, test } from "bun:test"
import { parseKeybind } from "@/context/command"
import { createPage } from "./blocksuite-doc"
import { MSG_DOC, pack } from "./doc-sync-protocol"
import { scheme } from "./theme"

type Page = Awaited<ReturnType<typeof createPage>>

const pages: Page[] = []

afterEach(async () => {
  await Promise.all(pages.splice(0).map((page) => page.dispose()))
})

async function page(input: Parameters<typeof createPage>[0]) {
  const next = await createPage(input)
  pages.push(next)
  return next
}

describe("createPage plain props", () => {
  test("applies plain theme on attach", async () => {
    const host = document.createElement("div")
    document.body.append(host)
    const next = await page({ theme: "dark" })
    await next.attach(host)
    const { ThemeProvider } = await import("@blocksuite/blocks")
    expect(next.editor.std.get(ThemeProvider).app$.value).toBe(scheme("dark"))
    expect(next.editor.std.get(ThemeProvider).app$.value).toBe(ColorScheme.Dark)
    host.remove()
  })

  test("leaves the linked doc widget without a typing trigger", async () => {
    const host = document.createElement("div")
    document.body.append(host)
    const next = await page({ theme: "light" })
    await next.attach(host)
    const widget = next.editor.querySelector("affine-linked-doc-widget") as { config: { triggerKeys: string[] } } | null
    expect(widget).not.toBeNull()
    expect(widget?.config.triggerKeys).not.toContain("@")
    host.remove()
  })

  test("calls onSubmit on matching keydown", async () => {
    const host = document.createElement("div")
    document.body.append(host)
    let sent = 0
    const next = await page({ theme: "light", onSubmit: () => sent++ })
    await next.attach(host)
    next.editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    expect(sent).toBe(1)
    host.remove()
  })

  test("skips onSubmit while composing", async () => {
    const host = document.createElement("div")
    document.body.append(host)
    let sent = 0
    const next = await page({ theme: "light", onSubmit: () => sent++ })
    await next.attach(host)
    next.editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }),
    )
    expect(sent).toBe(0)
    host.remove()
  })

  test("skips onSubmit on shift+enter default bind", async () => {
    const host = document.createElement("div")
    document.body.append(host)
    let sent = 0
    const next = await page({ theme: "light", onSubmit: () => sent++ })
    await next.attach(host)
    next.editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }),
    )
    expect(sent).toBe(0)
    host.remove()
  })

  test("uses custom submitKey plain string", async () => {
    const host = document.createElement("div")
    document.body.append(host)
    let sent = 0
    const next = await page({ theme: "light", onSubmit: () => sent++, submitKey: "mod+enter" })
    await next.attach(host)
    const kb = parseKeybind("mod+enter")[0]!
    next.editor.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: kb.ctrl,
        metaKey: kb.meta,
        shiftKey: kb.shift,
        altKey: kb.alt,
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(sent).toBe(1)
    next.editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    expect(sent).toBe(1)
    host.remove()
  })
})

describe("createPage readonly viewer", () => {
  test("shows what the team writes even when it opened the doc while still empty", async () => {
    const original = globalThis.WebSocket
    const sockets: EventTarget[] = []
    class Socket extends EventTarget {
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = 1
      constructor() {
        super()
        sockets.push(this)
        queueMicrotask(() => this.dispatchEvent(new Event("open")))
      }
      send() {}
      close() {}
    }
    globalThis.WebSocket = Socket as unknown as typeof WebSocket
    const host = document.createElement("div")
    document.body.append(host)
    try {
      const viewer = await page({
        theme: "light",
        readonly: true,
        sync: {
          docID: "doc_test",
          baseUrl: "http://localhost",
          directory: "/tmp",
          actorID: "act_viewer",
          color: "#000000",
          client: { doc: { sync: { pull: async () => ({ data: null }), push: async () => ({}) } } } as never,
        },
      })
      await viewer.attach(host)
      expect(viewer.editor.doc.root).toBeNull()
      expect(viewer.editor.doc.readonly).toBe(true)

      const member = await page({ theme: "light" })
      const paragraph = member.editor.doc.getBlockById("prompt-paragraph")!
      paragraph.text!.insert("팀이 쓴 글", 0)
      const update = DocCollection.Y.encodeStateAsUpdate(member.editor.doc.spaceDoc)
      const message = Object.assign(new Event("message"), { data: pack(MSG_DOC, "page", update).slice().buffer })
      sockets.forEach((socket) => socket.dispatchEvent(message))

      expect(viewer.editor.doc.root).not.toBeNull()
      expect(viewer.plain()).toContain("팀이 쓴 글")
      expect(viewer.editor.doc.readonly).toBe(true)
    } finally {
      globalThis.WebSocket = original
      host.remove()
    }
  })
})

describe("createPage attachment budget", () => {
  const bytes = "the-same-ten"

  test("counts one asset per file, not per block", async () => {
    const host = document.createElement("div")
    document.body.append(host)
    const next = await page({ theme: "light", init: true })
    await next.attach(host)

    // Same content under two names: one content-addressed asset, two blocks.
    expect(await next.addFile(new File([bytes], "a.png", { type: "image/png" }))).toBe(true)
    expect(await next.addFile(new File([bytes], "copy.png", { type: "image/png" }))).toBe(true)
    expect(await next.addFile(new File(["other"], "b.png", { type: "image/png" }))).toBe(true)

    const usage = next.assets()
    expect(usage.count).toBe(2)
    expect(usage.keys).toHaveLength(2)
    expect(usage.bytes).toBe(bytes.length + "other".length)
    host.remove()
  })
})
