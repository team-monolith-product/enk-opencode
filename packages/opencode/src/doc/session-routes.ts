import { Hono } from "hono"
import { describeRoute, validator, resolver } from "hono-openapi"
import { upgradeWebSocket } from "hono/bun"
import z from "zod"
import { Doc } from "./index"
import { ActorID, DocID, SubmitID } from "./schema"
import { SessionID } from "@/session/schema"
import { errors } from "../server/error"
import { Viewer } from "../server/viewer"
import { HistorySync } from "@/enk/history-sync"
import { failures, ok } from "../server/enk-responses"
import { Question } from "@/question"

// Client reply to a server heartbeat ping (see Doc heartbeat). Cheap string check avoids JSON.parse
// on the hot path; the only inbound control message on these channels is the pong.
function isPong(data: string) {
  return data.includes('"pong"')
}


async function foreignQuestion(req: Request, sessionID: string, requestID: string) {
  if (!Viewer.is(req)) return false
  const pending = await Question.list()
  return !pending.some((item) => String(item.id) === requestID && String(item.sessionID) === sessionID)
}

export const SessionDocRoutes = () =>
  new Hono()
    .get(
      "/:sessionID/prompt-doc",
      describeRoute({
        summary: "Get session prompt doc",
        description: "Get or create the collaborative prompt doc for a session.",
        operationId: "session.promptDoc",
        responses: {
          200: {
            description: "Prompt doc",
            content: {
              "application/json": {
                schema: resolver(Doc.PromptDocInfo),
              },
            },
          },
          ...errors(404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      async (c) => {
        const sessionID = c.req.valid("param").sessionID
        if (!Viewer.is(c.req.raw)) return c.json(Doc.prompt(sessionID))
        const existing = Doc.findPrompt(sessionID)
        if (!existing) return c.json({ error: "readonly viewer" }, 403)
        return c.json(existing)
      },
    )
    .post(
      "/:sessionID/prompt-doc/advance",
      describeRoute({
        summary: "Advance session prompt doc",
        description:
          "Create a new collaborative prompt doc for the session.",
        operationId: "session.promptDoc.advance",
        responses: {
          200: {
            description: "New prompt doc",
            content: {
              "application/json": {
                schema: resolver(Doc.PromptDocInfo),
              },
            },
          },
          ...errors(404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator("json", z.object({ clientID: z.string().optional() }).optional()),
      async (c) => {
        const json = c.req.valid("json")
        return c.json(
          Doc.promptAdvance({
            sessionID: c.req.valid("param").sessionID,
            clientID: json?.clientID,
          }),
        )
      },
    )
    .post(
      "/:sessionID/prompt-doc/ready",
      describeRoute({
        summary: "Activate session prompt doc",
        description:
          "Mark a collaborative prompt doc as ready for the session and notify connected clients to switch.",
        operationId: "session.promptDoc.ready",
        responses: {
          200: {
            description: "Ready prompt doc",
            content: {
              "application/json": {
                schema: resolver(Doc.PromptDocInfo),
              },
            },
          },
          ...errors(404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator("json", z.object({ docID: DocID.zod, clientID: z.string().optional(), init: z.boolean().optional() })),
      async (c) => {
        const json = c.req.valid("json")
        return c.json(
          Doc.promptReady({
            sessionID: c.req.valid("param").sessionID,
            docID: json.docID,
            clientID: json.clientID,
            init: json.init,
          }),
        )
      },
    )
    .post(
      "/:sessionID/prompt-doc/submit",
      describeRoute({
        summary: "Create prompt doc submit approval",
        description: "Create a collaborative prompt doc submit approval request.",
        operationId: "session.promptDoc.submit",
        responses: {
          200: {
            description: "Submit approval state",
            content: {
              "application/json": {
                schema: resolver(Doc.SubmitState),
              },
            },
          },
          ...errors(400, 404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator("json", Doc.SubmitCreateInput.omit({ sessionID: true })),
      async (c) => {
        return c.json(
          Doc.submitCreate({
            ...c.req.valid("json"),
            sessionID: c.req.valid("param").sessionID,
          }),
        )
      },
    )
    .post(
      "/:sessionID/prompt-doc/stop",
      describeRoute({
        summary: "Create AI-response stop approval",
        description: "Create a collaborative consent vote to stop the session's in-flight AI response.",
        operationId: "session.promptDoc.stop",
        responses: {
          200: {
            description: "Submit approval state",
            content: { "application/json": { schema: resolver(Doc.SubmitState) } },
          },
          ...errors(400, 404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator("json", Doc.StopSubmitCreateInput.omit({ sessionID: true })),
      async (c) => {
        return c.json(
          Doc.stopSubmitCreate({
            ...c.req.valid("json"),
            sessionID: c.req.valid("param").sessionID,
          }),
        )
      },
    )
    .post(
      "/:sessionID/prompt-doc/clear",
      describeRoute({
        summary: "Create session clear approval",
        description: "Create a collaborative consent vote to clear (archive) the session.",
        operationId: "session.promptDoc.clear",
        responses: {
          200: {
            description: "Submit approval state",
            content: { "application/json": { schema: resolver(Doc.SubmitState) } },
          },
          ...errors(400, 404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator("json", Doc.ClearSubmitCreateInput.omit({ sessionID: true })),
      async (c) => {
        return c.json(
          Doc.clearSubmitCreate({
            ...c.req.valid("json"),
            sessionID: c.req.valid("param").sessionID,
          }),
        )
      },
    )
    .post(
      "/:sessionID/prompt-doc/rollback",
      describeRoute({
        summary: "Create rollback approval",
        description:
          "Create a collaborative consent vote to roll the project files back to a saved version. With nobody else connected the rollback runs right away.",
        operationId: "session.promptDoc.rollback",
        responses: { ...ok("Submit approval state", Doc.SubmitState), ...errors(400), ...failures(404, 409, 500) },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator("json", Doc.RollbackRequest.omit({ sessionID: true })),
      async (c) => {
        const input = { ...c.req.valid("json"), sessionID: c.req.valid("param").sessionID }
        const { target } = await HistorySync.check(input)
        return c.json(Doc.rollbackSubmitCreate({ ...input, target: { subject: target.subject, time: target.time } }))
      },
    )
    .post(
      "/:sessionID/prompt-doc/submit/:submitID/respond",
      describeRoute({
        summary: "Respond to prompt doc submit approval",
        description: "Approve or cancel a collaborative prompt doc submit approval request.",
        operationId: "session.promptDoc.submit.respond",
        responses: {
          200: {
            description: "Submit approval state",
            content: {
              "application/json": {
                schema: resolver(Doc.SubmitState),
              },
            },
          },
          ...errors(400, 404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod, submitID: SubmitID.zod })),
      validator("json", z.object({ actorID: ActorID.zod, action: z.enum(["approve", "cancel"]) })),
      async (c) => {
        const param = c.req.valid("param")
        return c.json(
          Doc.submitRespond({
            ...c.req.valid("json"),
            sessionID: param.sessionID,
            submitID: param.submitID,
          }),
        )
      },
    )
    .get(
      "/:sessionID/prompt-doc/submit/connect",
      describeRoute({
        summary: "Connect to prompt doc submit approvals",
        description: "WebSocket connection for prompt doc submit approval lifecycle events.",
        operationId: "session.promptDoc.submit.connect",
        responses: {
          200: {
            description: "Connected",
            content: {
              "application/json": {
                schema: resolver(z.boolean()),
              },
            },
          },
          ...errors(400, 404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator("query", z.object({ docID: DocID.zod, actorID: ActorID.zod, observer: z.coerce.boolean().optional() })),
      upgradeWebSocket(async (c) => {
        const param = z.object({ sessionID: SessionID.zod }).parse(c.req.param())
        const query = z
          .object({ docID: DocID.zod, actorID: ActorID.zod, observer: z.coerce.boolean().optional() })
          .parse(c.req.query())

        type Socket = {
          readyState: number
          send: (data: string) => void
          close: (code?: number, reason?: string) => void
        }

        const isSocket = (value: unknown): value is Socket => {
          if (!value || typeof value !== "object") return false
          if (!("readyState" in value)) return false
          if (!("send" in value) || typeof (value as { send?: unknown }).send !== "function") return false
          return typeof (value as { readyState?: unknown }).readyState === "number"
        }

        let handle: ((() => void) & { pong: () => void }) | undefined

        let unwatch: (() => void) | undefined
        return {
          onOpen(_event, ws) {
            const socket = ws.raw
            if (!isSocket(socket)) {
              ws.close()
              return
            }
            unwatch = Viewer.watch(c.req.raw, () => socket.close(4003, "viewer expired"))
            handle = Doc.submitConnect({
              sessionID: param.sessionID,
              docID: query.docID,
              actorID: query.actorID,
              observer: query.observer || Viewer.is(c.req.raw),
              peer: {
                send: (data) => {
                  if (socket.readyState === 1) socket.send(data)
                },
                close: () => socket.close(),
              },
            })
          },
          onMessage(event) {
            if (typeof event.data !== "string") return
            if (isPong(event.data)) handle?.pong()
          },
          onClose() {
            unwatch?.()
            handle?.()
          },
        }
      }),
    )
    .post(
      "/:sessionID/question/submit",
      describeRoute({
        summary: "Create question reply submit approval",
        description: "Create a collaborative consent vote to send an AI question reply (or dismiss).",
        operationId: "session.question.submit",
        responses: {
          200: {
            description: "Submit approval state",
            content: { "application/json": { schema: resolver(Doc.SubmitState) } },
          },
          ...errors(400, 404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator("json", Doc.QuestionSubmitCreateInput.omit({ sessionID: true })),
      async (c) => {
        return c.json(
          Doc.questionSubmitCreate({
            ...c.req.valid("json"),
            sessionID: c.req.valid("param").sessionID,
          }),
        )
      },
    )
    .post(
      "/:sessionID/question/submit/:submitID/respond",
      describeRoute({
        summary: "Respond to question reply submit approval",
        description: "Approve or cancel a collaborative question reply consent vote.",
        operationId: "session.question.submit.respond",
        responses: {
          200: {
            description: "Submit approval state",
            content: { "application/json": { schema: resolver(Doc.SubmitState) } },
          },
          ...errors(400, 404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod, submitID: SubmitID.zod })),
      validator("json", z.object({ actorID: ActorID.zod, action: z.enum(["approve", "cancel"]) })),
      async (c) => {
        const param = c.req.valid("param")
        return c.json(
          Doc.submitRespond({
            ...c.req.valid("json"),
            sessionID: param.sessionID,
            submitID: param.submitID,
          }),
        )
      },
    )
    .get(
      "/:sessionID/question/submit/connect",
      describeRoute({
        summary: "Connect to question reply submit approvals",
        description: "WebSocket connection for question reply consent vote lifecycle events.",
        operationId: "session.question.submit.connect",
        responses: {
          200: { description: "Connected", content: { "application/json": { schema: resolver(z.boolean()) } } },
          ...errors(400, 404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator("query", z.object({ requestID: z.string(), actorID: ActorID.zod, observer: z.coerce.boolean().optional() })),
      upgradeWebSocket(async (c) => {
        const param = z.object({ sessionID: SessionID.zod }).parse(c.req.param())
        const query = z
          .object({ requestID: z.string(), actorID: ActorID.zod, observer: z.coerce.boolean().optional() })
          .parse(c.req.query())

        type Socket = { readyState: number; send: (data: string) => void; close: (code?: number, reason?: string) => void }
        const isSocket = (value: unknown): value is Socket => {
          if (!value || typeof value !== "object") return false
          if (!("readyState" in value)) return false
          if (!("send" in value) || typeof (value as { send?: unknown }).send !== "function") return false
          return typeof (value as { readyState?: unknown }).readyState === "number"
        }

        const denied = await foreignQuestion(c.req.raw, param.sessionID, query.requestID)
        let handle: ((() => void) & { pong: () => void }) | undefined
        let unwatch: (() => void) | undefined
        return {
          onOpen(_event, ws) {
            const socket = ws.raw
            if (!isSocket(socket) || denied) {
              ws.close(4003, "readonly viewer")
              return
            }
            unwatch = Viewer.watch(c.req.raw, () => socket.close(4003, "viewer expired"))
            handle = Doc.questionSubmitConnect({
              sessionID: param.sessionID,
              requestID: query.requestID,
              actorID: query.actorID,
              observer: query.observer || Viewer.is(c.req.raw),
              peer: { send: (data) => { if (socket.readyState === 1) socket.send(data) }, close: () => socket.close() },
            })
          },
          onMessage(event) {
            if (typeof event.data !== "string") return
            if (isPong(event.data)) handle?.pong()
          },
          onClose() {
            unwatch?.()
            handle?.()
          },
        }
      }),
    )
    .get(
      "/:sessionID/question/draft/connect",
      describeRoute({
        summary: "Connect to question answer draft",
        description: "Bidirectional WebSocket for co-editing a shared question answer draft and presence.",
        operationId: "session.question.draft.connect",
        responses: {
          200: { description: "Connected", content: { "application/json": { schema: resolver(z.boolean()) } } },
          ...errors(400, 404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator("query", z.object({ requestID: z.string(), actorID: ActorID.zod })),
      upgradeWebSocket(async (c) => {
        const param = z.object({ sessionID: SessionID.zod }).parse(c.req.param())
        const query = z.object({ requestID: z.string(), actorID: ActorID.zod }).parse(c.req.query())

        type Socket = { readyState: number; send: (data: string) => void; close: (code?: number, reason?: string) => void }
        const isSocket = (value: unknown): value is Socket => {
          if (!value || typeof value !== "object") return false
          if (!("readyState" in value)) return false
          if (!("send" in value) || typeof (value as { send?: unknown }).send !== "function") return false
          return typeof (value as { readyState?: unknown }).readyState === "number"
        }

        // Inbound messages from the client: a draft op or a presence update.
        const Inbound = z.discriminatedUnion("type", [
          z.object({ type: z.literal("op"), op: Doc.QuestionDraftOp }),
          z.object({ type: z.literal("presence"), entry: Doc.QuestionPresenceEntry }),
        ])

        const viewer = Viewer.is(c.req.raw)
        const denied = await foreignQuestion(c.req.raw, param.sessionID, query.requestID)
        let handle: ((() => void) & { pong: () => void }) | undefined
        let unwatch: (() => void) | undefined
        return {
          onOpen(_event, ws) {
            const socket = ws.raw
            if (!isSocket(socket) || denied) {
              ws.close(4003, "readonly viewer")
              return
            }
            unwatch = Viewer.watch(c.req.raw, () => socket.close(4003, "viewer expired"))
            handle = Doc.questionDraftConnect({
              sessionID: param.sessionID,
              requestID: query.requestID,
              actorID: query.actorID,
              peer: { send: (data) => { if (socket.readyState === 1) socket.send(data) }, close: () => socket.close() },
              observer: viewer,
            })
          },
          onMessage(event) {
            if (typeof event.data !== "string") return
            if (isPong(event.data)) {
              handle?.pong()
              return
            }
            if (viewer) return
            let parsed: z.infer<typeof Inbound>
            try {
              parsed = Inbound.parse(JSON.parse(event.data))
            } catch {
              return
            }
            if (parsed.type === "op") {
              Doc.questionDraftApply({ sessionID: param.sessionID, requestID: query.requestID, op: parsed.op })
              return
            }
            Doc.questionPresenceSet({ sessionID: param.sessionID, requestID: query.requestID, entry: parsed.entry })
          },
          onClose() {
            unwatch?.()
            handle?.()
          },
        }
      }),
    )
    .get(
      "/:sessionID/env-request/draft/connect",
      describeRoute({
        summary: "Connect to env request value draft",
        description:
          "Bidirectional WebSocket for co-editing the name and value of a pending env request. Participants only — read-only viewers are refused. The draft is in-memory and discarded when the request resolves.",
        operationId: "session.envRequest.draft.connect",
        responses: {
          200: { description: "Connected", content: { "application/json": { schema: resolver(z.boolean()) } } },
          ...errors(400, 404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator("query", z.object({ requestID: z.string(), actorID: ActorID.zod, key: z.string() })),
      upgradeWebSocket(async (c) => {
        const param = z.object({ sessionID: SessionID.zod }).parse(c.req.param())
        const query = z
          .object({ requestID: z.string(), actorID: ActorID.zod, key: z.string() })
          .parse(c.req.query())

        type Socket = { readyState: number; send: (data: string) => void; close: (code?: number, reason?: string) => void }
        const isSocket = (value: unknown): value is Socket => {
          if (!value || typeof value !== "object") return false
          if (!("readyState" in value)) return false
          if (!("send" in value) || typeof (value as { send?: unknown }).send !== "function") return false
          return typeof (value as { readyState?: unknown }).readyState === "number"
        }

        const Inbound = z.discriminatedUnion("type", [
          z.object({ type: z.literal("op"), op: Doc.EnvDraftOp }),
          z.object({ type: z.literal("presence"), entry: Doc.EnvPresenceEntry }),
        ])

        let handle: ((() => void) & { pong: () => void }) | undefined
        let unwatch: (() => void) | undefined
        return {
          onOpen(_event, ws) {
            const socket = ws.raw
            if (!isSocket(socket)) {
              ws.close()
              return
            }
            unwatch = Viewer.watch(c.req.raw, () => socket.close(4003, "viewer expired"))
            // 참여자가 아니면 connect 가 소켓을 닫고 undefined 를 준다(관전자 차단).
            handle = Doc.envDraftConnect({
              sessionID: param.sessionID,
              requestID: query.requestID,
              actorID: query.actorID,
              key: query.key,
              peer: { send: (data) => { if (socket.readyState === 1) socket.send(data) }, close: () => socket.close() },
            })
          },
          onMessage(event) {
            if (typeof event.data !== "string") return
            if (isPong(event.data)) {
              handle?.pong()
              return
            }
            // 초안 조작은 값이 실려 있으므로 내용을 로그에 남기지 않는다.
            if (!handle) return
            let parsed: z.infer<typeof Inbound>
            try {
              parsed = Inbound.parse(JSON.parse(event.data))
            } catch {
              return
            }
            if (parsed.type === "op") {
              Doc.envDraftApply({
                sessionID: param.sessionID,
                requestID: query.requestID,
                key: query.key,
                op: parsed.op,
              })
              return
            }
            Doc.envPresenceSet({ sessionID: param.sessionID, requestID: query.requestID, entry: parsed.entry })
          },
          onClose() {
            unwatch?.()
            handle?.()
          },
        }
      }),
    )
    .post(
      "/:sessionID/actor",
      describeRoute({
        summary: "Register session actor",
        description: "Register or refresh a collaborative actor for a session.",
        operationId: "session.actor.upsert",
        responses: {
          200: {
            description: "Actor",
            content: {
              "application/json": {
                schema: resolver(Doc.ActorInfo),
              },
            },
          },
          ...errors(404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      validator(
        "json",
        z.object({
          actorID: ActorID.zod.optional(),
          userID: z.string().optional(),
          name: z.string().optional(),
          color: z.string().optional(),
          autoConsent: z.boolean().optional(),
        }),
      ),
      async (c) => {
        const param = c.req.valid("param")
        const body = c.req.valid("json")
        return c.json(
          Doc.actorUpsert({
            sessionID: param.sessionID,
            actorID: body.actorID,
            userID: body.userID,
            name: body.name,
            color: body.color,
            autoConsent: body.autoConsent,
          }),
        )
      },
    )
    .get(
      "/:sessionID/actor",
      describeRoute({
        summary: "List session actors",
        description: "List collaborative actors registered for a session.",
        operationId: "session.actor.list",
        responses: {
          200: {
            description: "Actors",
            content: {
              "application/json": {
                schema: resolver(Doc.ActorInfo.array()),
              },
            },
          },
          ...errors(404),
        },
      }),
      validator("param", z.object({ sessionID: SessionID.zod })),
      async (c) => {
        return c.json(Doc.actorList(c.req.valid("param").sessionID))
      },
    )
