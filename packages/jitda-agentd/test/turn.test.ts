import { afterAll, beforeAll, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startFakeLlm } from "./fake-llm"

const home = mkdtempSync(join(tmpdir(), "agentd-home-"))
const work = mkdtempSync(join(tmpdir(), "agentd-work-"))
const llm = startFakeLlm()
process.env.JITDA_HOME = home
process.env.JITDA_LLM_BASE_URL = `http://localhost:${llm.port}/v1`
process.env.JITDA_LLM_API = "openai-completions"
process.env.JITDA_LLM_KEY = "test"
process.env.JITDA_LLM_REASONING = "false"

const { serve } = await import("../src/server")
const server = serve("127.0.0.1", 0)
const base = `http://127.0.0.1:${server.port}`
const q = `?directory=${encodeURIComponent(work)}`

afterAll(() => {
  server.stop(true)
  llm.stop(true)
})

async function collect(until: (event: any) => boolean) {
  const res = await fetch(`${base}/global/event`)
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  const events: any[] = []
  let buffer = ""
  const done = (async () => {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value)
      const chunks = buffer.split("\n\n")
      buffer = chunks.pop() ?? ""
      for (const item of chunks) {
        if (!item.startsWith("data: ")) continue
        const event = JSON.parse(item.slice(6))
        events.push(event)
        if (until(event)) {
          await reader.cancel()
          return
        }
      }
    }
  })()
  return { events, done }
}

test("one prompt runs pi tools and reports opencode events", async () => {
  const session = await fetch(`${base}/session${q}`, { method: "POST", body: "{}" }).then((r) => r.json())
  expect(session.id.startsWith("ses_")).toBe(true)

  const stream = await collect((event) => event.payload.type === "session.idle")
  const res = await fetch(`${base}/session/${session.id}/prompt_async${q}`, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "hello.txt 만들어줘" }] }),
  })
  expect(res.status).toBe(204)
  await stream.done

  expect(readFileSync(join(work, "hello.txt"), "utf8")).toBe("hi\n")
  const types = new Set(stream.events.map((event) => event.payload.type))
  for (const type of [
    "message.updated",
    "message.part.updated",
    "message.part.delta",
    "session.status",
    "session.idle",
    "session.diff",
  ]) {
    expect(types.has(type)).toBe(true)
  }

  const messages = await fetch(`${base}/session/${session.id}/message${q}`).then((r) => r.json())
  expect(messages.map((m: any) => m.info.role)).toEqual(["user", "assistant", "assistant", "assistant"])
  const tools = messages.flatMap((m: any) => m.parts).filter((p: any) => p.type === "tool")
  expect(tools.map((p: any) => [p.tool, p.state.status])).toEqual([
    ["write", "completed"],
    ["bash", "completed"],
  ])
  expect(tools[0].state.input.filePath).toBe(join(work, "hello.txt"))
  expect(tools[0].state.metadata.filediff.additions).toBe(1)
  expect(tools[1].state.metadata.output).toContain("hello.txt")
  const last = messages[messages.length - 1]
  expect(last.parts.find((p: any) => p.type === "text").text).toContain("확인했어요")
  expect(last.info.tokens.input).toBe(100)

  const diff = await fetch(`${base}/session/${session.id}/diff${q}`).then((r) => r.json())
  expect(diff[0].file).toBe(join(work, "hello.txt"))

  const list = await fetch(`${base}/session${q}`).then((r) => r.json())
  expect(list[0].title).toBe("hello.txt 만들어줘")
  expect(existsSync(join(home, "sessions", `${session.id}.json`))).toBe(true)
}, 30_000)
