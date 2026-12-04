import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import { FileRoutes } from "../../src/server/routes/file"
import { Instance } from "../../src/project/instance"
import { Log } from "../../src/util/log"
import { tmpdir } from "../fixture/fixture"

Log.init({ print: false })

afterEach(async () => {
  delete process.env["ENK_DELETE_ALL_FILES"]
  await Instance.disposeAll()
})

const deleteAll = () => FileRoutes().request("/file", { method: "DELETE" })

describe("DELETE /file", () => {
  test("empties the workspace when deleting all files is allowed", async () => {
    await using tmp = await tmpdir({ git: true })
    fs.writeFileSync(path.join(tmp.path, "index.html"), "<h1>hi</h1>")
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const res = await deleteAll()
        expect(res.status).toBe(200)
        expect(fs.existsSync(path.join(tmp.path, "index.html"))).toBe(false)
      },
    })
  })

  test("refuses and keeps every file when the hackathon turned it off", async () => {
    process.env["ENK_DELETE_ALL_FILES"] = "0"
    await using tmp = await tmpdir({ git: true })
    fs.writeFileSync(path.join(tmp.path, "index.html"), "<h1>hi</h1>")
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const res = await deleteAll()
        expect(res.status).toBe(403)
        expect(fs.existsSync(path.join(tmp.path, "index.html"))).toBe(true)
      },
    })
  })
})
