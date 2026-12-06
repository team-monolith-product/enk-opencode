import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test"
import * as Y from "yjs"
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness"
import { Instance } from "../../src/project/instance"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionStatus } from "../../src/session/status"
import { Doc } from "../../src/doc"
import * as Room from "../../src/doc/room"
import { Database } from "../../src/storage/db"
import { DocSubmitTable, DocSubmitActorTable, PromptCycleTable } from "../../src/doc/doc.sql"
import { MessageTable, PartTable, RunLinkTable } from "../../src/session/session.sql"
import { RunLink } from "../../src/session/run-link"
import * as CycleRecorder from "../../src/doc/cycle-recorder"
import { and, eq, inArray } from "drizzle-orm"
import { ActorID, AssetID, CycleID, DocID } from "../../src/doc/schema"
import type { SessionID } from "../../src/session/schema"
import { Project } from "../../src/project/project"
import { Server } from "../../src/server/server"
import { tmpdir } from "../fixture/fixture"
import { AiUsage } from "../../src/enk/ai-usage"

const prompt = {
  noReply: true,
  parts: [{ type: "text" as const, text: "hi" }],
}

function defer<T>() {
  let done!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((resolve) => {
    done = resolve
  })
  return { promise, done }
}

describe("doc", () => {
  afterEach(() => {
    mock.restore()
    Server.basePath = "/"
    setSystemTime() // reset any fake clock so later tests use real time
  })

  test("prompt doc and session actor are session-scoped", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})

        const first = Doc.prompt(session.id)
        const second = Doc.prompt(session.id)
        expect(second.docID).toBe(first.docID)

        const actor = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        expect(actor.sessionID).toBe(session.id)
        expect(actor.name).toBe("Alice")

        const again = Doc.actorUpsert({ sessionID: session.id, actorID: actor.actorID })
        expect(again.actorID).toBe(actor.actorID)

        const list = Doc.actorList(session.id)
        expect(list.length).toBe(1)
        expect(list[0]?.actorID).toBe(actor.actorID)
      },
    })
  })

  test("prompt advance rotates session doc after ready", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const first = Doc.prompt(session.id)
        const second = Doc.promptAdvance({ sessionID: session.id })
        expect(second.docID).not.toBe(first.docID)
        expect(Doc.prompt(session.id).docID).toBe(first.docID)

        const ready = Doc.promptReady({ sessionID: session.id, docID: second.docID })
        expect(ready.docID).toBe(second.docID)
        expect(Doc.prompt(session.id).docID).toBe(second.docID)
      },
    })
  })

  test("sync push and pull round-trip", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)

        const ydoc = new Y.Doc()
        ydoc.getText("t").insert(0, "hi")
        const data = Y.encodeStateAsUpdate(ydoc)
        Doc.syncPush({ docID, guid: docID, data: new Uint8Array(data) })

        const pulled = Doc.syncPull({ docID, guid: docID, state: new Uint8Array() })
        expect(pulled).not.toBeNull()
        const remote = new Y.Doc()
        Y.applyUpdate(remote, pulled!.data)
        expect(remote.getText("t").toString()).toBe("hi")
      },
    })
  })

  test("page subdoc push registers root subdoc", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)

        const page = new Y.Doc({ guid: "page" })
        page.getText("t").insert(0, "hi")
        Doc.syncPush({ docID, guid: "page", data: new Uint8Array(Y.encodeStateAsUpdate(page)) })

        const root = Doc.syncPull({ docID, guid: docID, state: new Uint8Array() })
        expect(root).not.toBeNull()

        const remote = new Y.Doc({ guid: docID })
        Y.applyUpdate(remote, root!.data)
        expect(Array.from(remote.getSubdocs()).map((doc) => doc.guid)).toContain("page")

        const pulled = Doc.syncPull({ docID, guid: "page", state: new Uint8Array() })
        expect(pulled).not.toBeNull()

        const next = new Y.Doc({ guid: "page" })
        Y.applyUpdate(next, pulled!.data)
        expect(next.getText("t").toString()).toBe("hi")
      },
    })
  })

  test("doc asset stores image data for other clients", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const data = new Uint8Array([1, 2, 3])

        const asset = Doc.assetCreate({ docID, mime: "image/png", data })
        expect(asset.url).toBe(`/doc/${docID}/asset/${asset.assetID}`)

        const next = Doc.assetGet({ docID, assetID: asset.assetID })
        expect(next.mime).toBe("image/png")
        expect(next.size).toBe(3)
        expect(Array.from(next.data)).toEqual([1, 2, 3])

        const keyed = Doc.assetCreate({ docID, assetID: AssetID.make("hash"), mime: "image/png", data })
        expect(keyed.assetID).toBe(AssetID.make("hash"))
        expect(Doc.assetGet({ docID, assetID: AssetID.make("hash") }).size).toBe(3)
      },
    })
  })

  test("doc asset route returns uploaded asset data", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const app = Server.Default()

        const dir = encodeURIComponent(tmp.path)
        const upload = await app.request(`/doc/${docID}/asset?directory=${dir}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "hash",
            mime: "image/png",
            data: Buffer.from([4, 5, 6]).toString("base64"),
          }),
        })
        expect(upload.status).toBe(200)

        const info = (await upload.json()) as Doc.AssetInfo
        expect(info.assetID).toBe(AssetID.make("hash"))
        expect(info.url).toBe(`/doc/${docID}/asset/${info.assetID}?directory=${dir}`)
        expect(Doc.assetGet({ docID, assetID: info.assetID }).size).toBe(3)
        const image = await app.request(info.url)
        expect(image.status).toBe(200)
        expect(image.headers.get("content-type")).toBe("image/png")
        expect(Array.from(new Uint8Array(await image.arrayBuffer()))).toEqual([4, 5, 6])

        Server.basePath = "/user/alice"
        const res = await app.request(`/doc/${docID}/asset?directory=${dir}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "hash2",
            mime: "image/png",
            data: Buffer.from([7, 8, 9]).toString("base64"),
          }),
        })
        expect(res.status).toBe(200)
        const pref = (await res.json()) as Doc.AssetInfo
        expect(pref.url).toBe(`/user/alice/doc/${docID}/asset/${pref.assetID}?directory=${dir}`)

        Server.basePath = "/"
        const pdf = await app.request(`/doc/${docID}/asset?directory=${dir}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "pdf",
            mime: "application/pdf",
            data: Buffer.from([10, 11, 12]).toString("base64"),
          }),
        })
        expect(pdf.status).toBe(200)
        const file = (await pdf.json()) as Doc.AssetInfo
        expect(file.mime).toBe("application/pdf")
        const fetched = await app.request(file.url)
        expect(fetched.status).toBe(200)
        expect(fetched.headers.get("content-type")).toBe("application/pdf")
        expect(Array.from(new Uint8Array(await fetched.arrayBuffer()))).toEqual([10, 11, 12])

        const html = await app.request(`/doc/${docID}/asset?directory=${dir}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "html",
            mime: "text/html",
            data: Buffer.from("<script>alert(1)</script>").toString("base64"),
          }),
        })
        expect(html.status).toBe(200)
        const unsafe = (await html.json()) as Doc.AssetInfo
        expect(unsafe.mime).toBe("application/octet-stream")
        const bin = await app.request(unsafe.url)
        expect(bin.status).toBe(200)
        expect(bin.headers.get("content-type")).toBe("application/octet-stream")
        expect(bin.headers.get("content-disposition")).toBe('attachment; filename="html"')
        expect(bin.headers.get("x-content-type-options")).toBe("nosniff")
      },
    })
  })

  test("new peers receive current awareness state", () => {
    const docID = DocID.ascending()
    const first: Uint8Array[] = []
    const second: Uint8Array[] = []
    const one: Room.Peer = { send: (data) => first.push(data) }
    const two: Room.Peer = { send: (data) => second.push(data) }

    const stopOne = Room.connect(docID, one)
    Room.awareness(docID, new Uint8Array([1, 2, 3]), one)
    const stopTwo = Room.connect(docID, two)

    expect(second.some((data) => Room.decode(data, docID)?.type === Room.MSG_AWARENESS)).toBe(true)

    stopTwo()
    stopOne()
  })

  // Build a real encoded awareness update (and surface its clientID) for the grace tests below.
  function awarenessUpdate() {
    const doc = new Y.Doc()
    const aware = new Awareness(doc)
    aware.setLocalStateField("user", { actorID: "actor", name: "Tester" })
    const update = encodeAwarenessUpdate(aware, [aware.clientID])
    const clientID = aware.clientID
    aware.destroy()
    doc.destroy()
    return { update, clientID }
  }

  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  const awarenessCount = (messages: Uint8Array[], docID: string) =>
    messages.filter((data) => Room.decode(data, docID)?.type === Room.MSG_AWARENESS).length

  test("awareness removal waits out the grace window, then fires", async () => {
    Room.setAwarenessGraceForTest(50)
    const docID = DocID.ascending()
    const messages: Uint8Array[] = []
    const one: Room.Peer = { send: () => {} }
    const two: Room.Peer = { send: (data) => messages.push(data) }
    const { update } = awarenessUpdate()

    const stopOne = Room.connect(docID, one)
    Room.awareness(docID, update, one) // one announces its cursor
    const stopTwo = Room.connect(docID, two)
    messages.length = 0 // drop two's initial-sync copy of one's cursor

    stopOne() // one's tab backgrounds and the socket closes
    expect(awarenessCount(messages, docID)).toBe(0) // not removed synchronously — no flicker

    await wait(120)
    expect(awarenessCount(messages, docID)).toBe(1) // removed only after the grace window

    stopTwo()
    Room.setAwarenessGraceForTest()
  })

  test("reconnect within the grace window cancels the awareness removal", async () => {
    Room.setAwarenessGraceForTest(80)
    const docID = DocID.ascending()
    const messages: Uint8Array[] = []
    const one: Room.Peer = { send: () => {} }
    const two: Room.Peer = { send: (data) => messages.push(data) }
    const { update } = awarenessUpdate()

    const stopOne = Room.connect(docID, one)
    Room.awareness(docID, update, one)
    const stopTwo = Room.connect(docID, two)
    messages.length = 0

    stopOne() // disconnect schedules the removal
    const oneAgain: Room.Peer = { send: () => {} }
    const stopOneAgain = Room.connect(docID, oneAgain)
    Room.awareness(docID, update, oneAgain) // same clientID reconnects -> cancels the pending removal
    messages.length = 0 // ignore the reconnect relay

    await wait(140) // past the grace window
    expect(awarenessCount(messages, docID)).toBe(0) // removal never fired

    stopOneAgain()
    stopTwo()
    Room.setAwarenessGraceForTest()
  })

  test("submit approval broadcasts created and reconnect receives pending state", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const events: Doc.SubmitEvent[] = []
        const stop = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: (data) => events.push(JSON.parse(data) as Doc.SubmitEvent) },
        })

        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })
        expect(state.status).toBe("pending")
        expect(events[0]?.type).toBe("created")
        expect(events[0]?.state.submitID).toBe(state.submitID)

        const current: Doc.SubmitEvent[] = []
        const close = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: (data) => current.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        expect(current[0]?.type).toBe("created")
        expect(current[0]?.state.submitID).toBe(state.submitID)

        close()
        stop()
      },
    })
  })

  test("recover expires overdue pending submits after a restart", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })

        const events: Doc.SubmitEvent[] = []
        const stop = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: (data) => events.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })
        expect(state.status).toBe("pending")

        // Simulate a restart: the deadline has passed but the in-memory timer is gone.
        Database.use((db) =>
          db
            .update(DocSubmitTable)
            .set({ expires_at: Date.now() - 1_000 })
            .where(eq(DocSubmitTable.id, state.submitID))
            .run(),
        )
        events.length = 0

        Doc.recover()

        // The overdue submit is expired (freeing the pending unique index) and the cast reaches peers.
        expect(events.some((event) => event.type === "expired")).toBe(true)
        expect(Doc.submitActive({ sessionID: session.id, docID, actorID: alice.actorID })).toBeUndefined()

        // The doc is unblocked: a fresh submit can be created.
        const next = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })
        expect(next.status).toBe("pending")
        expect(next.submitID).not.toBe(state.submitID)

        stop()
      },
    })
  })

  test("submit approval replays a just-resolved terminal state on reconnect", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })

        const stopBob = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })
        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })

        // Bob rejects, then alice's client reconnects after missing the cancel cast.
        Doc.submitRespond({ sessionID: session.id, submitID: state.submitID, actorID: bob.actorID, action: "cancel" })

        const replay: Doc.SubmitEvent[] = []
        const stopAlice = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => replay.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        expect(replay[0]?.type).toBe("cancelled")
        expect(replay[0]?.state.submitID).toBe(state.submitID)
        expect(replay[0]?.state.cancelledBy?.actorID).toBe(bob.actorID)

        // A participant who was not part of the resolved submit gets no replay.
        const carol = Doc.actorUpsert({ sessionID: session.id, name: "Carol" })
        const none: Doc.SubmitEvent[] = []
        const stopCarol = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: carol.actorID,
          peer: { send: (data) => none.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        expect(none.length).toBe(0)

        stopCarol()
        stopAlice()
        stopBob()
      },
    })
  })

  test("submit approval only targets connected peers", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const carol = Doc.actorUpsert({ sessionID: session.id, name: "Carol" })

        // Only Bob has a live submit connection. Carol is registered but not connected.
        const stop = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })

        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID, carol.actorID],
          prompt,
        })

        const ids = state.actors.map((actor) => actor.actorID)
        expect(ids).toContain(alice.actorID)
        expect(ids).toContain(bob.actorID)
        // Carol is in the doc roster but has no live connection — she is not a target.
        expect(ids).not.toContain(carol.actorID)

        stop()
      },
    })
  })

  test("submit is sent at once when team consent is turned off", async () => {
    process.env["ENK_CONSENT_REQUIRED"] = "0"
    try {
      await using tmp = await tmpdir()
      await Instance.provide({
        directory: tmp.path,
        init: InstanceBootstrap,
        fn: async () => {
          await Project.fromDirectory(tmp.path)
          const session = await Session.create({})
          const { docID } = Doc.prompt(session.id)
          const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
          const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })

          const stop = Doc.submitConnect({
            sessionID: session.id,
            docID,
            actorID: bob.actorID,
            peer: { send: () => undefined },
          })

          const state = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })

          expect(state.status).toBe("sent")
          expect(state.actors.map((actor) => actor.actorID)).toEqual([alice.actorID])

          stop()
        },
      })
    } finally {
      delete process.env["ENK_CONSENT_REQUIRED"]
    }
  })

  test("auto-consent members start approved and an all-auto team sends at once", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob", autoConsent: true })
        const carol = Doc.actorUpsert({ sessionID: session.id, name: "Carol" })
        expect(bob.autoConsent).toBe(true)
        expect(Doc.actorList(session.id).find((item) => item.actorID === bob.actorID)?.autoConsent).toBe(true)

        const stops = [bob, carol].map((actor) =>
          Doc.submitConnect({ sessionID: session.id, docID, actorID: actor.actorID, peer: { send: () => undefined } }),
        )

        const state = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })
        const status = (id: string) => state.actors.find((actor) => actor.actorID === id)?.status
        expect(state.status).toBe("pending")
        expect(status(alice.actorID)).toBe("approved")
        expect(status(bob.actorID)).toBe("approved")
        expect(status(carol.actorID)).toBe("pending")

        Doc.submitRespond({ sessionID: session.id, submitID: state.submitID, actorID: carol.actorID, action: "cancel" })
        Doc.actorUpsert({ sessionID: session.id, actorID: carol.actorID, autoConsent: true })

        const sent = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })
        expect(sent.status).toBe("sent")

        stops.forEach((stop) => stop())
      },
    })
  })

  test("turning auto-consent on approves a pending vote, but never a clear vote", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob", autoConsent: true })
        const stop = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })

        const clear = Doc.clearSubmitCreate({ sessionID: session.id, docID, actorID: alice.actorID })
        expect(clear.status).toBe("pending")
        expect(clear.actors.find((actor) => actor.actorID === bob.actorID)?.status).toBe("pending")
        Doc.submitRespond({ sessionID: session.id, submitID: clear.submitID, actorID: bob.actorID, action: "cancel" })

        Doc.actorUpsert({ sessionID: session.id, actorID: bob.actorID, autoConsent: false })
        const vote = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })
        expect(vote.status).toBe("pending")

        const seen: Doc.SubmitEvent[] = []
        const stopAlice = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => seen.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        Doc.actorUpsert({ sessionID: session.id, actorID: bob.actorID, autoConsent: true })
        expect(seen.some((event) => event.type === "sent" && event.state.submitID === vote.submitID)).toBe(true)

        stopAlice()
        stop()
      },
    })
  })

  test("an auto-consent member who joins a pending vote joins approved", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const carol = Doc.actorUpsert({ sessionID: session.id, name: "Carol", autoConsent: true })
        const stopBob = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })

        const vote = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })
        expect(vote.status).toBe("pending")

        const seen: Doc.SubmitEvent[] = []
        const stopCarol = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: carol.actorID,
          peer: { send: (data) => seen.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        const joined = seen.find((event) => event.state.submitID === vote.submitID)?.state
        expect(joined?.status).toBe("pending")
        expect(joined?.actors.find((actor) => actor.actorID === carol.actorID)?.status).toBe("approved")

        stopCarol()
        stopBob()
      },
    })
  })

  test("observer receives casts but is never a target", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })

        // A readonly spectator connects observer-only. Its actorID is a local synthetic id that is
        // NOT registered as a session actor.
        const viewerID = "actviewer000000000000000001"
        const seen: Doc.SubmitEvent[] = []
        const stopViewer = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: viewerID as never,
          observer: true,
          peer: { send: (data) => seen.push(JSON.parse(data) as Doc.SubmitEvent) },
        })

        // Only Alice creates the vote; Bob is a real connected participant.
        const stopBob = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })

        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          // Even if the client mistakenly passes the viewer id, it is never a connected peer.
          actorIDs: [alice.actorID, bob.actorID, viewerID as never],
          prompt,
        })

        // The observer is not counted as a vote target...
        const ids = state.actors.map((actor) => actor.actorID)
        expect(ids).toContain(alice.actorID)
        expect(ids).toContain(bob.actorID)
        expect(ids).not.toContain(viewerID)
        // ...but still receives the vote cast (created state) so it can render the spectator dialog.
        expect(seen.some((event) => event.type === "created" && event.state.submitID === state.submitID)).toBe(true)

        stopViewer()
        stopBob()
      },
    })
  })

  test("observer receives casts through the real submit-connect route (?observer=true)", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })

        const app = Server.Default()
        const { websocket } = await import("hono/bun")
        const server = Bun.serve({ port: 0, fetch: app.fetch, websocket })
        try {
          const dir = encodeURIComponent(tmp.path)
          const base = `ws://localhost:${server.port}/session/${session.id}/prompt-doc/submit/connect`
          const viewerID = "actviewer000000000000000009"
          const seen: Doc.SubmitEvent[] = []

          const open = (ws: WebSocket) =>
            new Promise<WebSocket>((res, rej) => {
              ws.onopen = () => res(ws)
              ws.onerror = (e) => rej(e)
            })

          const aliceWs = new WebSocket(`${base}?directory=${dir}&docID=${docID}&actorID=${alice.actorID}`)
          const bobWs = new WebSocket(`${base}?directory=${dir}&docID=${docID}&actorID=${bob.actorID}`)
          const viewerWs = new WebSocket(`${base}?directory=${dir}&docID=${docID}&actorID=${viewerID}&observer=true`)
          viewerWs.onmessage = (e) => {
            try {
              seen.push(JSON.parse(e.data as string) as Doc.SubmitEvent)
            } catch {
              // ignore ping frames etc.
            }
          }
          await Promise.all([open(aliceWs), open(bobWs), open(viewerWs)])
          // Let the server-side onOpen handlers register the peers/observer.
          await new Promise((r) => setTimeout(r, 100))

          const state = Doc.submitCreate({
            sessionID: session.id,
            docID,
            actorID: alice.actorID,
            actorIDs: [alice.actorID, bob.actorID],
            prompt,
          })
          expect(state.status).toBe("pending")
          // Observer is not a vote target...
          expect(state.actors.map((a) => a.actorID)).not.toContain(viewerID)

          // ...but the real route must deliver the cast to it.
          await new Promise((r) => setTimeout(r, 100))
          expect(seen.some((event) => event.type === "created" && event.state.submitID === state.submitID)).toBe(true)

          aliceWs.close()
          bobWs.close()
          viewerWs.close()
        } finally {
          server.stop(true)
        }
      },
    })
  })

  test("shutdown flushes the session-ended close frame to connected doc sockets", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)

        const app = Server.Default()
        const { websocket } = await import("hono/bun")
        const server = Bun.serve({ port: 0, fetch: app.fetch, websocket })
        try {
          const dir = encodeURIComponent(tmp.path)
          const ws = new WebSocket(`ws://localhost:${server.port}/doc/${docID}/connect?directory=${dir}&kind=doc`)
          const closed = new Promise<{ code: number; reason: string }>((resolve) => {
            ws.onclose = (event) => resolve({ code: event.code, reason: event.reason })
          })
          await new Promise<void>((res, rej) => {
            ws.onopen = () => res()
            ws.onerror = (e) => rej(e)
          })
          // 서버 쪽 onOpen 핸들러가 peer를 room에 등록할 시간을 준다.
          await new Promise((r) => setTimeout(r, 100))

          await Server.shutdown(server)

          const event = await closed
          expect(event.code).toBe(Room.CLOSE_SESSION_ENDED)
          expect(event.reason).toBe("session ended")
        } finally {
          server.stop(true)
        }
      },
    })
  })

  test("submit approval caps overly long names", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })

        const stop = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })

        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          names: { [bob.actorID]: "x".repeat(200) },
          prompt,
        })

        const stored = state.actors.find((actor) => actor.actorID === bob.actorID)
        expect(stored?.name.length).toBe(64)

        stop()
      },
    })
  })

  test("submit approval uses presence names over stored actor fallback", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        // Bob registered without a real name, so the stored row is a Guest fallback.
        const bob = Doc.actorUpsert({ sessionID: session.id })

        const stop = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })

        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          names: { [bob.actorID]: "Bob" },
          prompt,
        })

        const stored = state.actors.find((actor) => actor.actorID === bob.actorID)
        expect(stored?.name).toBe("Bob")
        expect(stored?.name).not.toBe(bob.actorID)

        stop()
      },
    })
  })

  const room = (sessionID: SessionID, docID: DocID) => {
    const events: Doc.SubmitEvent[] = []
    const stops = new Map<string, () => void>()
    return {
      events,
      connect(actorID: ActorID) {
        stops.set(
          actorID,
          Doc.submitConnect({
            sessionID,
            docID,
            actorID,
            peer: { send: (data) => events.push(JSON.parse(data) as Doc.SubmitEvent) },
          }),
        )
      },
      drop(actorID: ActorID) {
        stops.get(actorID)?.()
        stops.delete(actorID)
      },
      close() {
        for (const stop of stops.values()) stop()
      },
    }
  }
  const pastGrace = () => {
    setSystemTime(Date.now() + 10_100)
    Doc.leaveSweep()
  }

  test("a leaver who had not agreed leaves the vote, and the rest who all agreed send it", async () => {
    const prompted = spyOn(SessionPrompt, "prompt").mockImplementation(() => Promise.resolve(undefined as never))
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const [alice, bob, carol] = ["Alice", "Bob", "Carol"].map((name) =>
          Doc.actorUpsert({ sessionID: session.id, name }),
        )
        const live = room(session.id, docID)
        for (const actor of [alice, bob, carol]) live.connect(actor.actorID)

        const state = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })
        Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: carol.actorID,
          action: "approve",
        })

        // A blip inside the grace window changes nothing.
        live.drop(bob.actorID)
        live.connect(bob.actorID)
        await pastGrace()
        expect(Doc.submitActive({ sessionID: session.id, docID, actorID: alice.actorID })?.actors).toHaveLength(3)

        live.drop(bob.actorID)
        await pastGrace()
        const sent = live.events.findLast((event) => event.type === "sent")
        expect(sent?.state.actors.map((actor) => actor.actorID).sort()).toEqual([alice.actorID, carol.actorID].sort())
        expect(live.events.some((event) => event.type === "left" || event.type === "cancelled")).toBe(false)
        expect(prompted).toHaveBeenCalledTimes(1)
        live.close()
      },
    })
  }, 15_000)

  test("a voter who leaves takes their vote along and the vote waits for the others", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const [alice, bob, carol] = ["Alice", "Bob", "Carol"].map((name) =>
          Doc.actorUpsert({ sessionID: session.id, name }),
        )
        const live = room(session.id, docID)
        for (const actor of [alice, bob, carol]) live.connect(actor.actorID)

        const state = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })
        Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: carol.actorID,
          action: "approve",
        })
        live.drop(carol.actorID)
        await pastGrace()

        const held = Doc.submitActive({ sessionID: session.id, docID, actorID: alice.actorID })
        expect(held?.status).toBe("pending")
        expect(held?.actors.map((actor) => `${actor.actorID}:${actor.status}`).sort()).toEqual(
          [`${alice.actorID}:approved`, `${bob.actorID}:pending`].sort(),
        )
        live.close()
      },
    })
  }, 15_000)

  test("rejoining does not bring a vote back: the member is asked again", async () => {
    const prompted = spyOn(SessionPrompt, "prompt").mockImplementation(() => Promise.resolve(undefined as never))
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const [alice, bob, carol] = ["Alice", "Bob", "Carol"].map((name) =>
          Doc.actorUpsert({ sessionID: session.id, name }),
        )
        const live = room(session.id, docID)
        for (const actor of [alice, bob, carol]) live.connect(actor.actorID)

        const state = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })
        Doc.submitRespond({ sessionID: session.id, submitID: state.submitID, actorID: bob.actorID, action: "approve" })
        live.drop(bob.actorID)
        await pastGrace()
        live.connect(bob.actorID)

        const back = Doc.submitActive({ sessionID: session.id, docID, actorID: alice.actorID })
        expect(back?.actors.find((actor) => actor.actorID === bob.actorID)?.status).toBe("pending")

        Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: carol.actorID,
          action: "approve",
        })
        expect(prompted).not.toHaveBeenCalled()
        const sent = Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: bob.actorID,
          action: "approve",
        })
        expect(sent.status).toBe("sent")
        live.close()
      },
    })
  }, 15_000)

  test("the requester leaving does not end the vote, and nobody left never sends", async () => {
    const prompted = spyOn(SessionPrompt, "prompt").mockImplementation(() => Promise.resolve(undefined as never))
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const [alice, bob] = ["Alice", "Bob"].map((name) => Doc.actorUpsert({ sessionID: session.id, name }))
        const live = room(session.id, docID)
        for (const actor of [alice, bob]) live.connect(actor.actorID)

        const state = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })
        live.drop(alice.actorID)
        await pastGrace()
        const held = Doc.submitActive({ sessionID: session.id, docID, actorID: bob.actorID })
        expect(held?.status).toBe("pending")
        expect(held?.actors.map((actor) => actor.actorID)).toEqual([bob.actorID])

        live.drop(bob.actorID)
        await pastGrace()
        const row = Database.use((db) =>
          db.select().from(DocSubmitTable).where(eq(DocSubmitTable.id, state.submitID)).get(),
        )
        expect(row?.status).toBe("pending")
        expect(prompted).not.toHaveBeenCalled()
        live.close()
      },
    })
  }, 15_000)

  test("a whole team dropping at once never sends on the votes of the offline", async () => {
    const prompted = spyOn(SessionPrompt, "prompt").mockImplementation(() => Promise.resolve(undefined as never))
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const [alice, bob, carol] = ["Alice", "Bob", "Carol"].map((name) =>
          Doc.actorUpsert({ sessionID: session.id, name }),
        )
        const live = room(session.id, docID)
        for (const actor of [alice, bob, carol]) live.connect(actor.actorID)

        const state = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })
        Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: carol.actorID,
          action: "approve",
        })

        live.drop(bob.actorID)
        live.drop(alice.actorID)
        live.drop(carol.actorID)
        pastGrace()

        const row = Database.use((db) =>
          db.select().from(DocSubmitTable).where(eq(DocSubmitTable.id, state.submitID)).get(),
        )
        expect(row?.status).toBe("pending")
        expect(prompted).not.toHaveBeenCalled()
        live.close()
      },
    })
  })

  test("an agreed member still in their grace holds the send until they are back", async () => {
    const prompted = spyOn(SessionPrompt, "prompt").mockImplementation(() => Promise.resolve(undefined as never))
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const [alice, bob, carol] = ["Alice", "Bob", "Carol"].map((name) =>
          Doc.actorUpsert({ sessionID: session.id, name }),
        )
        const live = room(session.id, docID)
        for (const actor of [alice, bob, carol]) live.connect(actor.actorID)

        const state = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })
        Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: carol.actorID,
          action: "approve",
        })

        const t0 = Date.now()
        live.drop(bob.actorID)
        setSystemTime(t0 + 5_000)
        live.drop(carol.actorID)
        setSystemTime(t0 + 10_100)
        Doc.leaveSweep()

        const held = Doc.submitActive({ sessionID: session.id, docID, actorID: alice.actorID })
        expect(held?.status).toBe("pending")
        expect(held?.actors.map((actor) => actor.actorID).sort()).toEqual([alice.actorID, carol.actorID].sort())
        expect(prompted).not.toHaveBeenCalled()

        live.connect(carol.actorID)
        expect(live.events.findLast((event) => event.type === "sent")?.state.submitID).toBe(state.submitID)
        expect(prompted).toHaveBeenCalledTimes(1)
        live.close()
      },
    })
  })

  test("a member stored as left by the old rule is asked again on reconnect", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const [alice, bob] = ["Alice", "Bob"].map((name) => Doc.actorUpsert({ sessionID: session.id, name }))
        const live = room(session.id, docID)
        for (const actor of [alice, bob]) live.connect(actor.actorID)

        const state = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, prompt })
        live.drop(bob.actorID)
        Database.use((db) =>
          db
            .update(DocSubmitActorTable)
            .set({ status: "left" })
            .where(
              and(eq(DocSubmitActorTable.submit_id, state.submitID), eq(DocSubmitActorTable.actor_id, bob.actorID)),
            )
            .run(),
        )
        live.connect(bob.actorID)

        const back = Doc.submitActive({ sessionID: session.id, docID, actorID: alice.actorID })
        expect(back?.actors.find((actor) => actor.actorID === bob.actorID)?.status).toBe("pending")
        live.close()
      },
    })
  })

  test("membership changes top the countdown up by 3s, capped at one full window", async () => {
    await using tmp = await tmpdir()
    try {
      await Instance.provide({
        directory: tmp.path,
        init: InstanceBootstrap,
        fn: async () => {
          await Project.fromDirectory(tmp.path)
          const session = await Session.create({})
          const { docID } = Doc.prompt(session.id)
          const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
          const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
          const carol = Doc.actorUpsert({ sessionID: session.id, name: "Carol" })
          const dave = Doc.actorUpsert({ sessionID: session.id, name: "Dave" })

          const t0 = 1_000_000
          setSystemTime(t0)
          const stopAlice = Doc.submitConnect({
            sessionID: session.id,
            docID,
            actorID: alice.actorID,
            peer: { send: () => undefined },
          })
          const stopBob = Doc.submitConnect({
            sessionID: session.id,
            docID,
            actorID: bob.actorID,
            peer: { send: () => undefined },
          })

          const state = Doc.submitCreate({
            sessionID: session.id,
            docID,
            actorID: alice.actorID,
            prompt,
            timeoutMs: 10_000,
          })
          expect(state.expiresAt).toBe(t0 + 10_000)

          // Joining right after creation: the countdown is already at a full window — the cap holds.
          const stopCarol = Doc.submitConnect({
            sessionID: session.id,
            docID,
            actorID: carol.actorID,
            peer: { send: () => undefined },
          })
          expect(Doc.submitActive({ sessionID: session.id, docID, actorID: alice.actorID })?.expiresAt).toBe(t0 + 10_000)

          // 5s in, another join tops the deadline up by the full 3s.
          setSystemTime(t0 + 5_000)
          const stopDave = Doc.submitConnect({
            sessionID: session.id,
            docID,
            actorID: dave.actorID,
            peer: { send: () => undefined },
          })
          expect(Doc.submitActive({ sessionID: session.id, docID, actorID: alice.actorID })?.expiresAt).toBe(t0 + 13_000)

          stopDave()
          stopCarol()
          stopBob()
          stopAlice()
        },
      })
    } finally {
      setSystemTime()
    }
  })

  test("membership churn cannot push the deadline past the original + 30s", async () => {
    await using tmp = await tmpdir()
    try {
      await Instance.provide({
        directory: tmp.path,
        init: InstanceBootstrap,
        fn: async () => {
          await Project.fromDirectory(tmp.path)
          const session = await Session.create({})
          const { docID } = Doc.prompt(session.id)
          const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
          const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })

          const t0 = 1_000_000
          setSystemTime(t0)
          // Two connected peers: a lone sender skips the vote entirely.
          const stops = [alice, bob].map((actor) =>
            Doc.submitConnect({
              sessionID: session.id,
              docID,
              actorID: actor.actorID,
              peer: { send: () => undefined },
            }),
          )

          const state = Doc.submitCreate({
            sessionID: session.id,
            docID,
            actorID: alice.actorID,
            prompt,
            timeoutMs: 10_000,
          })
          expect(state.expiresAt).toBe(t0 + 10_000)

          // Every join tops the countdown up. Unbounded, this is how a flapping connection kept one
          // vote — and with it the whole team's ability to send anything — alive indefinitely.
          const active = () => Doc.submitActive({ sessionID: session.id, docID, actorID: alice.actorID })
          for (let i = 1; i <= 18; i++) {
            setSystemTime(t0 + i * 2_000)
            if (!active()) break
            const joiner = Doc.actorUpsert({ sessionID: session.id, name: `Joiner ${i}` })
            stops.push(
              Doc.submitConnect({
                sessionID: session.id,
                docID,
                actorID: joiner.actorID,
                peer: { send: () => undefined },
              }),
            )
          }

          // 18 joins over 36s: unbounded this would read t0 + 64s, and every one of those seconds is
          // a second in which nobody on the team can start any other vote.
          expect(active()?.expiresAt).toBe(t0 + 40_000)
          setSystemTime(t0 + 40_001)
          expect(active()).toBeUndefined()

          for (const stop of stops) stop()
        },
      })
    } finally {
      setSystemTime()
    }
  })

  test("a late joiner is added to the pending vote and can complete it", async () => {
    spyOn(SessionPrompt, "prompt").mockImplementation(() => Promise.resolve(undefined as never))
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        // Carol was NOT connected when the vote was created — the exact client that previously
        // never saw the dialog (reconnect gap / reaped zombie / frozen tab at create() time).
        const carol = Doc.actorUpsert({ sessionID: session.id, name: "Carol" })

        const bobEvents: Doc.SubmitEvent[] = []
        const stopAlice = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: () => undefined },
        })
        const stopBob = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: (data) => bobEvents.push(JSON.parse(data) as Doc.SubmitEvent) },
        })

        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          prompt,
        })
        expect(state.status).toBe("pending")
        expect(state.actors.map((actor) => actor.actorID).sort()).toEqual([alice.actorID, bob.actorID].sort())

        // Carol connects while the vote is pending: she joins it and gets the state replayed.
        const carolEvents: Doc.SubmitEvent[] = []
        const stopCarol = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: carol.actorID,
          peer: { send: (data) => carolEvents.push(JSON.parse(data) as Doc.SubmitEvent) },
        })

        const replay = carolEvents.find((event) => event.type === "created")
        expect(replay?.state.submitID).toBe(state.submitID)
        expect(replay?.state.actors.map((actor) => actor.actorID)).toContain(carol.actorID)
        expect(replay?.state.actors.find((actor) => actor.actorID === carol.actorID)?.status).toBe("pending")
        expect(replay?.state.actors.find((actor) => actor.actorID === carol.actorID)?.name).toBe("Carol")
        // The existing members see the membership grow.
        const grew = bobEvents.findLast((event) => event.type === "updated")
        expect(grew?.state.actors.map((actor) => actor.actorID)).toContain(carol.actorID)

        // Consensus now requires carol too: bob alone is not enough...
        const partial = Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: bob.actorID,
          action: "approve",
        })
        expect(partial.status).toBe("pending")
        // ...and carol's approval completes the vote.
        const sent = Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: carol.actorID,
          action: "approve",
        })
        expect(sent.status).toBe("sent")

        stopCarol()
        stopBob()
        stopAlice()
      },
    })
  })

  test("submit approval clamps timeout and auto-approves initiator", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const stop = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })

        const min = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
          timeoutMs: 1,
        })
        expect(min.timeoutMs).toBe(10_000)
        expect(min.actors.find((actor) => actor.actorID === alice.actorID)?.status).toBe("approved")

        Doc.submitRespond({
          sessionID: session.id,
          submitID: min.submitID,
          actorID: bob.actorID,
          action: "cancel",
        })

        const max = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
          timeoutMs: 900_000,
        })
        expect(max.timeoutMs).toBe(600_000)

        Doc.submitRespond({
          sessionID: session.id,
          submitID: max.submitID,
          actorID: bob.actorID,
          action: "cancel",
        })

        const base = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })
        expect(base.timeoutMs).toBe(30_000)
        stop()
      },
    })
  })

  test("submit approval sends on last approval and ignores later cancel", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const stop = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })
        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })

        const sent = Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: bob.actorID,
          action: "approve",
        })
        expect(sent.status).toBe("sent")

        const next = Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: bob.actorID,
          action: "cancel",
        })
        expect(next.status).toBe("sent")
        stop()
      },
    })
  })

  test("submit approval rotates prompt doc after sent before assistant finishes", async () => {
    const ready = defer<void>()
    spyOn(SessionPrompt, "prompt").mockImplementation((input) => {
      if (input.noReply === true) return Promise.resolve(undefined as never)
      ready.done()
      return new Promise<never>(() => {})
    })
    spyOn(SessionPrompt, "loop").mockImplementation(() => {
      ready.done()
      return new Promise<never>(() => {})
    })

    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const stop = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })
        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt: {
            parts: [{ type: "text", text: "hi" }],
          },
        })

        const sent = Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: bob.actorID,
          action: "approve",
        })
        expect(sent.status).toBe("sent")

        await Promise.race([
          ready.promise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("timed out waiting for assistant")), 1000),
          ),
        ])
        expect(Doc.prompt(session.id).docID).not.toBe(docID)
        stop()
      },
    })
  })

  test("submit approval cancels for everyone and ignores later approval", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const stop = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })
        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })

        const cancelled = Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: bob.actorID,
          action: "cancel",
        })
        expect(cancelled.status).toBe("cancelled")
        expect(cancelled.cancelledBy?.actorID).toBe(bob.actorID)

        const next = Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: alice.actorID,
          action: "approve",
        })
        expect(next.status).toBe("cancelled")
        stop()
      },
    })
  })

  test("submit approval ignores disconnected actors from stale client snapshots", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const charlie = Doc.actorUpsert({ sessionID: session.id, name: "Charlie" })
        const stop = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => undefined },
        })

        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID, charlie.actorID],
          prompt,
        })

        expect(state.status).toBe("pending")
        expect(state.actors.map((actor) => actor.actorID).sort()).toEqual([alice.actorID, bob.actorID].sort())
        stop()
      },
    })
  })

  test("heartbeat reaps a peer that stops ponging, keeps peers that pong", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const ghost = Doc.actorUpsert({ sessionID: session.id, name: "Ghost" })

        const t0 = 1_000_000
        setSystemTime(t0)
        // A dead socket would never fire onClose; wire each peer's close() to its disposer so the
        // sweep's terminate path mirrors the real onClose cleanup.
        let stopAlice!: ReturnType<typeof Doc.submitConnect>
        let stopBob!: ReturnType<typeof Doc.submitConnect>
        let stopGhost!: ReturnType<typeof Doc.submitConnect>
        stopAlice = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: () => {}, close: () => stopAlice() },
        })
        stopBob = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: () => {}, close: () => stopBob() },
        })
        stopGhost = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: ghost.actorID,
          peer: { send: () => {}, close: () => stopGhost() },
        })

        // 3s in: everyone still within the timeout. Alice & Bob answer the ping; Ghost goes silent.
        setSystemTime(t0 + 3_000)
        Doc.heartbeatSweep()
        stopAlice.pong()
        stopBob.pong()

        // 6s in: Ghost has been silent for 6s (> PING_TIMEOUT), Alice/Bob ponged 3s ago.
        setSystemTime(t0 + 6_000)
        Doc.heartbeatSweep()

        // A new vote whose snapshot still lists Ghost must exclude it — the heartbeat already pruned
        // it from the connected-peer set that targets() intersects against.
        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID, ghost.actorID],
          prompt,
        })
        expect(state.status).toBe("pending")
        expect(state.actors.map((actor) => actor.actorID).sort()).toEqual([alice.actorID, bob.actorID].sort())

        stopAlice()
        stopBob()
      },
    })
  })

  function assistantInfo(input: {
    sessionID: string
    id: string
    parentID: string
    cost: number
    tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
    created: number
    completed?: number
    finish?: string
    error?: { name: string; data: { message: string } }
  }) {
    return {
      id: input.id,
      sessionID: input.sessionID,
      role: "assistant" as const,
      parentID: input.parentID,
      providerID: "anthropic",
      modelID: "claude-sonnet-4-6",
      cost: input.cost,
      tokens: { total: input.tokens.input + input.tokens.output, ...input.tokens },
      time: { created: input.created, completed: input.completed },
      finish: input.finish,
      error: input.error,
    }
  }
  type AInfo = ReturnType<typeof assistantInfo>

  // Persist a user message (+ text/file parts) and one or more assistant-step messages,
  // writing each assistant's full info into its MessageTable row so the recorder can
  // aggregate tokens/cost/response from the DB exactly like the real projector does.
  function seedTurn(input: {
    userText: string
    userTime: number
    userActorID?: string // stamped onto the user text part metadata (solo doc send)
    userDocID?: string // doc the prompt was authored in (text part metadata)
    userFile?: { mime: string; url: string; filename?: string } // an attachment on the prompt
    steps: { info: AInfo; text: string }[] // assistant steps of the turn (all share parentID)
  }) {
    const first = input.steps[0]!.info
    const sessionID = first.sessionID
    const userID = first.parentID
    Database.use((db) => {
      db.insert(MessageTable)
        .values({
          id: userID as never,
          session_id: sessionID as never,
          time_created: input.userTime,
          data: { role: "user", time: { created: input.userTime } } as never,
        })
        .run()
      db.insert(PartTable)
        .values({
          id: `${userID}_p0` as never,
          message_id: userID as never,
          session_id: sessionID as never,
          time_created: input.userTime,
          data: {
            type: "text",
            text: input.userText,
            ...(input.userActorID || input.userDocID
              ? { metadata: { source: "doc", actorID: input.userActorID, docID: input.userDocID } }
              : {}),
          } as never,
        })
        .run()
      if (input.userFile) {
        db.insert(PartTable)
          .values({
            id: `${userID}_pf` as never,
            message_id: userID as never,
            session_id: sessionID as never,
            time_created: input.userTime,
            data: { type: "file", ...input.userFile } as never,
          })
          .run()
      }
      for (const step of input.steps) {
        const { id, sessionID: _sid, ...data } = step.info
        db.insert(MessageTable)
          .values({
            id: step.info.id as never,
            session_id: sessionID as never,
            time_created: step.info.time.created ?? input.userTime + 1,
            data: data as never,
          })
          .run()
        db.insert(PartTable)
          .values({
            id: `${step.info.id}_p0` as never,
            message_id: step.info.id as never,
            session_id: sessionID as never,
            time_created: step.info.time.created ?? input.userTime + 1,
            data: { type: "text", text: step.text } as never,
          })
          .run()
      }
    })
  }

  // Tell the doc module the session's AI is running / has stopped (it follows session status events),
  // and wait until it has seen it rather than for a fixed time.
  async function status(sessionID: string, busy: boolean) {
    await SessionStatus.set(sessionID as never, { type: busy ? "busy" : "idle" })
    const deadline = Date.now() + 2000
    while (Doc.isRunning(sessionID as never) !== busy && Date.now() < deadline) await Bun.sleep(1)
    expect(Doc.isRunning(sessionID as never)).toBe(busy)
  }
  const working = (sessionID: string) => status(sessionID, true)
  const idle = (sessionID: string) => status(sessionID, false)

  // A run that started from `anchor` read `userID` mid-run (what the run loop does on a steer).
  function joinRun(sessionID: string, userID: string, anchor: string) {
    RunLink.link({ sessionID: sessionID as never, messageID: userID as never, anchorID: anchor as never })
  }

  function addStepFinish(sessionID: string, messageID: string, n: number, tokens: { input: number; output: number }) {
    Database.use((db) =>
      db
        .insert(PartTable)
        .values({
          id: `${messageID}_sf${n}` as never,
          message_id: messageID as never,
          session_id: sessionID as never,
          time_created: 0,
          data: {
            type: "step-finish",
            reason: "tool-calls",
            cost: 0,
            tokens: { ...tokens, reasoning: 0, cache: { read: 0, write: 0 } },
          } as never,
        })
        .run(),
    )
  }

  test("a steer that joins a running AI run is recorded in that run's cycle", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const tokens = (input: number, output: number) => ({ input, output, reasoning: 0, cache: { read: 0, write: 0 } })
        const first = assistantInfo({
          sessionID: session.id,
          id: "msg_a_run1",
          parentID: "msg_user_start",
          cost: 0.1,
          tokens: tokens(100, 10),
          created: 1100,
          completed: 1200,
          finish: "tool-calls",
        })
        seedTurn({ userText: "build the page", userTime: 1000, steps: [{ info: first, text: "working" }] })
        Database.use((db) => CycleRecorder.record(db, first as never))

        // Mid-run, someone steers. The run loop links the steer to the run before answering it.
        const steered = assistantInfo({
          sessionID: session.id,
          id: "msg_a_run2",
          parentID: "msg_user_steer",
          cost: 0.2,
          tokens: tokens(200, 20),
          created: 1300,
          completed: 1500,
          finish: "stop",
        })
        joinRun(session.id, "msg_user_steer", "msg_user_start")
        seedTurn({
          userText: "use blue, not red",
          userTime: 1150,
          userActorID: "act_bob",
          steps: [{ info: steered, text: "done in blue" }],
        })
        Database.use((db) => CycleRecorder.record(db, steered as never))

        const cycles = Doc.cycleList({ sessionID: session.id })
        expect(cycles).toHaveLength(1) // one AI run → one cycle, not one per prompt
        const cycle = cycles[0]!
        expect(cycle.inputs.map((item) => [item.seq, item.prompt])).toEqual([
          [0, "build the page"],
          [1, "use blue, not red"],
        ])
        expect(cycle.inputs[1].userMessageID).toBe("msg_user_steer")
        expect(cycle.inputs[1].actorIDs).toEqual(["act_bob" as never])
        expect(cycle.tokensInput).toBe(300)
        expect(cycle.tokensOutput).toBe(30)
        expect(cycle.costTotal).toBeCloseTo(0.3)
        expect(cycle.response).toBe("working\n\ndone in blue")
        expect(cycle.assistantMessageID).toBe("msg_a_run2")
        expect(cycle.ttftMs).toBe(100) // from the run's start (1000) to its first output (1100)
        expect(cycle.status).toBe("completed")

        // A run that restarts for a message that already joined (the loop re-runs an unread steer)
        // keeps feeding the original run's cycle rather than linking to the steer.
        joinRun(session.id, "msg_user_more", "msg_user_steer")
        const more = assistantInfo({
          sessionID: session.id,
          id: "msg_a_run3",
          parentID: "msg_user_more",
          cost: 0,
          tokens: tokens(1, 1),
          created: 1700,
          completed: 1800,
          finish: "stop",
        })
        seedTurn({ userText: "and a footer", userTime: 1600, steps: [{ info: more, text: "footer added" }] })
        Database.use((db) => CycleRecorder.record(db, more as never))
        const after = Doc.cycleList({ sessionID: session.id })
        expect(after).toHaveLength(1)
        expect(after[0]!.inputs.map((item) => item.prompt)).toEqual(["build the page", "use blue, not red", "and a footer"])
        // Input ids survive the rewrites.
        expect(after[0]!.inputs[0].id).toBe(cycle.inputs[0].id)
        expect(after[0]!.inputs[1].id).toBe(cycle.inputs[1].id)
      },
    })
  })

  test("messages the run makes itself are folded in without becoming inputs", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const tokens = { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
        const first = assistantInfo({
          sessionID: session.id,
          id: "msg_a_before_compact",
          parentID: "msg_user_task",
          cost: 0.1,
          tokens,
          created: 1100,
          completed: 1200,
          finish: "tool-calls",
        })
        seedTurn({ userText: "refactor everything", userTime: 1000, steps: [{ info: first, text: "" }] })

        // Auto-compaction's "continue" message: a user message whose only text is synthetic.
        const cont = assistantInfo({
          sessionID: session.id,
          id: "msg_a_after_compact",
          parentID: "msg_user_continue",
          cost: 0.1,
          tokens,
          created: 1400,
          completed: 1500,
          finish: "stop",
        })
        joinRun(session.id, "msg_user_continue", "msg_user_task")
        seedTurn({ userText: "", userTime: 1300, steps: [{ info: cont, text: "all refactored" }] })
        Database.use((db) =>
          db
            .update(PartTable)
            .set({ data: { type: "text", text: "Continue if you have next steps", synthetic: true } as never })
            .where(eq(PartTable.id, "msg_user_continue_p0" as never))
            .run(),
        )
        Database.use((db) => CycleRecorder.record(db, first as never))
        Database.use((db) => CycleRecorder.record(db, cont as never))

        // Compaction's replay copies the original prompt's parts verbatim — real, non-synthetic text.
        // It is marked as a replay before the loop reads it, and the loop's own link must not undo that.
        const replayed = assistantInfo({
          sessionID: session.id,
          id: "msg_a_after_replay",
          parentID: "msg_user_replay",
          cost: 0.1,
          tokens,
          created: 1700,
          completed: 1800,
          finish: "stop",
        })
        RunLink.link({
          sessionID: session.id as never,
          messageID: "msg_user_replay" as never,
          anchorID: "msg_user_task" as never,
          replay: true,
        })
        joinRun(session.id, "msg_user_replay", "msg_user_task")
        seedTurn({ userText: "refactor everything", userTime: 1600, steps: [{ info: replayed, text: "again" }] })
        Database.use((db) => CycleRecorder.record(db, replayed as never))

        const cycles = Doc.cycleList({ sessionID: session.id })
        expect(cycles).toHaveLength(1)
        expect(cycles[0]!.inputs.map((item) => item.prompt)).toEqual(["refactor everything"])
        expect(cycles[0]!.costTotal).toBeCloseTo(0.3)
        expect(cycles[0]!.response).toBe("all refactored\n\nagain")
      },
    })
  })

  test("a subtask command joining a run is an input, and earlier inputs keep their doc", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID: original } = Doc.prompt(session.id)
        const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
        const first = assistantInfo({
          sessionID: session.id,
          id: "msg_a_plain",
          parentID: "msg_user_plain",
          cost: 0,
          tokens,
          created: 1100,
          completed: 1200,
          finish: "tool-calls",
        })
        // A normal (API) prompt: no doc metadata, so it is filed under the session's current doc.
        seedTurn({ userText: "plain prompt", userTime: 1000, steps: [{ info: first, text: "" }] })
        Database.use((db) => CycleRecorder.record(db, first as never))
        expect(Doc.cycleList({ sessionID: session.id })[0]!.inputs[0].docID).toBe(original)

        // A consented steer rotates the session's prompt doc mid-run (what the vote's rotate() does).
        const rotated = Doc.promptAdvance({ sessionID: session.id }).docID
        Doc.promptReady({ sessionID: session.id, docID: rotated })
        expect(rotated).not.toBe(original)

        // A subtask slash command joins the run: its message holds only a subtask part.
        const sub = assistantInfo({
          sessionID: session.id,
          id: "msg_a_sub",
          parentID: "msg_user_sub",
          cost: 0,
          tokens,
          created: 1400,
          completed: 1500,
          finish: "stop",
        })
        joinRun(session.id, "msg_user_sub", "msg_user_plain")
        seedTurn({ userText: "", userTime: 1300, steps: [{ info: sub, text: "reviewed" }] })
        Database.use((db) => {
          db.delete(PartTable)
            .where(eq(PartTable.id, "msg_user_sub_p0" as never))
            .run()
          db.insert(PartTable)
            .values({
              id: "msg_user_sub_st" as never,
              message_id: "msg_user_sub" as never,
              session_id: session.id as never,
              time_created: 1300,
              data: { type: "subtask", prompt: "review the diff", description: "review", agent: "general" } as never,
            })
            .run()
        })
        Database.use((db) => CycleRecorder.record(db, sub as never))

        const inputs = Doc.cycleList({ sessionID: session.id })[0]!.inputs
        expect(inputs.map((item) => item.prompt)).toEqual(["plain prompt", "review the diff"])
        expect(inputs[0].docID).toBe(original) // not moved to the rotated doc
        expect(inputs[1].docID).toBe(rotated)
        expect(Doc.cycleList({ sessionID: session.id, docID: original })).toHaveLength(1)
      },
    })
  })

  test("a finished step is read once, not again for every later step of the run", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
        const step = (n: number) =>
          assistantInfo({
            sessionID: session.id,
            id: `msg_a_long_${n}`,
            parentID: "msg_user_long",
            cost: 0,
            tokens,
            created: 1000 + n * 100,
            completed: 1050 + n * 100,
            finish: n === 3 ? "stop" : "tool-calls",
          })
        seedTurn({
          userText: "long run",
          userTime: 1000,
          steps: [1, 2, 3].map((n) => ({ info: step(n), text: `step ${n}` })),
        })
        Database.use((db) => CycleRecorder.record(db, step(1) as never))
        Database.use((db) => CycleRecorder.record(db, step(2) as never))
        Database.use((db) => CycleRecorder.record(db, step(3) as never))

        // Proof by stale data: rewrite step 1's text after it was summarized. A recorder that
        // re-read every step on each record would pick the rewrite up; the cached summary does not.
        Database.use((db) =>
          db
            .update(PartTable)
            .set({ data: { type: "text", text: "rewritten" } as never })
            .where(eq(PartTable.id, "msg_a_long_1_p0" as never))
            .run(),
        )
        Database.use((db) => CycleRecorder.record(db, step(3) as never))
        expect(Doc.cycleList({ sessionID: session.id })[0]!.response).toBe("step 1\n\nstep 2\n\nstep 3")
      },
    })
  })

  test("a step whose parts arrive after it completed (a fork copies them later) is read again", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
        const first = assistantInfo({
          sessionID: session.id,
          id: "msg_a_forked_1",
          parentID: "msg_user_forked",
          cost: 0,
          tokens,
          created: 1100,
          completed: 1200,
          finish: "tool-calls",
        })
        const second = assistantInfo({
          sessionID: session.id,
          id: "msg_a_forked_2",
          parentID: "msg_user_forked",
          cost: 0,
          tokens,
          created: 1300,
          completed: 1400,
          finish: "stop",
        })
        seedTurn({
          userText: "fork me",
          userTime: 1000,
          steps: [
            { info: first, text: "first answer" },
            { info: second, text: "second answer" },
          ],
        })
        // Fork order: the completed message lands (and is recorded) before its parts are copied.
        const copied = Database.use((db) =>
          db.select().from(PartTable).where(eq(PartTable.id, "msg_a_forked_1_p0" as never)).get(),
        )!
        Database.use((db) =>
          db
            .delete(PartTable)
            .where(eq(PartTable.id, "msg_a_forked_1_p0" as never))
            .run(),
        )
        Database.use((db) => CycleRecorder.record(db, first as never))
        Database.use((db) => db.insert(PartTable).values(copied).run())
        // What the part-updated projector does when the copy is written.
        CycleRecorder.forget(session.id, "msg_a_forked_1")
        Database.use((db) => CycleRecorder.record(db, second as never))

        expect(Doc.cycleList({ sessionID: session.id })[0]!.response).toBe("first answer\n\nsecond answer")
      },
    })
  })

  test("a run's last step whose parts are copied after it completed is recorded again", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
        const only = assistantInfo({
          sessionID: session.id,
          id: "msg_a_forked_last",
          parentID: "msg_user_forked_last",
          cost: 0,
          tokens,
          created: 1100,
          completed: 1200,
          finish: "stop",
        })
        seedTurn({ userText: "fork me too", userTime: 1000, steps: [{ info: only, text: "last answer" }] })
        // Fork order: the completed message is recorded before any of its parts exist.
        Database.use((db) =>
          db
            .delete(PartTable)
            .where(eq(PartTable.message_id, "msg_a_forked_last" as never))
            .run(),
        )
        Database.use((db) => CycleRecorder.record(db, only as never))
        expect(Doc.cycleList({ sessionID: session.id })[0]!.response).toBe("")

        // Then the parts are copied, through the real projector: the text, then the step's usage.
        const base = { sessionID: session.id, messageID: "msg_a_forked_last" as never }
        await Session.updatePart({ ...base, id: "prt_forked_last_text" as never, type: "text", text: "last answer" })
        await Session.updatePart({
          ...base,
          id: "prt_forked_last_sf" as never,
          type: "step-finish",
          reason: "stop",
          cost: 0,
          tokens: { input: 70, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
        })

        const cycle = Doc.cycleList({ sessionID: session.id })[0]!
        expect(cycle.response).toBe("last answer")
        expect(cycle.tokensInput).toBe(70)
      },
    })
  })

  test("a run does not start from a prompt the previous run read but never answered", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const user = (id: string) =>
          Database.use((db) =>
            db
              .insert(MessageTable)
              .values({
                id: id as never,
                session_id: session.id,
                time_created: 0,
                data: { role: "user", time: { created: 0 } } as never,
              })
              .run(),
          )
        // A was read by a run that was stopped before it wrote any answer.
        user("msg_user_stopped")
        const previousRead = RunLink.mark(session.id as never)
        // Two prompts then wait for the next run.
        user("msg_user_waiting_1")
        user("msg_user_waiting_2")

        expect(RunLink.start(session.id as never, "msg_user_waiting_2" as never, previousRead).id as string).toBe("msg_user_waiting_1")
        // Without a previous read (a fresh process) every unanswered prompt still counts.
        expect(RunLink.start(session.id as never, "msg_user_waiting_2" as never).id as string).toBe("msg_user_stopped")
        // Nothing new since the previous read: the message being answered is the start.
        const now = RunLink.mark(session.id as never)
        expect(RunLink.start(session.id as never, "msg_user_waiting_2" as never, now).id as string).toBe("msg_user_waiting_2")
      },
    })
  })

  test("prompts read together while the read was in flight are not re-run after the answer fails", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const insert = (id: string, data: Record<string, unknown>) =>
          Database.use((db) =>
            db
              .insert(MessageTable)
              .values({ id: id as never, session_id: session.id, time_created: 0, data: data as never })
              .run(),
          )
        insert("msg_user_inflight_0", { role: "user", time: { created: 0 } })
        // The step's mark is taken, then two prompts land before its read returns: the read holds both.
        const mark = RunLink.mark(session.id as never)
        insert("msg_user_inflight_1", { role: "user", time: { created: 0 } })
        insert("msg_user_inflight_2", { role: "user", time: { created: 0 } })
        const wanted = RunLink.lastRow(session.id as never)
        // The model answered both under the newest one, and that answer failed.
        insert("msg_assistant_inflight", { role: "assistant", parentID: "msg_user_inflight_2", error: {} })
        const read = { row: mark.row, ids: new Set(["msg_user_inflight_0", "msg_user_inflight_1", "msg_user_inflight_2"]) }

        expect(RunLink.unread(session.id as never, read, wanted)).toBe(false)
        // A prompt the read did not return is still unread.
        const partial = { row: mark.row, ids: new Set(["msg_user_inflight_0", "msg_user_inflight_2"]) }
        expect(RunLink.unread(session.id as never, partial, wanted)).toBe(true)
      },
    })
  })

  test("a previous run's read mark is ignored once history it covered was deleted", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const user = (id: string) =>
          Database.use((db) =>
            db
              .insert(MessageTable)
              .values({
                id: id as never,
                session_id: session.id,
                time_created: 0,
                data: { role: "user", time: { created: 0 } } as never,
              })
              .run(),
          )
        user("msg_user_kept")
        Database.use((db) =>
          db
            .insert(MessageTable)
            .values({
              id: "msg_a_kept" as never,
              session_id: session.id,
              time_created: 0,
              data: { role: "assistant", parentID: "msg_user_kept", time: { created: 0 } } as never,
            })
            .run(),
        )
        user("msg_user_reverted_1")
        user("msg_user_reverted_2")
        const previousRead = RunLink.mark(session.id as never)
        // A revert deletes the newest messages, so SQLite hands their rowids to the prompts stored next.
        Database.use((db) =>
          db
            .delete(MessageTable)
            .where(inArray(MessageTable.id, ["msg_user_reverted_1", "msg_user_reverted_2"] as never[]))
            .run(),
        )
        user("msg_user_after_revert_1")
        user("msg_user_after_revert_2")
        expect(RunLink.mark(session.id as never).row).toBeLessThanOrEqual(previousRead.row)

        // The mark's message is gone, so it says nothing about the new prompts: both still wait.
        expect(
          RunLink.start(session.id as never, "msg_user_after_revert_2" as never, previousRead).id as string,
        ).toBe("msg_user_after_revert_1")
      },
    })
  })

  test("a prompt stored during a run's last read starts the next run, though that run's answer came after it", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const add = (id: string, data: object) =>
          Database.use((db) =>
            db
              .insert(MessageTable)
              .values({ id: id as never, session_id: session.id, time_created: 0, data: data as never })
              .run(),
          )
        // The run reads P1. P2 (sent with noReply, so nothing re-runs for it) lands while that read is in
        // flight, so the run leaves it unlinked — then answers P1 and ends.
        add("msg_user_last_p1", { role: "user" })
        const readMark = RunLink.mark(session.id as never)
        const run = RunLink.start(session.id as never, "msg_user_last_p1" as never)
        add("msg_user_last_p2", { role: "user" })
        const read = { row: readMark.row, ids: new Set(["msg_user_last_p1"]) }
        expect(RunLink.arrivals(session.id as never, run.row, read).ids).toEqual([])
        add("msg_a_last_1", { role: "assistant", parentID: "msg_user_last_p1" })

        // P3 starts the next run, which reads P2 as well: P2 is where it starts, not lost behind P1's answer.
        add("msg_user_last_p3", { role: "user" })
        const next = RunLink.start(session.id as never, "msg_user_last_p3" as never, readMark)
        expect(next.id as string).toBe("msg_user_last_p2")
        expect(RunLink.arrivals(session.id as never, next.row).ids as string[]).toEqual(["msg_user_last_p3"])
      },
    })
  })

  test("a run start does not reach back past a prompt that was answered on its own", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const add = (id: string, data: object) =>
          Database.use((db) =>
            db
              .insert(MessageTable)
              .values({ id: id as never, session_id: session.id, time_created: 0, data: data as never })
              .run(),
          )
        add("msg_user_own_z", { role: "user" })
        add("msg_a_own_z", { role: "assistant", parentID: "msg_user_own_z" })
        const readMark = RunLink.mark(session.id as never)
        // A noReply note waits; then a shell command stores its prompt and its own answer; then a prompt.
        add("msg_user_own_note", { role: "user" })
        add("msg_user_own_shell", { role: "user" })
        add("msg_a_own_shell", { role: "assistant", parentID: "msg_user_own_shell" })
        add("msg_user_own_p", { role: "user" })

        // The shell settled itself and what came before it, so the run starts at the prompt — the same
        // start the path without a mark picks — and never takes the shell (and its record) in.
        const next = RunLink.start(session.id as never, "msg_user_own_p" as never, readMark)
        expect(next.id as string).toBe("msg_user_own_p")
        expect(RunLink.start(session.id as never, "msg_user_own_p" as never).id as string).toBe("msg_user_own_p")
        expect(RunLink.arrivals(session.id as never, next.row).ids).toEqual([])
      },
    })
  })

  test("a prompt stored while a step's read was in flight is left for the step that reads it", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const add = (id: string, role: string) =>
          Database.use((db) =>
            db
              .insert(MessageTable)
              .values({ id: id as never, session_id: session.id, time_created: 0, data: { role } as never })
              .run(),
          )
        add("msg_user_flight_anchor", "user")
        const start = RunLink.lastRow(session.id as never)
        add("msg_user_flight_steer", "user")
        const mark = RunLink.lastRow(session.id as never)
        // Stored after the mark, and the read did not return it.
        add("msg_user_flight_late", "user")
        add("msg_user_flight_later", "user")

        const read = { row: mark, ids: new Set(["msg_user_flight_anchor", "msg_user_flight_steer"]) }
        const first = RunLink.arrivals(session.id as never, start, read)
        expect(first.ids as string[]).toEqual(["msg_user_flight_steer"])
        expect(first.last).toBe(mark)
        // The next step reads both and links them then.
        const next = { row: RunLink.lastRow(session.id as never), ids: new Set(["msg_user_flight_late", "msg_user_flight_later"]) }
        expect(RunLink.arrivals(session.id as never, first.last, next).ids as string[]).toEqual([
          "msg_user_flight_late",
          "msg_user_flight_later",
        ])
      },
    })
  })

  test("joined messages are looked for only in rows a run has not already scanned", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const other = await Session.create({})
        const add = (sessionID: string, id: string, role: string) =>
          Database.use((db) =>
            db
              .insert(MessageTable)
              .values({ id: id as never, session_id: sessionID as never, time_created: 0, data: { role } as never })
              .run(),
          )
        add(session.id, "msg_user_scan_anchor", "user")
        const start = RunLink.lastRow(session.id as never)
        add(session.id, "msg_a_scan_1", "assistant")
        add(session.id, "msg_user_scan_steer", "user")
        add(other.id, "msg_user_scan_elsewhere", "user")

        const first = RunLink.arrivals(session.id as never, start)
        expect(first.ids as string[]).toEqual(["msg_user_scan_steer"])
        expect(first.last).toBe(RunLink.lastRow(session.id as never))
        // The next step starts where this one stopped: nothing new, nothing re-read.
        expect(RunLink.arrivals(session.id as never, first.last)).toEqual({ ids: [], last: first.last })
        // The session's own mark ignores rows of other sessions.
        expect(RunLink.lastRow(session.id as never)).toBeLessThan(RunLink.lastRow(other.id as never))
      },
    })
  })

  test("a fork carries a message's run and its replay marker over to the clone's ids", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const fork = await Session.create({})
        RunLink.link({
          sessionID: session.id as never,
          messageID: "msg_user_replayed" as never,
          anchorID: "msg_user_origin" as never,
          replay: true,
        })
        const idMap = new Map([
          ["msg_user_origin", "msg_user_origin_copy"],
          ["msg_user_replayed", "msg_user_replayed_copy"],
        ])
        RunLink.clone({
          sessionID: fork.id as never,
          fromMessageID: "msg_user_replayed",
          toMessageID: "msg_user_replayed_copy" as never,
          idMap,
        })
        const row = Database.use((db) =>
          db
            .select()
            .from(RunLinkTable)
            .where(eq(RunLinkTable.user_message_id, "msg_user_replayed_copy" as never))
            .get(),
        )
        expect(row?.anchor_user_message_id).toBe("msg_user_origin_copy" as never)
        expect(row?.replay).toBe(true)
        expect(row?.session_id).toBe(fork.id)
      },
    })
  })

  test("steps stamped earlier than their prompt (clock stepped back) still belong to the run", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        // NTP pulled the clock back: the answer is stored after the prompt but stamped 5s before it.
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_a_skewed",
          parentID: "msg_user_skewed",
          cost: 0.25,
          tokens: { input: 3, output: 4, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 5_000,
          completed: 6_000,
          finish: "stop",
        })
        seedTurn({ userText: "late clock", userTime: 10_000, steps: [{ info, text: "answered" }] })
        Database.use((db) => CycleRecorder.record(db, info as never))

        const cycle = Doc.cycleList({ sessionID: session.id })[0]
        expect(cycle?.response).toBe("answered")
        expect(cycle?.costTotal).toBeCloseTo(0.25)
      },
    })
  })

  test("run links never chain or loop, and an anchor is not relinked into another run", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const sid = session.id as never
        // X anchors a run that Y joined.
        RunLink.link({ sessionID: sid, messageID: "msg_y" as never, anchorID: "msg_x" as never })
        // Relinking X into Z would strand Y; it is refused.
        RunLink.link({ sessionID: sid, messageID: "msg_x" as never, anchorID: "msg_z" as never })
        Database.use((db) => expect(RunLink.anchorOf(db, "msg_y")).toBe("msg_x"))
        Database.use((db) => expect(RunLink.anchorOf(db, "msg_x")).toBe("msg_x"))

        // Links written behind link()'s back: a chain is followed to its end, a loop is cut.
        Database.use((db) => {
          db.insert(RunLinkTable)
            .values([
              { user_message_id: "msg_c3" as never, anchor_user_message_id: "msg_c2" as never, session_id: sid, time_created: 0 },
              { user_message_id: "msg_c2" as never, anchor_user_message_id: "msg_c1" as never, session_id: sid, time_created: 0 },
              { user_message_id: "msg_l1" as never, anchor_user_message_id: "msg_l2" as never, session_id: sid, time_created: 0 },
              { user_message_id: "msg_l2" as never, anchor_user_message_id: "msg_l1" as never, session_id: sid, time_created: 0 },
            ])
            .run()
          expect(RunLink.anchorOf(db, "msg_c3")).toBe("msg_c1")
          expect(["msg_l1", "msg_l2"]).toContain(RunLink.anchorOf(db, "msg_l1"))
        })
      },
    })
  })

  test("a message that already had its own cycle is folded in, not counted twice", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
        const a = assistantInfo({
          sessionID: session.id,
          id: "msg_a_main_link",
          parentID: "msg_user_main",
          cost: 0.1,
          tokens,
          created: 1100,
          completed: 1200,
          finish: "tool-calls",
        })
        seedTurn({ userText: "main", userTime: 1000, steps: [{ info: a, text: "a" }] })
        // A later message got answered and recorded on its own before its link existed.
        const late = assistantInfo({
          sessionID: session.id,
          id: "msg_a_late_link",
          parentID: "msg_user_late_link",
          cost: 0.2,
          tokens,
          created: 1400,
          completed: 1500,
          finish: "stop",
        })
        seedTurn({ userText: "late", userTime: 1300, steps: [{ info: late, text: "b" }] })
        Database.use((db) => CycleRecorder.record(db, a as never))
        Database.use((db) => CycleRecorder.record(db, late as never))
        expect(Doc.cycleList({ sessionID: session.id })).toHaveLength(2)

        joinRun(session.id, "msg_user_late_link", "msg_user_main")
        Database.use((db) => CycleRecorder.record(db, late as never))

        const cycles = Doc.cycleList({ sessionID: session.id })
        expect(cycles).toHaveLength(1)
        expect(cycles[0]!.inputs.map((item) => item.prompt)).toEqual(["main", "late"])
        expect(cycles[0]!.costTotal).toBeCloseTo(0.3)
      },
    })
  })

  test("steps stored before their prompt are still found, through the fallback", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_a_imported",
          parentID: "msg_user_imported",
          cost: 0.5,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1100,
          completed: 1200,
          finish: "stop",
        })
        // An import writes the answer row first and its prompt after.
        Database.use((db) => {
          const { id, sessionID: _sid, ...data } = info
          db.insert(MessageTable)
            .values({ id: id as never, session_id: session.id as never, time_created: 1100, data: data as never })
            .run()
          db.insert(MessageTable)
            .values({
              id: "msg_user_imported" as never,
              session_id: session.id as never,
              time_created: 1000,
              data: { role: "user", time: { created: 1000 } } as never,
            })
            .run()
          db.insert(PartTable)
            .values({
              id: "msg_user_imported_p0" as never,
              message_id: "msg_user_imported" as never,
              session_id: session.id as never,
              time_created: 1000,
              data: { type: "text", text: "imported" } as never,
            })
            .run()
        })
        Database.use((db) => CycleRecorder.record(db, info as never))
        expect(Doc.cycleList({ sessionID: session.id })[0]?.costTotal).toBeCloseTo(0.5)
      },
    })
  })

  test("the step cache is bounded by the text it holds", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
        const big = "x".repeat(1_500_000) // a long code answer
        const steps = [1, 2, 3, 4].map((n) =>
          assistantInfo({
            sessionID: session.id,
            id: `msg_a_big_${n}`,
            parentID: `msg_user_big_${n}`,
            cost: 0,
            tokens,
            created: 1000 * n + 100,
            completed: 1000 * n + 200,
            finish: "stop",
          }),
        )
        steps.forEach((info, i) =>
          seedTurn({ userText: `q${i}`, userTime: 1000 * (i + 1), steps: [{ info, text: big }] }),
        )
        for (const info of steps) Database.use((db) => CycleRecorder.record(db, info as never))

        // Four 1.5M-char answers do not all stay resident: the cache keeps under its ~4M-char budget.
        expect(CycleRecorder.cacheUsage().chars).toBeLessThanOrEqual(4_000_000)
        // ...and each cycle still got its full answer.
        expect(Doc.cycleList({ sessionID: session.id }).every((cycle) => cycle.response === big)).toBe(true)
      },
    })
  })

  test("sums every model call of a step, not just the last one the message keeps", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        // The message's own tokens hold only its last call (that is what context-size checks need).
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_a_two_calls",
          parentID: "msg_user_two_calls",
          cost: 0.3,
          tokens: { input: 50, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1100,
          completed: 1500,
          finish: "stop",
        })
        seedTurn({ userText: "go", userTime: 1000, steps: [{ info, text: "gone" }] })
        addStepFinish(session.id, "msg_a_two_calls", 1, { input: 40, output: 4 })
        addStepFinish(session.id, "msg_a_two_calls", 2, { input: 50, output: 5 })
        Database.use((db) => CycleRecorder.record(db, info as never))

        const cycle = Doc.cycleList({ sessionID: session.id })[0]!
        expect(cycle.tokensInput).toBe(90)
        expect(cycle.tokensOutput).toBe(9)
        expect(cycle.costTotal).toBeCloseTo(0.3) // cost is already accumulated on the message
      },
    })
  })

  test("a consent linked after the steer was answered still reaches the cycle", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_a_late",
          parentID: "msg_user_late",
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1100,
          completed: 1200,
          finish: "stop",
        })
        seedTurn({ userText: "team steer", userTime: 1000, steps: [{ info, text: "ok" }] })
        Database.use((db) => CycleRecorder.record(db, info as never))
        expect(Doc.cycleList({ sessionID: session.id })[0]!.inputs[0].submitID).toBeNull()

        // The vote's dispatch links its user message only after the message exists.
        Database.use((db) => {
          db.insert(DocSubmitTable)
            .values({
              id: "sub_late" as never,
              session_id: session.id as never,
              target_kind: "doc",
              target_id: docID as never,
              doc_id: docID as never,
              actor_id: alice.actorID as never,
              status: "sent",
              prompt: "{}",
              timeout_ms: 1000,
              expires_at: 9999999999999,
              cancelled_by: null,
              user_message_id: "msg_user_late" as never,
              time_created: 900,
              time_updated: 950,
            } as never)
            .run()
          for (const a of [alice, bob])
            db.insert(DocSubmitActorTable)
              .values({
                submit_id: "sub_late" as never,
                actor_id: a.actorID as never,
                name: "x",
                status: "approved",
                time_responded: 950,
              } as never)
              .run()
          CycleRecorder.refresh(db, "msg_user_late" as never)
        })

        const input = Doc.cycleList({ sessionID: session.id })[0]!.inputs[0]
        expect(input.submitID).toBe("sub_late" as never)
        expect(input.actorIDs?.sort()).toEqual([alice.actorID, bob.actorID].sort())
      },
    })
  })

  test("refreshing a send nothing has answered yet does not read the whole session", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        // A finished step stored BEFORE the message it answers: only a whole-session read finds it, so
        // whether refresh records it shows whether refresh fell back to reading everything.
        const early = assistantInfo({
          sessionID: session.id,
          id: "msg_a_early",
          parentID: "msg_user_fresh",
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1100,
          completed: 1200,
          finish: "stop",
        })
        Database.use((db) => {
          db.insert(MessageTable)
            .values({ id: "msg_a_early" as never, session_id: session.id as never, time_created: 1100, data: early as never })
            .run()
          db.insert(MessageTable)
            .values({
              id: "msg_user_fresh" as never,
              session_id: session.id as never,
              time_created: 1000,
              data: { role: "user", time: { created: 1000 } } as never,
            })
            .run()
          // What a consented send does right after storing its message, before any run has read it.
          CycleRecorder.refresh(db, "msg_user_fresh" as never)
        })
        expect(Doc.cycleList({ sessionID: session.id })).toHaveLength(0)

        // record() is called for a finished step, so there the same layout still falls back and is kept.
        Database.use((db) => CycleRecorder.record(db, early as never))
        expect(Doc.cycleList({ sessionID: session.id })).toHaveLength(1)
      },
    })
  })

  test("a run is judged by how it ended, not by a step it recovered from", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
        const failed = assistantInfo({
          sessionID: session.id,
          id: "msg_a_failed",
          parentID: "msg_user_recover",
          cost: 0,
          tokens,
          created: 1100,
          completed: 1200,
          error: { name: "UnknownError", data: { message: "model died" } },
        })
        const recovered = assistantInfo({
          sessionID: session.id,
          id: "msg_a_recovered",
          parentID: "msg_user_recover",
          cost: 0,
          tokens,
          created: 1300,
          completed: 1400,
          finish: "stop",
        })
        seedTurn({
          userText: "try",
          userTime: 1000,
          steps: [
            { info: failed, text: "" },
            { info: recovered, text: "fine" },
          ],
        })
        Database.use((db) => CycleRecorder.record(db, recovered as never))

        const cycle = Doc.cycleList({ sessionID: session.id })[0]!
        expect(cycle.status).toBe("completed")
        expect(cycle.error).toBeNull()
      },
    })
  })

  test("records a prompt cycle when an assistant turn finishes (any prompt path)", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_1",
          parentID: "msg_user_1",
          cost: 0.0123,
          tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1200,
          completed: 2000,
          finish: "stop",
        })
        seedTurn({ userText: "hello there", userTime: 1000, steps: [{ info, text: "hello back" }] })
        // This is exactly what the message-updated projector calls for a finished turn.
        Database.use((db) => CycleRecorder.record(db, info as never))

        const cycle = Doc.cycleList({ sessionID: session.id })[0]
        expect(cycle).toBeDefined()
        expect(cycle!.inputs).toHaveLength(1)
        expect(cycle!.inputs[0].docID).toBeNull() // no prompt doc seeded for this session
        expect(cycle!.inputs[0].prompt).toBe("hello there")
        expect(cycle!.inputs[0].userMessageID).toBe("msg_user_1")
        expect(cycle!.inputs[0].seq).toBe(0)
        expect(cycle!.inputs[0].actorIDs).toBeNull() // no actor metadata seeded
        expect(cycle!.inputs[0].consentMs).toBeNull()
        expect(cycle!.response).toBe("hello back")
        expect(cycle!.assistantMessageID).toBe("msg_assistant_1")
        expect(cycle!.tokensInput).toBe(10)
        expect(cycle!.tokensOutput).toBe(20)
        expect(cycle!.costTotal).toBeCloseTo(0.0123)
        expect(cycle!.ttftMs).toBe(200) // output_start(1200) - prompt_start(1000)
        expect(cycle!.aborted).toBe(false)
        expect(cycle!.status).toBe("completed")

        // Single-cycle fetch returns the same record; unknown id returns null.
        expect(Doc.cycleGet({ cycleID: cycle!.id })).toEqual(cycle!)
        expect(Doc.cycleGet({ cycleID: CycleID.zod.parse("cyc_unknown") })).toBeNull()
      },
    })
  })

  test("forking a session whose clock stepped back keeps the original's cycle and remaps parentID", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        // Stored user message first (rowid order), but the server clock stepped back before
        // the answer was written: the answer's timestamp is EARLIER than its prompt's, so
        // time order puts the assistant before its parent user message.
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_skew",
          parentID: "msg_user_skew",
          cost: 0.01,
          tokens: { input: 3, output: 4, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1500,
          completed: 1800,
          finish: "stop",
        })
        seedTurn({ userText: "skewed", userTime: 2000, steps: [{ info, text: "answer" }] })
        Database.use((db) => CycleRecorder.record(db, info as never))
        const before = Doc.cycleList({ sessionID: session.id })
        expect(before).toHaveLength(1)

        const report = spyOn(AiUsage, "report")
        const forked = await Session.fork({ sessionID: session.id })
        // Copying a finished turn is not a turn: no rails turn-end marker for the fork.
        expect(report.mock.calls.filter(([m]) => m.sessionID === forked.id)).toHaveLength(0)

        // The original's cycle is untouched and still belongs to the original session.
        const after = Doc.cycleList({ sessionID: session.id })
        expect(after.map((c) => c.id)).toEqual(before.map((c) => c.id))
        expect(Doc.cycleGet({ cycleID: before[0]!.id })?.sessionID).toBe(session.id)

        // The forked answer points at the fork's own copy of the prompt, never the original's.
        const msgs = await Session.messages({ sessionID: forked.id })
        const user = msgs.find((m) => m.info.role === "user")
        const assistant = msgs.find((m) => m.info.role === "assistant")
        expect(user).toBeDefined()
        expect(assistant).toBeDefined()
        expect(assistant!.info.role === "assistant" && assistant!.info.parentID).toBe(user!.info.id)
        expect(user!.info.sessionID).toBe(forked.id)
        // The copy spent nothing, so the fork records no cycle (no double-counted cost).
        expect(Doc.cycleList({ sessionID: forked.id })).toHaveLength(0)

        // Forking from that prompt cuts it off; its answer (earlier in time order) must not be
        // left behind in the fork without its question.
        const cut = await Session.fork({ sessionID: session.id, messageID: "msg_user_skew" as never })
        expect(await Session.messages({ sessionID: cut.id })).toHaveLength(0)
      },
    })
  })

  test("fork remaps an answer stored before its question (import) and records no cycle", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_imp",
          parentID: "msg_user_imp",
          cost: 0.01,
          tokens: { input: 2, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1100,
          completed: 1200,
          finish: "stop",
        })
        // Imports insert in array order: here the answer row lands before its prompt row,
        // while timestamps are ordinary (prompt 1000 < answer 1100).
        Database.use((db) => {
          const { id: _id, sessionID: _sid, ...data } = info
          db.insert(MessageTable)
            .values({ id: info.id as never, session_id: session.id as never, time_created: 1100, data: data as never })
            .run()
          db.insert(PartTable)
            .values({
              id: `${info.id}_p0` as never,
              message_id: info.id as never,
              session_id: session.id as never,
              time_created: 1100,
              data: { type: "text", text: "imported answer" } as never,
            })
            .run()
          db.insert(MessageTable)
            .values({
              id: info.parentID as never,
              session_id: session.id as never,
              time_created: 1000,
              data: { role: "user", time: { created: 1000 } } as never,
            })
            .run()
          db.insert(PartTable)
            .values({
              id: `${info.parentID}_p0` as never,
              message_id: info.parentID as never,
              session_id: session.id as never,
              time_created: 1000,
              data: { type: "text", text: "imported prompt" } as never,
            })
            .run()
        })

        const forked = await Session.fork({ sessionID: session.id })
        const msgs = await Session.messages({ sessionID: forked.id })
        const user = msgs.find((m) => m.info.role === "user")!
        const assistant = msgs.find((m) => m.info.role === "assistant")!
        expect(assistant.info.role === "assistant" && assistant.info.parentID).toBe(user.info.id)
        expect(Doc.cycleList({ sessionID: forked.id })).toHaveLength(0)
      },
    })
  })

  test("re-recording restores a cycle that an earlier fork moved to another session", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const original = await Session.create({})
        const other = await Session.create({})
        const info = assistantInfo({
          sessionID: original.id,
          id: "msg_assistant_moved",
          parentID: "msg_user_moved",
          cost: 0.01,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1100,
          completed: 1200,
          finish: "stop",
        })
        seedTurn({ userText: "moved", userTime: 1000, steps: [{ info, text: "ok" }] })
        Database.use((db) => CycleRecorder.record(db, info as never))
        const cycleID = Doc.cycleList({ sessionID: original.id })[0]!.id
        // A database already hit by the old fork bug: the row now claims the other session.
        Database.use((db) =>
          db
            .update(PromptCycleTable)
            .set({ session_id: other.id as never })
            .where(eq(PromptCycleTable.id, cycleID))
            .run(),
        )

        expect(() => Database.use((db) => CycleRecorder.record(db, info as never))).not.toThrow()
        expect(Doc.cycleGet({ cycleID })?.sessionID).toBe(original.id)
        expect(Doc.cycleList({ sessionID: original.id }).map((c) => c.id)).toEqual([cycleID])
        expect(Doc.cycleList({ sessionID: other.id })).toHaveLength(0)
      },
    })
  })

  test("recorder ignores an assistant whose parent message belongs to another session", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const original = await Session.create({})
        const other = await Session.create({})
        const info = assistantInfo({
          sessionID: original.id,
          id: "msg_assistant_own",
          parentID: "msg_user_own",
          cost: 0.01,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1100,
          completed: 1200,
          finish: "stop",
        })
        seedTurn({ userText: "mine", userTime: 1000, steps: [{ info, text: "ok" }] })
        Database.use((db) => CycleRecorder.record(db, info as never))
        const cycleID = Doc.cycleList({ sessionID: original.id })[0]!.id

        // An assistant in another session whose parentID still points at the original's
        // prompt (e.g. an unmapped clone) must not take over the original's cycle.
        const stray = { ...info, id: "msg_assistant_stray", sessionID: other.id }
        Database.use((db) => {
          const { id: _id, sessionID: _sid, ...data } = stray
          db.insert(MessageTable)
            .values({ id: stray.id as never, session_id: other.id as never, time_created: 1100, data: data as never })
            .run()
          CycleRecorder.record(db, stray as never)
        })

        expect(Doc.cycleGet({ cycleID })?.sessionID).toBe(original.id)
        expect(Doc.cycleList({ sessionID: original.id }).map((c) => c.id)).toEqual([cycleID])
        expect(Doc.cycleList({ sessionID: other.id })).toHaveLength(0)
      },
    })
  })

  test("fills docID from the session's prompt doc even without consent", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        // Opening the prompt doc links session -> doc (no submit / no consent involved).
        const { docID } = Doc.prompt(session.id)
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_d",
          parentID: "msg_user_d",
          cost: 0.01,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1000,
          completed: 1500,
          finish: "stop",
        })
        seedTurn({ userText: "hi", userTime: 1000, steps: [{ info, text: "yo" }] })
        Database.use((db) => CycleRecorder.record(db, info as never))

        const cycle = Doc.cycleList({ sessionID: session.id })[0]
        expect(cycle?.inputs[0].docID).toBe(docID)
        // docID filter matches via the input's doc.
        expect(Doc.cycleList({ docID }).map((c) => c.id)).toContain(cycle!.id)
        expect(cycle?.inputs[0].actorIDs).toBeNull() // still no consent actor
        expect(cycle?.inputs[0].consentMs).toBeNull()
      },
    })
  })

  test("docID comes from the prompt's authored doc (metadata), not the rotated session doc", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        // Session's current prompt doc (may have rotated away from the authored one).
        const { docID: rotatedDocID } = Doc.prompt(session.id)
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_meta",
          parentID: "msg_user_meta",
          cost: 0.01,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1000,
          completed: 1500,
          finish: "stop",
        })
        seedTurn({
          userText: "hi",
          userTime: 1000,
          userDocID: "doc_authored", // the doc the prompt was actually written in
          steps: [{ info, text: "yo" }],
        })
        Database.use((db) => CycleRecorder.record(db, info as never))
        const input = Doc.cycleList({ sessionID: session.id })[0].inputs[0]
        expect(input.docID).toBe("doc_authored" as never) // authored doc, not the session's current
        expect(input.docID).not.toBe(rotatedDocID)
      },
    })
  })

  test("solo send fills actorIDs with the single sender from message metadata", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const me = Doc.actorUpsert({ sessionID: session.id, name: "Me" })
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_solo",
          parentID: "msg_user_solo",
          cost: 0.01,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1000,
          completed: 1500,
          finish: "stop",
        })
        seedTurn({ userText: "hi", userTime: 1000, userActorID: me.actorID, steps: [{ info, text: "yo" }] })
        Database.use((db) => CycleRecorder.record(db, info as never))
        const cycle = Doc.cycleList({ sessionID: session.id })[0]
        expect(cycle?.inputs[0].actorIDs).toEqual([me.actorID]) // exactly one sender
        expect(cycle?.inputs[0].initiatorActorID).toBe(me.actorID) // solo: sender is the initiator
        expect(cycle?.inputs[0].submitID).toBeNull() // no consent submit
        expect(cycle?.inputs[0].consentMs).toBeNull()
      },
    })
  })

  test("multi-party consent fills actorIDs with all approved actors", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })

        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_multi",
          parentID: "msg_user_multi",
          cost: 0.5,
          tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1200,
          completed: 3000,
          finish: "stop",
        })
        seedTurn({ userText: "team prompt", userTime: 950, steps: [{ info, text: "answer" }] }) // authored before consent

        // Seed a sent submit linked to the user message + its approved actors.
        Database.use((db) => {
          db.insert(DocSubmitTable)
            .values({
              id: "sub_multi" as never,
              session_id: session.id as never,
              target_kind: "doc",
              target_id: docID as never,
              doc_id: docID as never,
              actor_id: alice.actorID as never,
              status: "sent",
              prompt: "{}",
              timeout_ms: 1000,
              expires_at: 9999999999999,
              cancelled_by: null,
              user_message_id: "msg_user_multi" as never,
              time_created: 900,
              time_updated: 1000,
            } as never)
            .run()
          for (const a of [alice, bob]) {
            db.insert(DocSubmitActorTable)
              .values({
                submit_id: "sub_multi" as never,
                actor_id: a.actorID as never,
                name: "x",
                status: "approved",
                time_responded: 1000,
              } as never)
              .run()
          }
        })

        Database.use((db) => CycleRecorder.record(db, info as never))

        const input = Doc.cycleList({ sessionID: session.id })[0].inputs[0]
        expect(input.actorIDs?.sort()).toEqual([alice.actorID, bob.actorID].sort()) // both consenters
        expect(input.initiatorActorID).toBe(alice.actorID) // alice created the submit
        expect(input.submitID).toBe("sub_multi" as never)
        expect(input.actorCount).toBe(2)
        expect(input.consentMs).toBe(100) // 1000 - 900
        // ttft measured from consent (1000), not from authoring (950): 1200 - 1000 = 200.
        expect(Doc.cycleList({ sessionID: session.id })[0].ttftMs).toBe(200)
      },
    })
  })

  test("captures prompt assets (attachments) on the input", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_asset",
          parentID: "msg_user_asset",
          cost: 0.01,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1000,
          completed: 1500,
          finish: "stop",
        })
        seedTurn({
          userText: "look at this",
          userTime: 1000,
          userFile: { mime: "image/png", url: "/doc/doc_x/asset/ast_pic1", filename: "pic.png" },
          steps: [{ info, text: "ok" }],
        })
        Database.use((db) => CycleRecorder.record(db, info as never))
        const input = Doc.cycleList({ sessionID: session.id })[0].inputs[0]
        expect(input.assets).toEqual([
          { assetID: "ast_pic1", mime: "image/png", filename: "pic.png", url: "/doc/doc_x/asset/ast_pic1" },
        ])
      },
    })
  })

  test("assetID is extracted robustly from urls with query strings / trailing slashes", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_assetq",
          parentID: "msg_user_assetq",
          cost: 0.01,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1000,
          completed: 1500,
          finish: "stop",
        })
        seedTurn({
          userText: "x",
          userTime: 1000,
          userFile: { mime: "image/png", url: "/doc/doc_x/asset/ast_q1?sig=abc", filename: "q.png" },
          steps: [{ info, text: "ok" }],
        })
        Database.use((db) => CycleRecorder.record(db, info as never))
        const input = Doc.cycleList({ sessionID: session.id })[0].inputs[0]
        expect(input.assets?.[0].assetID).toBe("ast_q1") // query string stripped, not "ast_q1?sig=abc"
      },
    })
  })

  test("inline data: attachments are recorded without the base64 blob", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_data",
          parentID: "msg_user_data",
          cost: 0.01,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1000,
          completed: 1500,
          finish: "stop",
        })
        seedTurn({
          userText: "describe",
          userTime: 1000,
          userFile: { mime: "image/jpeg", url: "data:image/jpeg;base64,/9j/HUGEBLOB", filename: "shot.jpg" },
          steps: [{ info, text: "ok" }],
        })
        Database.use((db) => CycleRecorder.record(db, info as never))
        const input = Doc.cycleList({ sessionID: session.id })[0].inputs[0]
        // mime/filename kept; url + assetID omitted so the base64 blob isn't duplicated.
        expect(input.assets).toEqual([{ mime: "image/jpeg", filename: "shot.jpg" }])
      },
    })
  })

  test("recording is idempotent per assistant message", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_x",
          parentID: "msg_user_x",
          cost: 0.01,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1000,
          completed: 1500,
          finish: "stop",
        })
        seedTurn({ userText: "hi", userTime: 1000, steps: [{ info, text: "yo" }] })
        // The projector can fire more than once for the same message — must not duplicate.
        Database.use((db) => CycleRecorder.record(db, info as never))
        Database.use((db) => CycleRecorder.record(db, info as never))

        const cycles = Doc.cycleList({ sessionID: session.id })
        expect(cycles).toHaveLength(1)
        expect(cycles[0].inputs).toHaveLength(1)
      },
    })
  })

  test("marks a cycle aborted when the user stops the reply", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const info = assistantInfo({
          sessionID: session.id,
          id: "msg_assistant_2",
          parentID: "msg_user_2",
          cost: 0,
          tokens: { input: 5, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          created: 1000,
          completed: 1500,
          error: { name: "MessageAbortedError", data: { message: "stopped" } },
        })
        seedTurn({ userText: "go", userTime: 1000, steps: [{ info, text: "partial" }] })
        Database.use((db) => CycleRecorder.record(db, info as never))

        const cycle = Doc.cycleList({ sessionID: session.id })[0]
        expect(cycle?.status).toBe("aborted")
        expect(cycle?.aborted).toBe(true)
        expect(cycle?.error).toBe("stopped")
        expect(cycle?.response).toBe("partial")
      },
    })
  })

  test("aggregates a multi-step agent turn into ONE cycle", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        // One user prompt → two assistant messages (e.g. a tool/step then the final answer),
        // both parented to the same user message — exactly the real multi-step loop.
        const step1 = assistantInfo({
          sessionID: session.id,
          id: "msg_a_step1",
          parentID: "msg_user_multistep",
          cost: 0.02,
          tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 1, write: 0 } },
          created: 1100,
          completed: 1200,
          finish: "tool",
        })
        const step2 = assistantInfo({
          sessionID: session.id,
          id: "msg_a_step2",
          parentID: "msg_user_multistep",
          cost: 0.04,
          tokens: { input: 200, output: 30, reasoning: 7, cache: { read: 2, write: 0 } },
          created: 1300,
          completed: 1500,
          finish: "stop",
        })
        seedTurn({
          userText: "do the thing",
          userTime: 1000,
          steps: [
            { info: step1, text: "" }, // intermediate step, no text
            { info: step2, text: "final answer" },
          ],
        })
        // The projector fires per assistant message; both must converge to a single cycle.
        Database.use((db) => CycleRecorder.record(db, step1 as never))
        Database.use((db) => CycleRecorder.record(db, step2 as never))

        const cycles = Doc.cycleList({ sessionID: session.id })
        expect(cycles).toHaveLength(1) // ← the bug: was 2 (one per assistant message)
        const c = cycles[0]
        expect(c.inputs).toHaveLength(1)
        expect(c.inputs[0].prompt).toBe("do the thing")
        expect(c.response).toBe("final answer") // empty step skipped, joined
        expect(c.assistantMessageID).toBe("msg_a_step2") // last step
        expect(c.tokensInput).toBe(300) // 100 + 200 summed
        expect(c.tokensOutput).toBe(40) // 10 + 30
        expect(c.tokensReasoning).toBe(12) // 5 + 7
        expect(c.costTotal).toBeCloseTo(0.06) // 0.02 + 0.04
        expect(c.timeOutputStart).toBe(1100) // first step
        expect(c.timeCompleted).toBe(1500) // last step
        expect(c.ttftMs).toBe(100) // 1100 - 1000
        expect(c.status).toBe("completed")
      },
    })
  })

  test("doc submit transitions to sent and casts when all approve", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })

        const aliceEvents: Doc.SubmitEvent[] = []
        const stopA = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => aliceEvents.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        const bobEvents: Doc.SubmitEvent[] = []
        const stopB = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          peer: { send: (data) => bobEvents.push(JSON.parse(data) as Doc.SubmitEvent) },
        })

        const state = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })
        expect(state.status).toBe("pending")

        // Bob (the only outstanding approver) approves → all approved → sent.
        const sent = Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: bob.actorID,
          action: "approve",
        })
        expect(sent.status).toBe("sent")
        // Both participants must receive the terminal "sent" cast so their dialogs close.
        expect(aliceEvents.at(-1)?.type).toBe("sent")
        expect(bobEvents.at(-1)?.type).toBe("sent")

        stopA()
        stopB()
      },
    })
  })

  test("a stale zombie peer joins the vote but is reaped and removed, so the remaining consensus sends", async () => {
    spyOn(SessionPrompt, "prompt").mockImplementation(() => Promise.resolve(undefined as never))
    await using tmp = await tmpdir()
    try {
      await Instance.provide({
        directory: tmp.path,
        init: InstanceBootstrap,
        fn: async () => {
          await Project.fromDirectory(tmp.path)
          const session = await Session.create({})
          const { docID } = Doc.prompt(session.id)
          const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
          const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
          const ghost = Doc.actorUpsert({ sessionID: session.id, name: "Ghost" })

          const t0 = 1_000_000
          setSystemTime(t0)
          // All three have live submit sockets, but `ghost` is a half-open zombie tab that will
          // never answer a heartbeat ping (and thus never respond to the vote either).
          const aliceEvents: Doc.SubmitEvent[] = []
          let stopA!: ReturnType<typeof Doc.submitConnect>
          let stopB!: ReturnType<typeof Doc.submitConnect>
          let stopG!: ReturnType<typeof Doc.submitConnect>
          stopA = Doc.submitConnect({
            sessionID: session.id,
            docID,
            actorID: alice.actorID,
            peer: { send: (data) => aliceEvents.push(JSON.parse(data) as Doc.SubmitEvent), close: () => stopA() },
          })
          stopB = Doc.submitConnect({
            sessionID: session.id,
            docID,
            actorID: bob.actorID,
            peer: { send: () => {}, close: () => stopB() },
          })
          stopG = Doc.submitConnect({
            sessionID: session.id,
            docID,
            actorID: ghost.actorID,
            peer: { send: () => {}, close: () => stopG() },
          })

          // The zombie is still in the connected-peer set, so it DOES join the vote (dynamic
          // membership no longer cross-checks the requester's awareness snapshot)...
          const state = Doc.submitCreate({
            sessionID: session.id,
            docID,
            actorID: alice.actorID,
            prompt,
          })
          expect(state.actors.map((a) => a.actorID).sort()).toEqual(
            [alice.actorID, bob.actorID, ghost.actorID].sort(),
          )

          // ...and bob's approval alone cannot complete it while the ghost is a member.
          const partial = Doc.submitRespond({
            sessionID: session.id,
            submitID: state.submitID,
            actorID: bob.actorID,
            action: "approve",
          })
          expect(partial.status).toBe("pending")

          // Heartbeat reaps the silent zombie (alice/bob pong, ghost doesn't)...
          setSystemTime(t0 + 3_000)
          Doc.heartbeatSweep()
          stopA.pong()
          stopB.pong()
          setSystemTime(t0 + 6_000)
          Doc.heartbeatSweep()

          // ...its leave-grace passes and it leaves the vote with its seat: alice and bob already
          // agreed, so the vote sends right away.
          setSystemTime(t0 + 6_000 + 10_100)
          Doc.leaveSweep()
          const sent = aliceEvents.findLast((event) => event.type === "sent")!.state
          expect(sent.status).toBe("sent")
          expect(sent.actors.map((a) => a.actorID)).not.toContain(ghost.actorID)

          stopA()
          stopB()
        },
      })
    } finally {
      setSystemTime()
    }
  }, 15_000)

  test("question draft relays shared answers: single is LWW, multi toggles are commutative", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const requestID = "question_draft_1"

        const seen: Doc.QuestionChannelEvent[] = []
        const stopA = Doc.questionDraftConnect({
          sessionID: session.id,
          requestID,
          actorID: alice.actorID,
          peer: { send: (data) => seen.push(JSON.parse(data) as Doc.QuestionChannelEvent) },
        })
        const stopB = Doc.questionDraftConnect({
          sessionID: session.id,
          requestID,
          actorID: bob.actorID,
          peer: { send: () => {} },
        })

        // Single-choice: latest pick wins outright.
        Doc.questionDraftApply({ sessionID: session.id, requestID, op: { kind: "single", q: 0, value: "A" } })
        Doc.questionDraftApply({ sessionID: session.id, requestID, op: { kind: "single", q: 0, value: "B" } })
        const afterSingle = seen.filter((e) => e.type === "draft").at(-1)?.draft
        expect(afterSingle?.answers[0]).toEqual(["B"])

        // Multi-choice: independent toggles both land; toggling off removes only that label.
        Doc.questionDraftApply({ sessionID: session.id, requestID, op: { kind: "toggle", q: 1, label: "X", on: true } })
        Doc.questionDraftApply({ sessionID: session.id, requestID, op: { kind: "toggle", q: 1, label: "Y", on: true } })
        expect(seen.filter((e) => e.type === "draft").at(-1)?.draft?.answers[1]).toEqual(["X", "Y"])
        Doc.questionDraftApply({ sessionID: session.id, requestID, op: { kind: "toggle", q: 1, label: "X", on: false } })
        const afterMulti = seen.filter((e) => e.type === "draft").at(-1)?.draft
        expect(afterMulti?.answers[1]).toEqual(["Y"])
        expect(afterMulti?.rev).toBe(5)

        // A late joiner gets the current draft snapshot immediately on connect.
        const late: Doc.QuestionChannelEvent[] = []
        const stopC = Doc.questionDraftConnect({
          sessionID: session.id,
          requestID,
          actorID: bob.actorID,
          peer: { send: (data) => late.push(JSON.parse(data) as Doc.QuestionChannelEvent) },
        })
        expect(late.find((e) => e.type === "draft")?.draft?.answers[0]).toEqual(["B"])

        stopA()
        stopB()
        stopC()
      },
    })
  })

  test("question presence is snapshotted to late joiners and GC'd on resolve", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const requestID = "question_presence_1"

        const stopA = Doc.questionDraftConnect({
          sessionID: session.id,
          requestID,
          actorID: alice.actorID,
          peer: { send: () => {} },
        })
        Doc.questionPresenceSet({
          sessionID: session.id,
          requestID,
          entry: { actorID: alice.actorID, name: "Alice", color: "#fff", qIndex: 0, selection: ["A"], customFocused: false },
        })

        const late: Doc.QuestionChannelEvent[] = []
        const stopB = Doc.questionDraftConnect({
          sessionID: session.id,
          requestID,
          actorID: "actor_late" as never,
          peer: { send: (data) => late.push(JSON.parse(data) as Doc.QuestionChannelEvent) },
        })
        const presence = late.find((e) => e.type === "presence")?.presence
        expect(presence?.[0]?.actorID).toBe(alice.actorID)
        expect(presence?.[0]?.selection).toEqual(["A"])

        // Resolving the question clears the shared state.
        Doc.questionDraftReset(requestID)
        const after: Doc.QuestionChannelEvent[] = []
        const stopC = Doc.questionDraftConnect({
          sessionID: session.id,
          requestID,
          actorID: "actor_late2" as never,
          peer: { send: (data) => after.push(JSON.parse(data) as Doc.QuestionChannelEvent) },
        })
        expect(after.find((e) => e.type === "draft")).toBeUndefined()

        stopA()
        stopB()
        stopC()
      },
    })
  })

  test("stop vote routes through the doc submit socket and cancels on consensus", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })

        // Both connect via the SAME doc submit socket used for sends — stop votes reuse it.
        const events: Doc.SubmitEvent[] = []
        const stopA = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => events.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        const stopB = Doc.submitConnect({ sessionID: session.id, docID, actorID: bob.actorID, peer: { send: () => {} } })
        await working(session.id)

        const state = Doc.stopSubmitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
        })
        expect(state.status).toBe("pending")
        expect(state.targetKind).toBe("stop")
        expect(state.targetID).toBe(docID)
        expect(events[0]?.type).toBe("created")

        // While a stop vote runs, a new send (a steer into the run being stopped) is refused — only one
        // consent dialog can be on screen, so the two must never be pending together.
        expect(() =>
          Doc.submitCreate({
            sessionID: session.id,
            docID,
            actorID: bob.actorID,
            actorIDs: [alice.actorID, bob.actorID],
            prompt,
          }),
        ).toThrow(Doc.VoteConflictError)

        // Bob approves the stop → consensus → sent (send() calls SessionPrompt.cancel; no-op when idle).
        const sent = Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: bob.actorID,
          action: "approve",
        })
        expect(sent.status).toBe("sent")
        expect(events.some((e) => e.type === "sent" && e.state.submitID === state.submitID)).toBe(true)

        stopA()
        stopB()
      },
    })
  })

  test("a stop vote cancels the pending send vote it overtakes", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })

        const events: Doc.SubmitEvent[] = []
        const stopA = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => events.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        const stopB = Doc.submitConnect({ sessionID: session.id, docID, actorID: bob.actorID, peer: { send: () => {} } })

        // Alice steers the running AI; the send waits for Bob.
        const send = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })
        expect(send.status).toBe("pending")

        // Bob hits stop while the AI runs: stopping is never blocked, it takes the steer's place.
        await working(session.id)
        const stop = Doc.stopSubmitCreate({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          actorIDs: [alice.actorID, bob.actorID],
        })
        expect(stop.status).toBe("pending")

        const cancelled = events.find((e) => e.type === "cancelled" && e.state.submitID === send.submitID)
        expect(cancelled?.state.status).toBe("cancelled")
        expect(cancelled?.state.cancelledBy?.actorID).toBe(bob.actorID)
        // The server says why, so clients do not have to infer it from the stop vote that follows.
        expect(cancelled?.state.cancelReason).toBe("stop")
        // The cancel is announced before the stop vote, so clients end the old dialog first.
        const order = events.map((e) => `${e.type}:${e.state.submitID}`)
        expect(order.indexOf(`cancelled:${send.submitID}`)).toBeLessThan(order.indexOf(`created:${stop.submitID}`))

        // The steer is gone for good: approving it now answers with its terminal state.
        const late = Doc.submitRespond({
          sessionID: session.id,
          submitID: send.submitID,
          actorID: bob.actorID,
          action: "approve",
        })
        expect(late.status).toBe("cancelled")
        // The reason is stored with the vote, so every later read says the same as the live cast.
        expect(late.cancelReason).toBe("stop")

        // Alice's connection blips and comes back while the stop vote is pending: she is told her send
        // was dropped (with its reason) before she is shown the stop vote.
        const replay: Doc.SubmitEvent[] = []
        const again = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => replay.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        expect(replay.map((e) => `${e.type}:${e.state.submitID}`)).toEqual([
          `cancelled:${send.submitID}`,
          `created:${stop.submitID}`,
        ])
        expect(replay[0]!.state.cancelReason).toBe("stop")
        again()

        // The stop goes through while Alice is away again. When she comes back there is no live vote, and
        // the latest ending is the stop's — she must still hear that her send was dropped, ahead of it, or
        // her send dialog would sit on "waiting" and then claim a timeout.
        stopA()
        for (const actor of [alice, bob])
          Doc.submitRespond({ sessionID: session.id, submitID: stop.submitID, actorID: actor.actorID, action: "approve" })
        const after: Doc.SubmitEvent[] = []
        const back = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => after.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        expect(after.map((e) => `${e.type}:${e.state.submitID}`)).toEqual([
          `cancelled:${send.submitID}`,
          `sent:${stop.submitID}`,
        ])
        expect(after[0]!.state.cancelReason).toBe("stop")
        back()

        // A vote started after the stop makes the drop old news: it is not replayed in front of it.
        const next = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })
        const later: Doc.SubmitEvent[] = []
        const third = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => later.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        expect(later.map((e) => `${e.type}:${e.state.submitID}`)).toEqual([`created:${next.submitID}`])
        third()

        stopB()
        stopB()
      },
    })
  })

  test("a reconnect does not replay a send an earlier, rejected stop vote dropped", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const stopA = Doc.submitConnect({ sessionID: session.id, docID, actorID: alice.actorID, peer: { send: () => {} } })
        const stopB = Doc.submitConnect({ sessionID: session.id, docID, actorID: bob.actorID, peer: { send: () => {} } })
        const both = [alice.actorID, bob.actorID]

        // Alice steers, Bob's first stop drops the steer, and Alice rejects that stop. She has seen the drop.
        const send = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, actorIDs: both, prompt })
        await working(session.id)
        const first = Doc.stopSubmitCreate({ sessionID: session.id, docID, actorID: bob.actorID, actorIDs: both })
        const dropped = Doc.submitRespond({
          sessionID: session.id,
          submitID: send.submitID,
          actorID: bob.actorID,
          action: "approve",
        })
        expect(dropped.cancelReason).toBe("stop")
        Doc.submitRespond({ sessionID: session.id, submitID: first.submitID, actorID: alice.actorID, action: "cancel" })

        // Bob asks to stop again. This stop dropped nothing — even within the same millisecond, which
        // a timestamp comparison could not tell apart from the first stop's drop.
        const second = Doc.stopSubmitCreate({ sessionID: session.id, docID, actorID: bob.actorID, actorIDs: both })
        expect(second.status).toBe("pending")

        // Alice reloads: she is shown the new stop vote, not the old drop a second time.
        const replay: Doc.SubmitEvent[] = []
        const again = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => replay.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        expect(replay.map((e) => `${e.type}:${e.state.submitID}`)).toEqual([`created:${second.submitID}`])
        again()

        stopA()
        stopB()
      },
    })
  })

  // Frozen: every row shares one timestamp, so "the newest vote the peer was in" can be the dropped send
  // itself rather than the stop that dropped it (what CI hit). Both must keep the drop untold.
  test.each([
    ["a running clock", false],
    ["a frozen clock", true],
  ])("a reconnect does not replay an old drop when a stop passed without the peer, with %s", async (_, frozen) => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const stopA = Doc.submitConnect({ sessionID: session.id, docID, actorID: alice.actorID, peer: { send: () => {} } })
        const stopB = Doc.submitConnect({ sessionID: session.id, docID, actorID: bob.actorID, peer: { send: () => {} } })
        const both = [alice.actorID, bob.actorID]

        // Alice steers, Bob's first stop drops the steer, and Alice rejects that stop. She has seen the drop.
        const send = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, actorIDs: both, prompt })
        await working(session.id)
        if (frozen) setSystemTime(Date.now())
        const first = Doc.stopSubmitCreate({ sessionID: session.id, docID, actorID: bob.actorID, actorIDs: both })
        Doc.submitRespond({ sessionID: session.id, submitID: send.submitID, actorID: bob.actorID, action: "approve" })
        Doc.submitRespond({ sessionID: session.id, submitID: first.submitID, actorID: alice.actorID, action: "cancel" })

        // Alice drops offline, and Bob's next stop passes on his own: Alice is not part of it.
        stopA()
        const second = Doc.stopSubmitCreate({ sessionID: session.id, docID, actorID: bob.actorID, actorIDs: [bob.actorID] })
        expect(second.status).toBe("sent")

        // Alice comes back. The newest vote she was in is the rejected first stop, but it is no longer the
        // latest vote here, so its drop is old news and is not told again.
        const replay: Doc.SubmitEvent[] = []
        const again = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => replay.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        expect(replay.map((e) => e.state.submitID)).not.toContain(send.submitID)
        again()

        stopB()
      },
    })
  })

  test("a peer away while a stop passed without it still hears that its send was dropped", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const stopA = Doc.submitConnect({ sessionID: session.id, docID, actorID: alice.actorID, peer: { send: () => {} } })
        const stopB = Doc.submitConnect({ sessionID: session.id, docID, actorID: bob.actorID, peer: { send: () => {} } })
        const both = [alice.actorID, bob.actorID]

        // Alice steers, then drops offline. Bob's stop passes on his own and drops her steer.
        const send = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, actorIDs: both, prompt })
        await working(session.id)
        stopA()
        const stop = Doc.stopSubmitCreate({ sessionID: session.id, docID, actorID: bob.actorID, actorIDs: [bob.actorID] })
        expect(stop.status).toBe("sent")

        // Alice comes back. She was not in the stop vote, so the newest vote she was in is her dropped
        // steer — and its stop is still the latest vote, so she must hear it was dropped, and why.
        const replay: Doc.SubmitEvent[] = []
        const again = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => replay.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        expect(replay.map((e) => `${e.type}:${e.state.submitID}`)).toEqual([`cancelled:${send.submitID}`])
        expect(replay[0]!.state.cancelReason).toBe("stop")
        again()

        stopB()
      },
    })
  })

  test("a peer reconnecting late into a still-open stop vote hears that its send was dropped", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const stopA = Doc.submitConnect({ sessionID: session.id, docID, actorID: alice.actorID, peer: { send: () => {} } })
        const stopB = Doc.submitConnect({ sessionID: session.id, docID, actorID: bob.actorID, peer: { send: () => {} } })
        const both = [alice.actorID, bob.actorID]

        // Alice steers; Bob's stop opens with both of them in it and drops her steer. Her connection
        // misses that, and she is back only after the replay window — the stop vote is still open.
        const send = Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, actorIDs: both, prompt })
        await working(session.id)
        const stop = Doc.stopSubmitCreate({ sessionID: session.id, docID, actorID: bob.actorID, actorIDs: both })
        expect(stop.status).toBe("pending")
        setSystemTime(new Date(Date.now() + 20_000))

        const replay: Doc.SubmitEvent[] = []
        const again = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => replay.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        expect(replay.map((e) => `${e.type}:${e.state.submitID}`)).toEqual([
          `cancelled:${send.submitID}`,
          `created:${stop.submitID}`,
        ])
        again()

        setSystemTime()
        stopA()
        stopB()
      },
    })
  })

  test("a stop vote closes once the AI finishes on its own, so sending is open again", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const events: Doc.SubmitEvent[] = []
        const stopA = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => events.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        const stopB = Doc.submitConnect({ sessionID: session.id, docID, actorID: bob.actorID, peer: { send: () => {} } })
        // Drive the settle window by hand instead of sleeping through real time.
        const timers = new Map<number, () => void>()
        let next = 0
        const fire = () => {
          const due = [...timers.values()]
          timers.clear()
          for (const fn of due) fn()
        }
        const manual = {
          set: (fn: () => void) => {
            timers.set(++next, fn)
            return next
          },
          clear: (handle: unknown) => void timers.delete(handle as number),
        }
        await Doc.withSettleTimer(manual, async () => {
          await working(session.id)

          const stop = Doc.stopSubmitCreate({
            sessionID: session.id,
            docID,
            actorID: alice.actorID,
            actorIDs: [alice.actorID, bob.actorID],
          })
          expect(stop.status).toBe("pending")

          // A run that ends and starts again right away (loop() re-running for an unread steer) leaves
          // the vote alone: the busy event cancels the settle timer before it can fire.
          await idle(session.id)
          expect(timers.size).toBe(1)
          await working(session.id)
          expect(timers.size).toBe(0)
          fire()
          expect(events.some((e) => e.type === "cancelled" && e.state.submitID === stop.submitID)).toBe(false)

          // The run ends by itself and stays idle through the window: nothing is left to stop.
          await idle(session.id)
          fire()
          const closed = events.find((e) => e.type === "cancelled" && e.state.submitID === stop.submitID)
          expect(closed?.state.targetKind).toBe("stop")
          expect(closed?.state.cancelReason).toBeUndefined()
        })

        // ...so a send goes through instead of being refused until the stale vote expires.
        const send = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })
        expect(send.status).toBe("pending")

        stopA()
        stopB()
      },
    })
  })

  test("a send in the moment after the AI goes idle still waits for the open stop vote", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const events: Doc.SubmitEvent[] = []
        const stopA = Doc.submitConnect({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          peer: { send: (data) => events.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        const stopB = Doc.submitConnect({ sessionID: session.id, docID, actorID: bob.actorID, peer: { send: () => {} } })
        // Hold the settle window open: the session is idle but may start again right away.
        const timers = new Map<number, () => void>()
        let next = 0
        const manual = {
          set: (fn: () => void) => {
            timers.set(++next, fn)
            return next
          },
          clear: (handle: unknown) => void timers.delete(handle as number),
        }
        await Doc.withSettleTimer(manual, async () => {
          await working(session.id)
          const stop = Doc.stopSubmitCreate({
            sessionID: session.id,
            docID,
            actorID: bob.actorID,
            actorIDs: [alice.actorID, bob.actorID],
          })
          expect(stop.status).toBe("pending")
          await idle(session.id)
          expect(timers.size).toBe(1)

          // A run can restart inside this window (loop() answering an unread prompt), so the stop vote is
          // still needed: the send waits, and neither the send nor a reconnect closes the vote.
          expect(() =>
            Doc.submitCreate({ sessionID: session.id, docID, actorID: alice.actorID, actorIDs: [alice.actorID], prompt }),
          ).toThrow()
          const again = Doc.submitConnect({ sessionID: session.id, docID, actorID: alice.actorID, peer: { send: () => {} } })
          again()
          expect(events.some((e) => e.type === "cancelled" && e.state.submitID === stop.submitID)).toBe(false)

          for (const fn of timers.values()) fn()
          timers.clear()
        })
        stopA()
        stopB()
      },
    })
  })

  test("a stop vote left open when the instance went down does not keep blocking sends", async () => {
    await using tmp = await tmpdir()
    let ids = { session: "", docID: "", alice: "" }
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const stopA = Doc.submitConnect({ sessionID: session.id, docID, actorID: alice.actorID, peer: { send: () => {} } })
        const stopB = Doc.submitConnect({ sessionID: session.id, docID, actorID: bob.actorID, peer: { send: () => {} } })
        await working(session.id)
        const stop = Doc.stopSubmitCreate({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          actorIDs: [alice.actorID, bob.actorID],
        })
        expect(stop.status).toBe("pending")
        ids = { session: session.id, docID, alice: alice.actorID }
        stopA()
        stopB()
        // The run is cut off with the instance, so no idle event will ever settle the stop vote.
        await Instance.dispose()
      },
    })
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        expect(Doc.isRunning(ids.session as never)).toBe(false)
        // Coming back, Alice is not joined to the leftover vote (no stop dialog for nothing to stop).
        const events: Doc.SubmitEvent[] = []
        const again = Doc.submitConnect({
          sessionID: ids.session as never,
          docID: ids.docID as never,
          actorID: ids.alice as never,
          peer: { send: (data) => events.push(JSON.parse(data) as Doc.SubmitEvent) },
        })
        expect(events.some((e) => e.type === "created" && e.state.targetKind === "stop")).toBe(false)
        again()
        // Nothing runs, so there is nothing to stop: the leftover vote must not refuse the send.
        const send = Doc.submitCreate({
          sessionID: ids.session as never,
          docID: ids.docID as never,
          actorID: ids.alice as never,
          actorIDs: [ids.alice as never],
          prompt,
        })
        expect(send.targetKind).toBe("doc")
      },
    })
  })

  test("a stop vote left open in another team conversation does not block this one's send", async () => {
    await using tmp = await tmpdir()
    let ids = { other: "", here: "", docID: "", alice: "" }
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        // Two conversations of one team (same folder) share the consent dialog and its one-vote rule.
        const other = await Session.create({})
        const here = await Session.create({})
        const otherDoc = Doc.prompt(other.id).docID
        const { docID } = Doc.prompt(here.id)
        const alice = Doc.actorUpsert({ sessionID: other.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: other.id, name: "Bob" })
        const stopA = Doc.submitConnect({ sessionID: other.id, docID: otherDoc, actorID: alice.actorID, peer: { send: () => {} } })
        const stopB = Doc.submitConnect({ sessionID: other.id, docID: otherDoc, actorID: bob.actorID, peer: { send: () => {} } })
        await working(other.id)
        const stop = Doc.stopSubmitCreate({
          sessionID: other.id,
          docID: otherDoc,
          actorID: bob.actorID,
          actorIDs: [alice.actorID, bob.actorID],
        })
        expect(stop.status).toBe("pending")
        ids = { other: other.id, here: here.id, docID, alice: alice.actorID }
        stopA()
        stopB()
        await Instance.dispose()
      },
    })
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        Doc.actorUpsert({ sessionID: ids.here as never, name: "Alice" })
        // The other conversation's AI is not running any more, so its stop vote has nothing to stop and
        // must not hold up a send in this conversation.
        const send = Doc.submitCreate({
          sessionID: ids.here as never,
          docID: ids.docID as never,
          actorID: ids.alice as never,
          actorIDs: [ids.alice as never],
          prompt,
        })
        expect(send.targetKind).toBe("doc")
      },
    })
  })

  test("a peer whose socket opens outside an instance context still gets a stale stop vote closed", async () => {
    await using tmp = await tmpdir()
    let ids = { session: "", docID: "", alice: "", stop: "" }
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const stopA = Doc.submitConnect({ sessionID: session.id, docID, actorID: alice.actorID, peer: { send: () => {} } })
        const stopB = Doc.submitConnect({ sessionID: session.id, docID, actorID: bob.actorID, peer: { send: () => {} } })
        await working(session.id)
        const stop = Doc.stopSubmitCreate({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          actorIDs: [alice.actorID, bob.actorID],
        })
        expect(stop.status).toBe("pending")
        ids = { session: session.id, docID, alice: alice.actorID, stop: stop.submitID }
        stopA()
        stopB()
        await Instance.dispose()
      },
    })

    // A WebSocket's open callback can run outside the request's instance context. The stale vote is then
    // closed from the session's own instance, a moment after the peer joined — and the peer is told.
    const events: Doc.SubmitEvent[] = []
    const again = Doc.submitConnect({
      sessionID: ids.session as never,
      docID: ids.docID as never,
      actorID: ids.alice as never,
      peer: { send: (data) => events.push(JSON.parse(data) as Doc.SubmitEvent) },
    })
    const closed = () => events.find((e) => e.type === "cancelled" && e.state.submitID === ids.stop)
    for (let i = 0; i < 2000 && !closed(); i++) await Bun.sleep(1)
    expect(closed()?.state.targetKind).toBe("stop")
    again()
  })

  test("an instance shutting down forgets the sessions it saw running", async () => {
    await using tmp = await tmpdir()
    let sessionID = ""
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        sessionID = session.id
        await working(session.id)
        // Shutdown can cut a run off before its idle event gets out.
        await Instance.dispose()
      },
    })
    // A stale "running" would make every later stop on this session open a vote nothing settles.
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        expect(Doc.isRunning(sessionID as never)).toBe(false)
      },
    })
  })

  test("stopping a session whose AI is not running goes through without a vote", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const stopA = Doc.submitConnect({ sessionID: session.id, docID, actorID: alice.actorID, peer: { send: () => {} } })
        const stopB = Doc.submitConnect({ sessionID: session.id, docID, actorID: bob.actorID, peer: { send: () => {} } })

        // Bob sees an idle screen and starts an ordinary send.
        const before = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })
        expect(before.status).toBe("pending")

        // Alice's screen still shows "working" (an unfinished answer was left behind) but nothing runs.
        const stop = Doc.stopSubmitCreate({
          sessionID: session.id,
          docID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
        })
        // Sent at once — the cancel's recovery path unsticks the screen — and nobody's sends are held up:
        // with nothing running there is no steer to drop, so Bob's send is still open.
        expect(stop.status).toBe("sent")
        const send = Doc.submitCreate({
          sessionID: session.id,
          docID,
          actorID: bob.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          prompt,
        })
        expect(send.submitID).toBe(before.submitID)
        expect(send.status).toBe("pending")

        stopA()
        stopB()
      },
    })
  })

  test("a failing cycle refresh neither undoes the consent link nor stops the send", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const { docID } = Doc.prompt(session.id)
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const refresh = spyOn(CycleRecorder, "refresh").mockImplementation(() => {
          throw new Error("recorder broke")
        })
        try {
          // Solo: no vote to wait for, the send dispatches straight away (noReply keeps the AI out).
          const state = Doc.submitCreate({
            sessionID: session.id,
            docID,
            actorID: alice.actorID,
            prompt,
          })
          expect(state.status).toBe("sent")
          const linked = () =>
            Database.use((db) =>
              db
                .select({ id: DocSubmitTable.user_message_id })
                .from(DocSubmitTable)
                .where(eq(DocSubmitTable.id, state.submitID as never))
                .get(),
            )?.id
          const deadline = Date.now() + 3000
          while (!linked() && Date.now() < deadline) await Bun.sleep(10)
          expect(refresh).toHaveBeenCalled()
          expect(linked()).toBeTruthy()
        } finally {
          refresh.mockRestore()
        }
      },
    })
  })

  test("question submit route is mounted and validates input", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const app = Server.Default()
        const dir = encodeURIComponent(tmp.path)

        // Empty body → the route is reached and Zod validation rejects it (400), not a 404/fallback.
        const bad = await app.request(`/session/${session.id}/question/submit?directory=${dir}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        })
        expect(bad.status).toBe(400)

        // Valid body → the generalized machine creates a question vote and returns its state.
        const ok = await app.request(`/session/${session.id}/question/submit?directory=${dir}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            requestID: "question_route_1",
            actorID: alice.actorID,
            actorIDs: [alice.actorID],
            payload: { requestID: "question_route_1", answers: [["A"]] },
          }),
        })
        expect(ok.status).toBe(200)
        const state = (await ok.json()) as Doc.SubmitState
        expect(state.targetKind).toBe("question")
        expect(state.targetID).toBe("question_route_1")
      },
    })
  })

  test("question consent vote keys on requestID and resolves once all approve", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: InstanceBootstrap,
      fn: async () => {
        await Project.fromDirectory(tmp.path)
        const session = await Session.create({})
        const alice = Doc.actorUpsert({ sessionID: session.id, name: "Alice" })
        const bob = Doc.actorUpsert({ sessionID: session.id, name: "Bob" })
        const requestID = "question_vote_1"

        const events: Doc.SubmitEvent[] = []
        const stop = Doc.questionSubmitConnect({
          sessionID: session.id,
          requestID,
          actorID: bob.actorID,
          peer: { send: (data) => events.push(JSON.parse(data) as Doc.SubmitEvent) },
        })

        const state = Doc.questionSubmitCreate({
          sessionID: session.id,
          requestID,
          actorID: alice.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          payload: { requestID, answers: [["B"]] },
        })
        expect(state.status).toBe("pending")
        expect(state.targetKind).toBe("question")
        expect(state.targetID).toBe(requestID)
        expect(events[0]?.type).toBe("created")

        // Concurrent create on the same request returns the same in-flight vote (pending-unique).
        const again = Doc.questionSubmitCreate({
          sessionID: session.id,
          requestID,
          actorID: bob.actorID,
          actorIDs: [alice.actorID, bob.actorID],
          payload: { requestID, answers: [["B"]] },
        })
        expect(again.submitID).toBe(state.submitID)

        // Bob approves → all approved → sent (send() calls Question.reply; no pending request just warns).
        const sent = Doc.submitRespond({
          sessionID: session.id,
          submitID: state.submitID,
          actorID: bob.actorID,
          action: "approve",
        })
        expect(sent.status).toBe("sent")
        expect(events.at(-1)?.type).toBe("sent")

        stop()
      },
    })
  })
})
