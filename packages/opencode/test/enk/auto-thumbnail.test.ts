import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { AutoThumbnail } from "../../src/enk/auto-thumbnail"

const ENV_KEYS = ["ENK_HACKATHON_RAILS_URL", "ENK_AI_USAGE_TOKEN", "ENK_PROJECT_DIRECTORY"]
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))

type Received = { method: string; path: string; auth: string | null; phase: unknown; type?: string; size?: number }
let received: Received[] = []
let status = 204
let server: ReturnType<typeof Bun.serve>

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const form = await req.formData()
      const image = form.get("image")
      received.push({
        method: req.method,
        path: new URL(req.url).pathname,
        auth: req.headers.get("authorization"),
        phase: form.get("phase"),
        type: image instanceof Blob ? image.type : undefined,
        size: image instanceof Blob ? image.size : undefined,
      })
      return new Response(null, { status })
    },
  })
})

afterAll(() => server.stop(true))

beforeEach(() => {
  received = []
  status = 204
  process.env["ENK_HACKATHON_RAILS_URL"] = `http://localhost:${server.port}/`
  process.env["ENK_AI_USAGE_TOKEN"] = "team-token"
  process.env["ENK_PROJECT_DIRECTORY"] = "/home/jovyan/fs/teams/1/project-directory"
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
})

const jpeg = Buffer.from("jpeg-bytes").toString("base64")

describe("AutoThumbnail", () => {
  test("uploads the main event screenshot with the team token", async () => {
    const result = await AutoThumbnail.upload({
      directory: "/home/jovyan/fs/teams/1/project-directory",
      type: "image/jpeg",
      data: jpeg,
    })

    expect(result).toBe("uploaded")
    expect(received).toEqual([
      {
        method: "PUT",
        path: "/api/v1/opencode/auto_thumbnail",
        auth: "token team-token",
        phase: "main_event",
        type: "image/jpeg",
        size: 10,
      },
    ])
  })

  test("sends the tutorial phase from the tutorial directory", async () => {
    await AutoThumbnail.upload({
      directory: "/home/jovyan/fs/teams/1/tutorial-directory/app",
      type: "image/jpeg",
      data: jpeg,
    })

    expect(received[0]?.phase).toBe("tutorial")
  })

  test("is unavailable without rails", async () => {
    delete process.env["ENK_HACKATHON_RAILS_URL"]

    expect(await AutoThumbnail.upload({ directory: "/x", type: "image/jpeg", data: jpeg })).toBe("unavailable")
    expect(received).toEqual([])
  })

  test("is unavailable when rails refuses a non-team token", async () => {
    status = 403

    expect(await AutoThumbnail.upload({ directory: "/x", type: "image/jpeg", data: jpeg })).toBe("unavailable")
  })

  test("throws when rails fails", async () => {
    status = 500

    await expect(AutoThumbnail.upload({ directory: "/x", type: "image/jpeg", data: jpeg })).rejects.toThrow("500")
  })

  test("rejects unsupported types and oversized images before calling rails", async () => {
    await expect(AutoThumbnail.upload({ directory: "/x", type: "image/svg+xml", data: jpeg })).rejects.toBeInstanceOf(
      AutoThumbnail.Invalid,
    )
    const big = Buffer.alloc(AutoThumbnail.MAX_BYTES + 1).toString("base64")
    await expect(AutoThumbnail.upload({ directory: "/x", type: "image/jpeg", data: big })).rejects.toBeInstanceOf(
      AutoThumbnail.Invalid,
    )
    expect(received).toEqual([])
  })
})
