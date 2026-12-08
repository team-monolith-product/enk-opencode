import { describe, expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { Session } from "../../src/session"
import { Doc } from "../../src/doc"
import { Project } from "../../src/project/project"
import { tmpdir } from "../fixture/fixture"

describe("prompt doc lookup", () => {
  test("findPrompt 는 없는 문서를 만들지 않고, prompt 는 만든다", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        expect(Doc.findPrompt(session.id)).toBeUndefined()
        expect(Doc.findPrompt(session.id)).toBeUndefined()

        const created = Doc.prompt(session.id)
        expect(Doc.findPrompt(session.id)).toEqual(created)
      },
    })
  })
})
