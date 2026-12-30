import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { AutoThumbnailBoot } from "../../src/enk/auto-thumbnail-boot"

const ENV_KEYS = ["ENK_HACKATHON_RAILS_URL", "ENK_AI_USAGE_TOKEN", "ENK_PROJECT_DIRECTORY"]
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))

let missing: string[] = []
let status = 200
let uploads: unknown[] = []
let visited: string[] = []
let server: ReturnType<typeof Bun.serve>

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "GET") return Response.json({ missing_phases: missing }, { status })
      uploads.push((await req.formData()).get("phase"))
      return new Response(null, { status: 204 })
    },
  })
})

afterAll(() => server.stop(true))

beforeEach(() => {
  missing = []
  status = 200
  uploads = []
  visited = []
  process.env["ENK_HACKATHON_RAILS_URL"] = `http://localhost:${server.port}`
  process.env["ENK_AI_USAGE_TOKEN"] = "team-token"
  process.env["ENK_PROJECT_DIRECTORY"] = "/home/jovyan/fs/teams/1/project-directory"
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
})

const deps = (over: Partial<AutoThumbnailBoot.Deps> = {}): AutoThumbnailBoot.Deps => ({
  ready: async () => true,
  roomy: async () => true,
  shoot: async (url) => {
    visited.push(url)
    return Buffer.from("jpeg").toString("base64")
  },
  ...over,
})

describe("AutoThumbnailBoot", () => {
  test("captures each missing phase from its own port", async () => {
    missing = ["main_event", "tutorial"]
    await AutoThumbnailBoot.run(deps())

    expect(visited).toEqual(["http://localhost:3000", "http://localhost:3001"])
    expect(uploads).toEqual(["main_event", "tutorial"])
  })

  test("does not start a browser when nothing is missing", async () => {
    await AutoThumbnailBoot.run(deps())
    expect(visited).toEqual([])
  })

  test("does nothing against a rails without the endpoint or without rails", async () => {
    missing = ["main_event"]
    status = 404
    await AutoThumbnailBoot.run(deps())
    delete process.env["ENK_HACKATHON_RAILS_URL"]
    await AutoThumbnailBoot.run(deps())
    expect(visited).toEqual([])
  })

  test("skips apps that never come up or stay blank", async () => {
    missing = ["main_event"]
    await AutoThumbnailBoot.run(deps({ ready: async () => false }))
    expect(visited).toEqual([])
    await AutoThumbnailBoot.run(deps({ shoot: async () => undefined }))
    expect(uploads).toEqual([])
  })

  test("never starts a browser when the server is short on memory", async () => {
    missing = ["main_event"]
    await AutoThumbnailBoot.run(deps({ roomy: async () => false }))
    expect(visited).toEqual([])
  })

  test("counts reclaimable file cache as free memory", () => {
    const stat = "anon 900\ninactive_file 300\n"
    expect(AutoThumbnailBoot.headroom({ max: "2000\n", current: "1500\n", stat })).toBe(800)
    expect(AutoThumbnailBoot.headroom({ max: "max\n", current: "1500\n", stat })).toBeUndefined()
    expect(AutoThumbnailBoot.headroom({ max: "", current: "", stat: "" })).toBeUndefined()
  })

  test("keeps going when one phase fails", async () => {
    missing = ["main_event", "tutorial"]
    await AutoThumbnailBoot.run(
      deps({
        shoot: async (url) => {
          if (url.endsWith("3000")) throw new Error("chrome crashed")
          return Buffer.from("jpeg").toString("base64")
        },
      }),
    )
    expect(uploads).toEqual(["tutorial"])
  })

  const samples = (values: string[]) => {
    let reads = 0
    const read = async () => values[Math.min(reads++, values.length - 1)]!
    return { read, reads: () => reads }
  }
  const instant = async () => {}

  test("waits for late data instead of the loading screen", async () => {
    const app = samples(["6/0/0/0", "6/0/0/0", "6/0/0/0", "900/4/1/0", "900/4/4/0"])
    expect(await AutoThumbnailBoot.settle(app.read, instant)).toBe(true)
    expect(app.reads()).toBe(9)
  })

  test("captures an app that never stops moving once the limit is reached", async () => {
    let n = 0
    expect(await AutoThumbnailBoot.settle(async () => `${++n}/0/0/0`, instant)).toBe(true)
    expect(n).toBe(15)
  })

  test("gives up on an app that stays empty", async () => {
    expect(await AutoThumbnailBoot.settle(async () => '"empty"', instant)).toBe(false)
  })
})
