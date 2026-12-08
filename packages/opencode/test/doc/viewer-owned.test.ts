import { describe, expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { Session } from "../../src/session"
import { Doc } from "../../src/doc"
import { Project } from "../../src/project/project"
import { Viewer } from "../../src/server/viewer"
import { tmpdir } from "../fixture/fixture"

describe("Viewer.owned", () => {
  test("다른 폴더의 세션과 문서는 id 로도 관전 세션이 읽을 수 없다", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        expect(Viewer.owned(`/session/${session.id}/message`)).toBe(false)
        expect(Viewer.owned(`/doc/${docID}/sync`)).toBe(false)
        expect(Viewer.owned("/session/ses_unknown/message")).toBe(true)
        expect(Viewer.owned("/config")).toBe(true)
      },
    })
  })
})
