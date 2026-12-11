import { describe, expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { Session } from "../../src/session"
import { Doc } from "../../src/doc"
import { PromptCycleInputTable, PromptCycleTable } from "../../src/doc/doc.sql"
import type { CycleID, CycleInputID, DocID } from "../../src/doc/schema"
import type { SessionID } from "../../src/session/schema"
import { Project } from "../../src/project/project"
import { Viewer } from "../../src/server/viewer"
import { Database } from "../../src/storage/db"
import { tmpdir } from "../fixture/fixture"

function cycle(sessionID: SessionID, docID: DocID, id: string) {
  Database.use((db) => {
    db.insert(PromptCycleTable)
      .values({
        id: id as CycleID,
        session_id: sessionID,
        user_message_id: `msg_user_${id}`,
        assistant_message_id: `msg_assistant_${id}`,
        time_created: Date.now(),
      })
      .run()
    db.insert(PromptCycleInputTable)
      .values({
        id: `cin_${id}` as CycleInputID,
        cycle_id: id as CycleID,
        session_id: sessionID,
        doc_id: docID,
        prompt: "hello",
        time_created: Date.now(),
      })
      .run()
  })
}

const query = (values: Record<string, string>) => (name: string) => values[name]

describe("Viewer.owned", () => {
  test("다른 폴더의 세션·문서·사이클은 id 로도 관전 세션이 읽을 수 없다", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        cycle(session.id, docID, "cyc_viewer_other")
        const next = Doc.promptAdvance({ sessionID: session.id })
        expect(Viewer.owned(`/session/${session.id}/message`)).toBe(false)
        expect(Viewer.owned(`/doc/${docID}/sync`)).toBe(false)
        expect(Viewer.owned(`/doc/${next.docID}/sync`)).toBe(false)
        expect(Viewer.owned("/doc/cycle/cyc_viewer_other")).toBe(false)
        expect(Viewer.owned("/doc/cycle", query({ sessionID: session.id }))).toBe(false)
        expect(Viewer.owned("/doc/cycle", query({ docID }))).toBe(false)
        expect(Viewer.owned("/session/ses_unknown/message")).toBe(false)
        expect(Viewer.owned("/config")).toBe(true)
      },
    })
  })

  test("팀 폴더의 이전 문서와 사이클은 읽고, 주인을 알 수 없는 문서와 전체 사이클 목록은 막는다", async () => {
    const root = Viewer.roots()[0]
    await Instance.provide({
      directory: root,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(root)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        cycle(session.id, docID, "cyc_viewer_own")
        const next = Doc.promptAdvance({ sessionID: session.id })
        Doc.promptReady({ sessionID: session.id, docID: next.docID })
        expect(Viewer.owned(`/doc/${docID}/sync`)).toBe(true)
        expect(Viewer.owned(`/doc/${next.docID}/sync`)).toBe(true)
        expect(Viewer.owned("/doc/cycle/cyc_viewer_own")).toBe(true)
        expect(Viewer.owned("/doc/cycle", query({ sessionID: session.id }))).toBe(true)
        expect(Viewer.owned("/doc/cycle", query({ docID }))).toBe(true)
        const orphan = Doc.promptAdvance({ sessionID: session.id })
        expect(Viewer.owned(`/doc/${orphan.docID}/sync`)).toBe(false)
        expect(Viewer.owned("/doc/cycle")).toBe(false)
        expect(Viewer.owned("/doc/cycle/cyc_unknown")).toBe(false)
      },
    })
  })
})
