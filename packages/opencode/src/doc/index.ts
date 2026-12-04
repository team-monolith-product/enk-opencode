import { eq, and, desc, inArray, ne, sql } from "drizzle-orm"
import z from "zod"
import { ulid } from "ulid"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { EnvRequest } from "@/env-request"
import { Question } from "@/question"
import { QuestionID } from "@/question/schema"
import { Session } from "@/session"
import { SessionID } from "@/session/schema"
import { SessionTable } from "@/session/session.sql"
import { SessionPrompt } from "@/session/prompt"
import { SessionStatus } from "@/session/status"
import { archiveSession } from "@/session/archive"
import { HistorySync } from "@/enk/history-sync"
import { Instance } from "@/project/instance"
import { Log } from "@/util/log"
import { Database, NotFoundError } from "@/storage/db"
import { Flag } from "@/flag/flag"
import { fn } from "@/util/fn"
import { Color } from "@/util/color"
import { NamedError } from "@opencode-ai/util/error"
import * as Room from "./room"
import * as CycleRecorder from "./cycle-recorder"
import { MSG_DOC, pack, unpack } from "./wire"
import {
  DocAssetTable,
  DocSubmitActorTable,
  DocSubmitTable,
  DocTable,
  DocUpdateTable,
  PromptCycleTable,
  PromptCycleInputTable,
  SessionActorTable,
  SessionPromptDocTable,
} from "./doc.sql"
import { ActorID, AssetID, CycleID, CycleInputID, DocID, SubmitID } from "./schema"

export namespace Doc {
  const COLORS = [
    "#e03131",
    "#c2255c",
    "#9c36b5",
    "#6741d9",
    "#3b5bdb",
    "#1971c2",
    "#0c8599",
    "#099268",
    "#2f9e44",
    "#66a80f",
    "#f08c00",
    "#e8590c",
  ]

  // How recently an actor must have been seen to "reserve" its color. Keeps the palette collision-free
  // among currently-active participants without ancient/test actors permanently consuming colors.
  const COLOR_WINDOW = 60 * 60 * 1000

  function color(id: string) {
    let h = 0
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
    return COLORS[Math.abs(h) % COLORS.length]!
  }

  // Choose a presence color so concurrent participants are visually distinct (dots/avatars).
  // - Keep `current` if it doesn't collide with another recently-active actor (stable across reconnects).
  // - Otherwise move to a free palette color (heals a pre-existing hash collision when one reconnects).
  // - Collision-free up to COLORS.length (12) active participants; beyond that, fall back to the stable
  //   hash color. The "recently active" window keeps stale/historical actors from hogging the palette.
  function pickColor(sessionID: SessionID, selfActorID: ActorID, current?: string, preferred?: string) {
    // A client-supplied valid hex (from `?user=id||name||color`) is an explicit choice — honor it
    // verbatim, bypassing palette/collision logic.
    if (Color.isValidHex(preferred)) return preferred
    const now = Date.now()
    const used = new Set(
      Database.use((db) => db.select().from(SessionActorTable).where(eq(SessionActorTable.session_id, sessionID)).all())
        .filter((row) => row.actor_id !== selfActorID && now - row.time_seen < COLOR_WINDOW)
        .map((row) => row.color),
    )
    if (current && !used.has(current)) return current
    return COLORS.find((item) => !used.has(item)) ?? current ?? color(selfActorID)
  }

  export const ActorInfo = z
    .object({
      actorID: ActorID.zod,
      sessionID: SessionID.zod,
      userID: z.string().optional(),
      name: z.string(),
      color: z.string(),
      autoConsent: z.boolean().optional(),
    })
    .meta({ ref: "SessionActor" })
  export type ActorInfo = z.infer<typeof ActorInfo>

  export const CycleAsset = z.object({
    assetID: z.string().optional(),
    mime: z.string(),
    filename: z.string().optional(),
    url: z.string().optional(), // omitted for inline data: attachments (blob not stored)
  })
  export type CycleAsset = z.infer<typeof CycleAsset>

  export const CycleStatus = z.enum(["running", "completed", "aborted", "error"]).meta({ ref: "PromptCycleStatus" })
  export type CycleStatus = z.infer<typeof CycleStatus>

  // One consented prompt that fed a cycle's run. Prompt text is verbatim, never summarized.
  export const CycleInput = z
    .object({
      id: CycleInputID.zod,
      docID: DocID.zod.nullable(), // null for non-doc prompts
      submitID: SubmitID.zod.nullable(),
      // [self] for a solo doc send, [a,b,...] for multi-party consent, null for normal prompts.
      actorIDs: z.array(ActorID.zod).nullable(),
      // Who pressed send: submit creator (multi-party) or the lone sender (solo); null for normal.
      initiatorActorID: ActorID.zod.nullable(),
      seq: z.number(),
      prompt: z.string(),
      assets: z.array(CycleAsset).nullable(),
      actorCount: z.number(),
      userMessageID: z.string().nullable(),
      timeCreated: z.number(),
      timeConsented: z.number().nullable(), // doc mode only
      consentMs: z.number().nullable(), // doc mode only
    })
    .meta({ ref: "PromptCycleInput" })
  export type CycleInput = z.infer<typeof CycleInput>

  // A full AI run: the input prompt(s) through to one reply (or stop). Token/cost are the
  // run's single total. `inputs` holds the prompt that started the run, then every prompt that
  // joined it while it ran (followup "steer", a consented send landing mid-run), in seq order.
  // docID lives per-input (inputs[].docID), not on the run.
  export const Cycle = z
    .object({
      id: CycleID.zod,
      sessionID: SessionID.zod,
      timeCreated: z.number(),
      inputs: z.array(CycleInput),
      // output
      assistantMessageID: z.string().nullable(),
      response: z.string().nullable(),
      modelID: z.string().nullable(),
      providerID: z.string().nullable(),
      timeOutputStart: z.number().nullable(),
      timeCompleted: z.number().nullable(),
      ttftMs: z.number().nullable(),
      // tokens & cost
      tokensInput: z.number().nullable(),
      tokensOutput: z.number().nullable(),
      tokensReasoning: z.number().nullable(),
      tokensCacheRead: z.number().nullable(),
      tokensCacheWrite: z.number().nullable(),
      costTotal: z.number().nullable(),
      // status
      status: CycleStatus,
      aborted: z.boolean(),
      error: z.string().nullable(),
    })
    .meta({ ref: "PromptCycle" })
  export type Cycle = z.infer<typeof Cycle>

  function inputFromRow(row: typeof PromptCycleInputTable.$inferSelect): CycleInput {
    return {
      id: row.id,
      docID: row.doc_id ?? null,
      submitID: row.submit_id ?? null,
      actorIDs: (row.actor_ids as ActorID[] | null) ?? null,
      initiatorActorID: row.initiator_actor_id ?? null,
      seq: row.seq,
      prompt: row.prompt,
      assets: (row.assets as CycleAsset[] | null) ?? null,
      actorCount: row.actor_count,
      userMessageID: row.user_message_id ?? null,
      timeCreated: row.time_created,
      timeConsented: row.time_consented ?? null,
      consentMs: row.consent_ms ?? null,
    }
  }

  function cycleFromRow(row: typeof PromptCycleTable.$inferSelect, inputs: CycleInput[]): Cycle {
    return {
      id: row.id,
      sessionID: row.session_id,
      timeCreated: row.time_created,
      inputs,
      assistantMessageID: row.assistant_message_id ?? null,
      response: row.response ?? null,
      modelID: row.model_id ?? null,
      providerID: row.provider_id ?? null,
      timeOutputStart: row.time_output_start ?? null,
      timeCompleted: row.time_completed ?? null,
      ttftMs: row.ttft_ms ?? null,
      tokensInput: row.tokens_input ?? null,
      tokensOutput: row.tokens_output ?? null,
      tokensReasoning: row.tokens_reasoning ?? null,
      tokensCacheRead: row.tokens_cache_read ?? null,
      tokensCacheWrite: row.tokens_cache_write ?? null,
      costTotal: row.cost_total ?? null,
      status: CycleStatus.parse(row.status),
      aborted: row.aborted,
      error: row.error ?? null,
    }
  }

  export const CycleListInput = z.object({
    sessionID: SessionID.zod.optional(),
    docID: DocID.zod.optional(),
    status: CycleStatus.optional(),
    limit: z.coerce.number().min(1).max(500).optional(),
    offset: z.coerce.number().min(0).optional(),
  })

  // Return whole prompt cycles (with their inputs), newest first. Text is returned verbatim.
  export const cycleList = fn(CycleListInput, (input) => {
    return Database.use((db) => {
      const filters = [
        input.sessionID ? eq(PromptCycleTable.session_id, input.sessionID) : undefined,
        // docID is per-input now: match runs that have any input authored in that doc.
        input.docID
          ? inArray(
              PromptCycleTable.id,
              db
                .select({ id: PromptCycleInputTable.cycle_id })
                .from(PromptCycleInputTable)
                .where(eq(PromptCycleInputTable.doc_id, input.docID)),
            )
          : undefined,
        input.status ? eq(PromptCycleTable.status, input.status) : undefined,
      ].filter(Boolean)
      const rows = db
        .select()
        .from(PromptCycleTable)
        .where(filters.length ? and(...filters) : undefined)
        .orderBy(desc(PromptCycleTable.time_created))
        .limit(input.limit ?? 100)
        .offset(input.offset ?? 0)
        .all()
      return rows.map((row) => {
        const inputs = db
          .select()
          .from(PromptCycleInputTable)
          .where(eq(PromptCycleInputTable.cycle_id, row.id))
          .orderBy(PromptCycleInputTable.seq)
          .all()
          .map(inputFromRow)
        return cycleFromRow(row, inputs)
      })
    })
  })

  // Return a single prompt cycle (with its inputs), or null if not found. Text is verbatim.
  export const cycleGet = fn(z.object({ cycleID: CycleID.zod }), (input) =>
    Database.use((db) => {
      const row = db.select().from(PromptCycleTable).where(eq(PromptCycleTable.id, input.cycleID)).get()
      if (!row) return null
      const inputs = db
        .select()
        .from(PromptCycleInputTable)
        .where(eq(PromptCycleInputTable.cycle_id, row.id))
        .orderBy(PromptCycleInputTable.seq)
        .all()
        .map(inputFromRow)
      return cycleFromRow(row, inputs)
    }),
  )

  export const PromptDocInfo = z
    .object({
      docID: DocID.zod,
      sessionID: SessionID.zod,
    })
    .meta({ ref: "SessionPromptDoc" })
  export type PromptDocInfo = z.infer<typeof PromptDocInfo>

  export const AssetInfo = z
    .object({
      assetID: AssetID.zod,
      docID: DocID.zod,
      mime: z.string(),
      size: z.number(),
      url: z.string(),
    })
    .meta({ ref: "DocAsset" })
  export type AssetInfo = z.infer<typeof AssetInfo>

  export const PromptDocRotated = BusEvent.define(
    "doc.prompt.rotated",
    z.object({
      sessionID: SessionID.zod,
      docID: DocID.zod,
      clientID: z.string().optional(),
      init: z.boolean().optional(),
    }),
  )

  function loadUpdates(id: DocID) {
    const rows = Database.use((db) =>
      db.select().from(DocUpdateTable).where(eq(DocUpdateTable.doc_id, id)).orderBy(DocUpdateTable.time_created).all(),
    )
    for (const row of rows) {
      const raw = row.data
      const data = raw instanceof Uint8Array ? new Uint8Array(raw) : new Uint8Array(Buffer.from(raw as Buffer))
      const msg = unpack(data)
      if (msg?.type === MSG_DOC) {
        Room.apply(id, msg.guid, msg.data)
        continue
      }
      Room.apply(id, id, data)
    }
  }

  function ensureLoaded(id: DocID) {
    loadUpdates(id)
  }

  export const prompt = fn(SessionID.zod, (sessionID) => {
    const existing = Database.use((db) =>
      db.select().from(SessionPromptDocTable).where(eq(SessionPromptDocTable.session_id, sessionID)).get(),
    )
    if (existing) {
      ensureLoaded(existing.doc_id)
      return { docID: existing.doc_id, sessionID }
    }

    const docID = DocID.ascending()
    Database.use((db) => {
      db.insert(DocTable).values({ id: docID, kind: "prompt" }).run()
      db.insert(SessionPromptDocTable).values({ session_id: sessionID, doc_id: docID }).run()
    })
    return { docID, sessionID }
  })

  export const promptAdvance = fn(
    z.object({
      sessionID: SessionID.zod,
      clientID: z.string().optional(),
    }),
    (input) => {
      const sessionID = input.sessionID
      Session.get(sessionID)
      const docID = DocID.ascending()
      Database.use((db) => {
        db.insert(DocTable).values({ id: docID, kind: "prompt" }).run()
      })
      return { docID, sessionID }
    },
  )

  export const promptReady = fn(
    z.object({
      sessionID: SessionID.zod,
      docID: DocID.zod,
      clientID: z.string().optional(),
      init: z.boolean().optional(),
    }),
    (input) => {
      Session.get(input.sessionID)
      get(input.docID)
      Database.use((db) => {
        db.insert(SessionPromptDocTable)
          .values({ session_id: input.sessionID, doc_id: input.docID })
          .onConflictDoUpdate({
            target: SessionPromptDocTable.session_id,
            set: { doc_id: input.docID },
          })
          .run()
      })
      Bus.publish(Doc.PromptDocRotated, {
        sessionID: input.sessionID,
        docID: input.docID,
        clientID: input.clientID,
        init: input.init,
      })
      return { docID: input.docID, sessionID: input.sessionID }
    },
  )

  export const get = fn(DocID.zod, (id) => {
    const row = Database.use((db) => db.select().from(DocTable).where(eq(DocTable.id, id)).get())
    if (!row) throw new NotFoundError({ message: "Doc not found" })
    ensureLoaded(id)
    return row
  })

  export const syncPull = fn(
    z.object({
      docID: DocID.zod,
      guid: z.string(),
      state: z.instanceof(Uint8Array),
    }),
    (input) => {
      get(input.docID)
      return Room.pull(input.docID, input.guid, input.state)
    },
  )

  export const syncPush = fn(
    z.object({
      docID: DocID.zod,
      guid: z.string(),
      data: z.instanceof(Uint8Array),
      peer: z.custom<Room.Peer>().optional(),
    }),
    (input) => {
      get(input.docID)
      const blob = pack(MSG_DOC, input.guid, input.data)
      Room.push(input.docID, input.guid, input.data, input.peer)
      const id = ulid()
      Database.use((db) =>
        db
          .insert(DocUpdateTable)
          .values({
            id,
            doc_id: input.docID,
            data: blob,
          })
          .run(),
      )
    },
  )

  export const assetCreate = fn(
    z.object({
      docID: DocID.zod,
      assetID: AssetID.zod.optional(),
      mime: z.string(),
      data: z.instanceof(Uint8Array),
    }),
    (input) => {
      get(input.docID)
      const assetID = input.assetID ?? AssetID.ascending()
      Database.use((db) =>
        db
          .insert(DocAssetTable)
          .values({
            id: assetID,
            doc_id: input.docID,
            mime: input.mime,
            data: input.data,
            size: input.data.byteLength,
          })
          .onConflictDoUpdate({
            target: [DocAssetTable.doc_id, DocAssetTable.id],
            set: {
              mime: input.mime,
              data: input.data,
              size: input.data.byteLength,
            },
          })
          .run(),
      )
      return {
        assetID,
        docID: input.docID,
        mime: input.mime,
        size: input.data.byteLength,
        url: `/doc/${input.docID}/asset/${assetID}`,
      }
    },
  )

  // Which assets this doc actually holds. Ids only — the caller asking "is it already up there?" is
  // deciding whether to send bytes, so answering with the bytes would defeat the question.
  export const assetList = fn(
    z.object({
      docID: DocID.zod,
    }),
    (input) => {
      get(input.docID)
      return Database.use((db) =>
        db.select({ id: DocAssetTable.id }).from(DocAssetTable).where(eq(DocAssetTable.doc_id, input.docID)).all(),
      ).map((row) => row.id)
    },
  )

  export const assetGet = fn(
    z.object({
      docID: DocID.zod,
      assetID: AssetID.zod,
    }),
    (input) => {
      get(input.docID)
      const row = Database.use((db) =>
        db
          .select()
          .from(DocAssetTable)
          .where(and(eq(DocAssetTable.doc_id, input.docID), eq(DocAssetTable.id, input.assetID)))
          .get(),
      )
      if (!row) throw new NotFoundError({ message: "Doc asset not found" })
      const raw = row.data
      return {
        assetID: row.id,
        docID: row.doc_id,
        mime: row.mime,
        data: raw instanceof Uint8Array ? new Uint8Array(raw) : new Uint8Array(Buffer.from(raw as Buffer)),
        size: row.size,
      }
    },
  )

  // Membership is dynamic (joiners are added, leavers marked — see join()/leave()), so the timeout
  // only guards against a human never answering — 30s is the product-spec decision window.
  const DEFAULT = 30_000
  const MIN = 10_000
  const MAX = 600_000
  // Each membership change (new joiner, comeback, departure) tops the countdown up by EXTEND so the
  // group has time to react — capped at one full timeout window so churn can't keep a vote alive
  // indefinitely past what a fresh vote would get.
  const EXTEND = 3_000
  // ...and capped again over the vote's whole life. The per-top-up cap only limits how far ahead the
  // deadline can sit; it does nothing against a flapping connection, where every drop and every
  // re-join buys another EXTEND. One device on bad wifi kept a 30s vote pending for 150s that way,
  // and a pending vote swallows every new send (create() returns the one in progress), so the team
  // could not send anything at all. Past this line the vote expires and the group starts a fresh one.
  const MAX_EXTEND = 30_000
  const MAX_NAME = 64
  // How long after a submit resolves we still replay its terminal state to a (re)connecting
  // participant, so a client that blipped offline exactly at the transition can catch up.
  const REPLAY_WINDOW = 15_000
  const SubmitPrompt = SessionPrompt.PromptInput.omit({ sessionID: true })
  // "left" is kept only so rows written before votes were judged by the current participants still
  // parse. A departure now removes the member (and their vote) from every pending vote.
  const SubmitActorStatus = z.enum(["pending", "approved", "left"])
  export const SubmitStatus = z
    .enum(["pending", "sent", "cancelled", "expired", "left"])
    .meta({ ref: "DocSubmitStatus" })
  export type SubmitStatus = z.infer<typeof SubmitStatus>

  export const SubmitActorInfo = z
    .object({
      actorID: ActorID.zod,
      name: z.string(),
      color: z.string(),
      status: SubmitActorStatus,
    })
    .meta({ ref: "DocSubmitActor" })
  export type SubmitActorInfo = z.infer<typeof SubmitActorInfo>

  // What a consent vote acts on once approved: send a prompt doc, reply/dismiss an AI question,
  // stop ('cancel') the session's in-flight AI response, clear (archive) the session itself, or roll the
  // project files back to a saved version.
  export const SubmitTargetKind = z
    .enum(["doc", "question", "stop", "clear", "rollback"])
    .meta({ ref: "DocSubmitTargetKind" })
  export type SubmitTargetKind = z.infer<typeof SubmitTargetKind>

  /** 되돌리기 합의가 가리키는 저장된 버전. 제목·시각은 참가자 모두에게 무엇에 동의하는지 보여 주려고 함께 둔다. */
  export const RollbackTarget = z
    .object({ sha: z.string().regex(/^[0-9a-f]{40}$/), subject: z.string(), time: z.number() })
    .meta({ ref: "DocRollbackTarget" })

  /** 지우기 합의와 다른 합의가 겹칠 때. 참가자가 서로 다른 것에 동의하는 상황을 막는다. */
  export const VoteConflictError = NamedError.create(
    "DocVoteConflictError",
    z.object({
      message: z.string(),
    }),
  )

  export const SubmitCancelReason = z.enum(["stop"]).meta({ ref: "DocSubmitCancelReason" })
  export type SubmitCancelReason = z.infer<typeof SubmitCancelReason>

  export const SubmitState = z
    .object({
      submitID: SubmitID.zod,
      sessionID: SessionID.zod,
      // 'doc' → targetID is the prompt doc id; 'question' → targetID is the question request id.
      targetKind: SubmitTargetKind,
      targetID: z.string(),
      // For 'question' votes: whether this vote sends a reply or dismisses the question — lets every
      // participant (not just the requester) see the right dialog copy.
      questionAction: z.enum(["send", "dismiss", "back"]).optional(),
      // For 'rollback' votes: the saved version everyone is agreeing to go back to.
      rollback: RollbackTarget.optional(),
      actorID: ActorID.zod,
      status: SubmitStatus,
      actors: SubmitActorInfo.array(),
      cancelledBy: SubmitActorInfo.optional(),
      // Why the server (not a participant) cancelled this vote, sent with the cancellation itself.
      // 'stop': a stop vote took over a send waiting for consent while the AI ran.
      cancelReason: SubmitCancelReason.optional(),
      timeoutMs: z.number(),
      expiresAt: z.number(),
      serverNow: z.number().optional(),
    })
    .meta({ ref: "DocSubmit" })
  export type SubmitState = z.infer<typeof SubmitState>

  export const SubmitEvent = z
    .object({
      type: z.enum(["created", "updated", "sent", "cancelled", "expired", "left"]),
      state: SubmitState,
    })
    .meta({ ref: "DocSubmitEvent" })
  export type SubmitEvent = z.infer<typeof SubmitEvent>

  // The payload persisted in doc_submit.prompt for a 'question' vote: a reply (answers per question),
  // a close vote (reject), or a navigation vote (step = target question index to move everyone to).
  export const QuestionPayload = z.object({
    requestID: z.string(),
    answers: z.array(z.array(z.string())).optional(),
    reject: z.boolean().optional(),
    step: z.number().optional(),
  })
  export type QuestionPayload = z.infer<typeof QuestionPayload>

  export const SubmitCreateInput = z.object({
    sessionID: SessionID.zod,
    docID: DocID.zod,
    actorID: ActorID.zod,
    // Deprecated wire field: membership now comes from connected submit peers (dynamic via
    // join()/leave()), so the requester's awareness snapshot is accepted but ignored.
    actorIDs: ActorID.zod.array().optional(),
    names: z.record(z.string(), z.string()).optional(),
    prompt: SubmitPrompt,
    timeoutMs: z.number().optional(),
  })

  export const QuestionSubmitCreateInput = z.object({
    sessionID: SessionID.zod,
    requestID: z.string(),
    actorID: ActorID.zod,
    // Deprecated wire field — see SubmitCreateInput.actorIDs.
    actorIDs: ActorID.zod.array().optional(),
    names: z.record(z.string(), z.string()).optional(),
    payload: QuestionPayload,
    timeoutMs: z.number().optional(),
  })

  export const SubmitRespondInput = z.object({
    sessionID: SessionID.zod,
    submitID: SubmitID.zod,
    actorID: ActorID.zod,
    action: z.enum(["approve", "cancel"]),
  })

  type SubmitRow = typeof DocSubmitTable.$inferSelect
  type SubmitPeer = {
    actorID: ActorID
    send: (data: string) => void
    // Terminate the underlying socket so the WS onClose path runs the normal cleanup. Set by the
    // route handler; absent only for peers created in tests that don't wire a socket.
    close?: () => void
    // Last time we heard from this peer (connect or pong). Drives zombie reaping below.
    lastSeen: number
  }

  const LEAVE_GRACE = 2_000
  // 투표에서 빠지기 전 유예. 숨은 탭은 재접속 타이머가 1초 이상 밀리므로 초안·현재 위치(LEAVE_GRACE)보다 넉넉히 둔다.
  const VOTE_LEAVE_GRACE = 10_000
  // Heartbeat: a half-open socket (laptop sleep, wifi switch, backgrounded tab) never fires WS
  // onClose and `send` does not error, so a dead peer lingers in `peers` for minutes and pollutes
  // every vote's target set. We ping each peer and reap any that stops ponging, keeping `peers`
  // (and thus targets()/cast()/presence) honest within ~PING_TIMEOUT. The timeout is the tolerance
  // for a live tab whose main thread stalls (huge paste, GC, breakpoint) — a falsely reaped client
  // reconnects within its 500ms retry and the LEAVE_GRACE window, so membership survives the blip.
  const PING_INTERVAL = 2_000
  const PING_TIMEOUT = 4_500
  // Keyed by targetID (doc id or question request id) — the single routing key for a vote's peers.
  const peers = new Map<string, Set<SubmitPeer>>()
  // Read-only spectators (?readonly=true viewers). They receive every cast for a targetID but are
  // NEVER in `peers`, so targets() never counts them — they watch a vote without joining or blocking it.
  const observers = new Map<string, Set<LivePeer>>()
  const timers = new Map<SubmitID, ReturnType<typeof setTimeout>>()
  // targetID → (actorID → 연결이 끊긴 시각). 유예가 지난 사람들을 한 번에 빼고 한 번만 판단한다.
  const offline = new Map<string, Map<ActorID, number>>()
  const leaveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let heartbeat: ReturnType<typeof setInterval> | undefined

  // Both vote peers (`peers`) and draft/presence peers (`draftPeers`) share this liveness shape.
  type LivePeer = { send: (data: string) => void; close?: () => void; lastSeen: number }
  const ping = JSON.stringify({ type: "ping" })

  function sweep() {
    const now = Date.now()
    const reap = (set: Set<LivePeer>) => {
      for (const peer of set) {
        if (now - peer.lastSeen > PING_TIMEOUT) {
          // Dead: terminate the socket; its onClose runs the channel's cleanup (remove + scheduleLeave).
          peer.close?.()
          continue
        }
        peer.send(ping)
      }
    }
    for (const set of peers.values()) reap(set)
    for (const set of draftPeers.values()) reap(set)
    for (const set of envDraftPeers.values()) reap(set)
    for (const set of observers.values()) reap(set)
  }

  function heartbeatStart() {
    if (heartbeat) return
    heartbeat = setInterval(sweep, PING_INTERVAL)
    // Don't keep the process alive just for the heartbeat (Bun/Node both honor unref).
    heartbeat?.unref?.()
  }

  function heartbeatStop() {
    if (!heartbeat) return
    if (peers.size > 0 || draftPeers.size > 0 || envDraftPeers.size > 0 || observers.size > 0) return
    clearInterval(heartbeat)
    heartbeat = undefined
  }

  // Test-only: run one heartbeat pass synchronously (the live interval is time-driven and too slow
  // for unit tests). Combine with `setSystemTime` to simulate elapsed time.
  export function heartbeatSweep() {
    sweep()
  }

  function clamp(input?: number) {
    if (input === undefined) return DEFAULT
    return Math.min(MAX, Math.max(MIN, input))
  }

  function fallback(id: ActorID) {
    return `Guest-${id.slice(-4)}`
  }

  function cap(name: string) {
    return name.trim().slice(0, MAX_NAME)
  }

  function read(row: SubmitRow) {
    // Color is read live from SessionActorTable (the single source of truth shared with doc cursors /
    // question dock) rather than snapshotted into DocSubmitActorTable, so the "동의 전송" avatar always
    // matches the participant's current collaborative color.
    const members = Database.use((db) =>
      db.select().from(DocSubmitActorTable).where(eq(DocSubmitActorTable.submit_id, row.id)).all(),
    )
    const colors = new Map(
      Database.use((db) =>
        db
          .select()
          .from(SessionActorTable)
          .where(
            inArray(
              SessionActorTable.actor_id,
              members.map((item) => item.actor_id),
            ),
          )
          .all(),
      )
        .sort((a, b) => Number(a.session_id === row.session_id) - Number(b.session_id === row.session_id))
        .map((actor) => [actor.actor_id, actor.color]),
    )
    const actors = members.map((item) => ({
      actorID: item.actor_id,
      name: item.name,
      color: colors.get(item.actor_id) ?? color(item.actor_id),
      status: SubmitActorStatus.parse(item.status),
    }))
    const questionAction: "send" | "dismiss" | "back" | undefined = (() => {
      if (row.target_kind !== "question") return undefined
      const payload = QuestionPayload.safeParse(JSON.parse(row.prompt)).data
      if (payload?.step !== undefined) return "back"
      return payload?.reject ? "dismiss" : "send"
    })()
    const rollback = row.target_kind === "rollback" ? RollbackTarget.safeParse(JSON.parse(row.prompt)).data : undefined
    return {
      submitID: row.id,
      sessionID: row.session_id,
      targetKind: SubmitTargetKind.parse(row.target_kind),
      targetID: row.target_id,
      questionAction,
      rollback,
      actorID: row.actor_id,
      status: SubmitStatus.parse(row.status),
      actors,
      cancelledBy: row.cancelled_by ? actors.find((item) => item.actorID === row.cancelled_by) : undefined,
      cancelReason: SubmitCancelReason.safeParse(row.cancel_reason).data,
      timeoutMs: row.timeout_ms,
      expiresAt: row.expires_at,
      serverNow: Date.now(),
    }
  }

  const TEAM = "team:"

  const routes = new Map<string, string>()

  function teamRoute(sessionID: string) {
    const cached = routes.get(sessionID)
    if (cached) return cached
    const row = Database.use((db) =>
      db
        .select({ directory: SessionTable.directory })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID as SessionID))
        .get(),
    )
    if (!row) return `${TEAM}${sessionID}`
    const route = `${TEAM}${row.directory}`
    routes.set(sessionID, route)
    return route
  }

  function routeOf(sessionID: string, targetKind: string, targetID: string) {
    return targetKind === "question" ? targetID : teamRoute(sessionID)
  }

  function rowRoute(row: SubmitRow) {
    return routeOf(row.session_id, row.target_kind, row.target_id)
  }

  function pendingRows(route: string) {
    if (!route.startsWith(TEAM)) {
      return Database.use((db) =>
        db
          .select()
          .from(DocSubmitTable)
          .where(and(eq(DocSubmitTable.target_id, route), eq(DocSubmitTable.status, "pending")))
          .all(),
      )
    }
    const ids = Database.use((db) =>
      db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(eq(SessionTable.directory, route.slice(TEAM.length)))
        .all(),
    ).map((item) => item.id)
    if (ids.length === 0) return []
    return Database.use((db) =>
      db
        .select()
        .from(DocSubmitTable)
        .where(
          and(
            inArray(DocSubmitTable.session_id, ids),
            eq(DocSubmitTable.status, "pending"),
            ne(DocSubmitTable.target_kind, "question"),
          ),
        )
        .all(),
    )
  }

  function cast(type: SubmitEvent["type"], state: SubmitState) {
    const data = JSON.stringify({ type, state } satisfies SubmitEvent)
    const route = routeOf(state.sessionID, state.targetKind, state.targetID)
    const set = peers.get(route)
    if (set) {
      const ids = new Set(state.actors.map((actor) => actor.actorID))
      set.forEach((peer) => {
        if (ids.has(peer.actorID)) peer.send(data)
      })
    }
    // Spectators receive every state regardless of membership — they aren't in `state.actors`.
    observers.get(route)?.forEach((peer) => peer.send(data))
  }

  function done(id: SubmitID) {
    const timer = timers.get(id)
    if (!timer) return
    clearTimeout(timer)
    timers.delete(id)
  }

  function fail(row: SubmitRow, err: unknown) {
    Bus.publish(Session.Event.Error, {
      sessionID: row.session_id,
      error: new NamedError.Unknown({ message: err instanceof Error ? err.message : String(err) }).toObject(),
    })
  }

  function rotate(row: SubmitRow) {
    const next = promptAdvance({ sessionID: row.session_id })
    promptReady({ sessionID: row.session_id, docID: next.docID, init: true })
  }

  function bound() {
    try {
      return !!Instance.current
    } catch {
      return false
    }
  }

  // 나간 사람의 유예 타이머처럼 요청 밖에서 합의가 끝나면 Instance 컨텍스트가 없어, 투표 결과를 실행하는
  // SessionPrompt·Bus 가 "No context found for instance" 로 실패한다. 이때는 세션의 폴더로 컨텍스트를 만든다.
  function send(row: SubmitRow) {
    if (bound()) return dispatch(row)
    inSession(row.session_id, () => dispatch(row)).catch((err) => Log.Default.error("vote send", { err }))
  }

  // Runs fn in the session's own instance from outside any instance context. If that instance does not
  // exist yet, it is created here and cached for every later request, so boot it the way a request would:
  // without InstanceBootstrap it never runs recover(), never sees the session run, and treats every stop as
  // idle from then on. Imported lazily — bootstrap imports this module.
  async function inSession(sessionID: SessionID, fn: () => unknown) {
    const session = await Session.get(sessionID)
    const { InstanceBootstrap } = await import("@/project/bootstrap")
    return Instance.provide({ directory: session.directory, init: InstanceBootstrap, fn })
  }

  function dispatch(row: SubmitRow) {
    if (row.target_kind === "rollback") {
      // 되돌리기는 실패를 history.failed 로 직접 알리므로 여기서 다시 오류를 띄우지 않는다.
      const { sha } = RollbackTarget.parse(JSON.parse(row.prompt))
      void HistorySync.rollback({ sessionID: row.session_id, sha })
      return
    }
    if (row.target_kind === "clear") {
      // 합의된 지우기: 실행을 끊고 보관한 뒤 대체 세션까지 만든다(archiveSession). 이미 지워졌으면
      // 아무것도 하지 않으므로 재시도·중복 합의에도 안전하다.
      archiveSession({ sessionID: row.session_id }).catch((err) => fail(row, err))
      return
    }
    if (row.target_kind === "stop") {
      // Consensus to stop the AI: cancel the run. Idempotent — a no-op if it already finished
      // (which is why an agreed and a cancelled stop vote look the same once the response is done).
      SessionPrompt.cancel(row.session_id).catch((err) => fail(row, err))
      return
    }
    if (row.target_kind === "question") {
      const payload = QuestionPayload.parse(JSON.parse(row.prompt))
      // Navigation vote: don't resolve the question — just move the shared step for everyone and
      // keep the draft/presence alive so editing continues on the target question.
      if (payload.step !== undefined) {
        questionDraftApply({
          sessionID: row.session_id,
          requestID: payload.requestID,
          op: { kind: "step", value: payload.step },
        })
        return
      }
      const requestID = QuestionID.make(payload.requestID)
      const run = payload.reject
        ? Question.reject(requestID)
        : Question.reply({ requestID, answers: payload.answers ?? [] })
      run.catch((err) => fail(row, err))
      questionDraftReset(payload.requestID)
      return
    }
    const body = SubmitPrompt.parse(JSON.parse(row.prompt))
    // Cycle recording happens centrally in the cycle recorder (subscribes to assistant
    // message completion), so it covers normal/shell prompts too — not just doc submits.
    SessionPrompt.prompt({
      ...body,
      noReply: true,
      sessionID: row.session_id,
    })
      .then((message) => {
        rotate(row)
        // Link the produced user message back to this submit so the recorder can resolve
        // the consenting actors (doc_submit_actor) when it records the cycle.
        if (message?.info?.id) {
          Database.use((db) =>
            db
              .update(DocSubmitTable)
              .set({ user_message_id: message.info.id })
              .where(eq(DocSubmitTable.id, row.id))
              .run(),
          )
          // A steer joins a run that is already going, so its answer can be recorded before this link
          // lands — re-derive the cycle so its consent is not lost. Bookkeeping only: a failure here
          // must neither undo the link above nor keep the consented prompt from running.
          try {
            Database.use((db) => CycleRecorder.refresh(db, message.info.id))
          } catch (err) {
            Log.Default.warn("cycle refresh failed", { submitID: row.id, err: String(err) })
          }
        }
        if (body.noReply === true) return
        return SessionPrompt.loop({ sessionID: row.session_id })
      })
      .catch((err) => fail(row, err))
  }

  function expire(row: SubmitRow, now = Date.now()) {
    if (row.status !== "pending") return row
    if (row.expires_at > now) return row
    const next = Database.use((db) =>
      db
        .update(DocSubmitTable)
        .set({ status: "expired", time_updated: now })
        .where(eq(DocSubmitTable.id, row.id))
        .returning()
        .get(),
    )
    done(row.id)
    if (!next) return row
    cast("expired", read(next))
    return next
  }

  function rollbackSha(blob: string) {
    return RollbackTarget.safeParse(JSON.parse(blob)).data?.sha
  }

  function exclusive(kind: string) {
    return kind === "clear" || kind === "rollback"
  }

  /**
   * 이 세션에서 아직 결론 나지 않은 투표들(종류·대상으로 좁힐 수 있다). 지나가며 마감이 지난 행은 만료시키고,
   * 남은 행은 만료 타이머가 걸려 있는지 확인한다 — 타이머는 메모리에만 있어 재시작 뒤에는 이렇게 되살린다.
   */
  function pendingIn(sessionID: SessionID, filter: { kind?: SubmitTargetKind; targetID?: string } = {}) {
    const rows = Database.use((db) =>
      db
        .select()
        .from(DocSubmitTable)
        .where(
          and(
            eq(DocSubmitTable.session_id, sessionID),
            eq(DocSubmitTable.status, "pending"),
            ...(filter.kind ? [eq(DocSubmitTable.target_kind, filter.kind)] : []),
            ...(filter.targetID ? [eq(DocSubmitTable.target_id, filter.targetID)] : []),
          ),
        )
        .all(),
    )
    return rows
      .map((row) => expire(row))
      .filter((row) => row.status === "pending")
      .map((row) => {
        if (!timers.has(row.id)) schedule(row)
        return row
      })
  }

  /** 이 세션에서 아직 결론 나지 않은 투표 하나. */
  function pending(sessionID: SessionID) {
    return pendingIn(sessionID)[0]
  }

  /** 이 세션에서 아직 결론 나지 않은 한 종류의 투표들. */
  function pendingOf(sessionID: SessionID, kind: SubmitTargetKind) {
    return pendingIn(sessionID, { kind })
  }

  /**
   * 중지 투표에 밀려난 전송 투표를 취소한다. 취소한 사람은 중지를 요청한 사람으로, 취소한 투표는 그 중지 투표로
   * 남긴다 — 다시 접속한 사람에게 "이 중지가 밀어낸 전송"을 시각 추론 없이 그대로 찾아 주기 위해서다.
   */
  function superseded(sessionID: SessionID, actorID: ActorID, stopID: SubmitID) {
    close(pendingOf(sessionID, "doc"), actorID, { reason: "stop", by: stopID })
  }

  /**
   * AI 가 스스로 끝나면 남은 중지 투표는 멈출 것이 없다. 그대로 두면 투표가 끝날 때까지(30초, 참가자가 들어올
   * 때마다 연장) 새 전송이 막히므로 닫는다. 중지 투표는 어떻게 끝나든 창만 닫히고, 스스로 끝난 것과 중지된
   * 것은 같은 결과라 사람이 따로 알 필요가 없다.
   *
   * 쉬는 상태가 되자마자 닫지는 않는다. 실행이 읽지 못한 프롬프트 때문에 곧바로 다시 도는 경우(SessionPrompt.loop
   * 의 재실행)가 있어, 그 틈에 닫으면 팀이 멈추려던 AI 가 투표 없이 계속 돈다. 잠깐 기다려 그동안 다시 바빠지지
   * 않았을 때만 닫는다.
   */
  const SETTLE_MS = 1_000
  type Timer = { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void }
  const realTimer: Timer = {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }
  let settleTimer = realTimer

  /**
   * Run `fn` with the settle window driven by `timer` (a test firing it by hand instead of sleeping
   * through real time). The real timer always comes back afterwards, even if `fn` throws, so one test
   * cannot leave fake timers behind for the rest of the process.
   */
  export async function withSettleTimer<T>(timer: Timer, fn: () => Promise<T>) {
    settleTimer = timer
    try {
      return await fn()
    } finally {
      settleTimer = realTimer
    }
  }

  // 지금 AI 가 도는 세션: SessionStatus 가 들고 있는 "idle 아님"을 그 상태 이벤트로 따라 적은 것이다. SessionStatus 는
  // Effect 로만 읽혀 동기인 create() 에서 물어볼 수 없어 사본을 두되, SessionStatus 와 똑같이 인스턴스(작업 디렉터리)
  // 상태로 둔다 — 인스턴스가 내려가면 함께 사라지므로, 종료로 idle 이벤트를 못 낸 실행이 "도는 중"으로 남지 않는다.
  // 프로세스가 막 떴을 때는 아무것도 돌고 있지 않다.
  const running = Instance.state(() => new Set<string>())
  const settling = new Map<string, unknown>()

  /** Whether this module currently sees the session's AI as running (it follows status events). */
  export function isRunning(sessionID: SessionID) {
    return running().has(sessionID)
  }

  function track(sessionID: SessionID, busy: boolean) {
    if (settling.has(sessionID)) settleTimer.clear(settling.get(sessionID))
    settling.delete(sessionID)
    if (busy) {
      running().add(sessionID)
      return
    }
    running().delete(sessionID)
    // A busy event clears this timer above, so when it fires the session has stayed idle for the whole
    // window — nothing to re-check (the callback runs outside any instance context anyway).
    settling.set(
      sessionID,
      settleTimer.set(() => {
        settling.delete(sessionID)
        close(pendingOf(sessionID, "stop"), null)
      }, SETTLE_MS),
    )
  }

  /**
   * 멈출 AI 가 없는데 남은 중지 투표를 닫는다. 보통은 track() 이 AI 가 쉰 뒤 닫지만, 서버가 재시작하거나 인스턴스가
   * 내려가면 그 쉼 이벤트가 다시 오지 않아, 투표가 만료될 때까지 모두의 전송을 막고 다시 접속하는 사람마다 멈출
   * 것 없는 중지 창을 띄운다. 돌고 있지도, 막 쉬어 정리를 기다리는 중(settling)도 아니면 그 투표는 멈출 것이 없다
   * — 정리 중인 세션은 곧바로 다시 돌 수 있어(SessionPrompt.loop 의 재실행) 그 투표가 아직 필요하다.
   * "돌고 있는가"는 인스턴스 상태라 인스턴스 컨텍스트 안에서만 물을 수 있다.
   *
   * 같은 폴더의 팀 대화 전체를 본다. 동의 창은 팀이 함께 쓰고, 다른 대화에 남은 투표도 이 대화의 새 투표를 막기
   * 때문이다(create 의 팀 단위 검사). 중지는 대화마다 자기 AI 를 멈추는 것이라, 남았는지는 그 대화의 실행으로 판단한다.
   */
  function closeStaleStops(sessionID: SessionID) {
    const stale = pendingRows(teamRoute(sessionID))
      .filter((row) => row.target_kind === "stop")
      .filter((row) => !running().has(row.session_id) && !settling.has(row.session_id))
      .map((row) => expire(row))
      .filter((row) => row.status === "pending")
    close(stale, null)
  }

  /**
   * Cancel pending votes on the server's own initiative. `reason` travels with the cancellation so a
   * client can tell people why their vote ended, instead of guessing from what happened around it;
   * `by` is the vote that caused it (the stop vote, for reason 'stop').
   */
  function close(rows: SubmitRow[], actorID: ActorID | null, cause?: { reason: SubmitCancelReason; by: SubmitID }) {
    for (const row of rows) {
      const item = Database.use((db) =>
        db
          .update(DocSubmitTable)
          .set({
            status: "cancelled",
            cancelled_by: actorID,
            cancel_reason: cause?.reason ?? null,
            cancelled_by_submit: cause?.by ?? null,
            time_updated: Date.now(),
          })
          .where(and(eq(DocSubmitTable.id, row.id), eq(DocSubmitTable.status, "pending")))
          .returning()
          .get(),
      )
      if (!item) continue
      done(item.id)
      cast("cancelled", read(item))
    }
  }

  function active(sessionID: SessionID, targetID: string, actorID?: ActorID, targetKind?: SubmitTargetKind) {
    return pendingIn(sessionID, { kind: targetKind, targetID })
      .map((row) => read(row))
      .find((item) => !actorID || item.actors.some((actor) => actor.actorID === actorID))
  }

  /** A send vote the server cancelled because a stop vote took it over. */
  const droppedByStop = (row: SubmitRow) =>
    row.target_kind === "doc" && row.status === "cancelled" && row.cancel_reason === "stop"

  /** Whether no vote was started on this prompt after the given one (insertion order, not time). */
  function latest(sessionID: SessionID, targetID: string, submitID: SubmitID) {
    return !Database.use((db) =>
      db
        .select({ id: DocSubmitTable.id })
        .from(DocSubmitTable)
        .where(
          and(
            eq(DocSubmitTable.session_id, sessionID),
            eq(DocSubmitTable.target_id, targetID),
            sql`rowid > (select rowid from ${DocSubmitTable} where ${DocSubmitTable.id} = ${submitID})`,
          ),
        )
        .get(),
    )
  }

  /**
   * A dropped send is still news to a reconnecting peer only while the stop vote that dropped it is the
   * latest vote on the prompt — latest among all votes there, not just the ones the peer was in, since a
   * stop can pass without a peer that was offline. Once a vote is started after that stop, the drop is old
   * news (the peer was told when it happened, or the newer vote is what matters now). A drop with no
   * recorded stop predates that record and is never replayed.
   */
  const dropIsNews = (row: SubmitRow) =>
    droppedByStop(row) && !!row.cancelled_by_submit && latest(row.session_id, row.target_id, row.cancelled_by_submit)

  function recent(sessionID: SessionID, targetID: string, actorID: ActorID, now = Date.now()) {
    const rows = Database.use((db) =>
      db
        .select()
        .from(DocSubmitTable)
        .where(and(eq(DocSubmitTable.session_id, sessionID), eq(DocSubmitTable.target_id, targetID)))
        .orderBy(desc(DocSubmitTable.time_updated))
        .all(),
    )
    for (const row of rows) {
      if (row.status === "pending") continue
      if (row.time_updated < now - REPLAY_WINDOW) return
      const state = read(row)
      if (state.actors.some((actor) => actor.actorID === actorID)) return { row, state }
    }
    return
  }

  // Top up a pending vote's deadline after a membership change, capped at one full timeout window
  // from now and at MAX_EXTEND past the original deadline. Reschedules the expiry timer when the
  // deadline actually moved.
  function extend(row: SubmitRow, now = Date.now()) {
    if (row.status !== "pending") return row
    const limit = row.time_created + row.timeout_ms + MAX_EXTEND
    const deadline = Math.min(row.expires_at + EXTEND, now + row.timeout_ms, limit)
    if (deadline <= row.expires_at) return row
    const next = Database.use((db) =>
      db
        .update(DocSubmitTable)
        .set({ expires_at: deadline, time_updated: now })
        .where(eq(DocSubmitTable.id, row.id))
        .returning()
        .get(),
    )
    if (!next) return row
    schedule(next)
    return next
  }

  function schedule(row: SubmitRow) {
    done(row.id)
    if (row.status !== "pending") return
    const wait = row.expires_at - Date.now()
    if (wait <= 0) {
      expire(row)
      return
    }
    timers.set(
      row.id,
      setTimeout(() => {
        const next = Database.use((db) => db.select().from(DocSubmitTable).where(eq(DocSubmitTable.id, row.id)).get())
        if (next) expire(next)
      }, wait),
    )
  }

  // Re-establish in-memory state after a process restart: the DB is the source of truth, but the
  // expiry timers live only in memory. Expire any pending submit whose deadline already passed and
  // reschedule the timer for the rest, so recovery no longer depends on someone happening to read.
  export function recover() {
    const rows = Database.use((db) =>
      db.select().from(DocSubmitTable).where(eq(DocSubmitTable.status, "pending")).all(),
    )
    for (const row of rows) {
      const next = expire(row)
      if (next.status !== "pending") continue
      schedule(next)
      // 재시작 뒤 다시 접속하지 않은 참여자는 퇴장과 같다. 유예 시간 안에 돌아오면 그대로 남는다.
      const now = Date.now()
      for (const actor of read(next).actors) scheduleLeave(rowRoute(next), actor.actorID, now)
    }
    // GC a question's shared draft/presence when it resolves outside the vote path (e.g. the AI
    // tool times out, or a solo participant auto-replies). The vote path GCs in send() directly.
    Bus.subscribe(Question.Event.Replied, async (event) => questionDraftReset(String(event.properties.requestID)))
    Bus.subscribe(Question.Event.Rejected, async (event) => questionDraftReset(String(event.properties.requestID)))
    // 값 요청이 닫히면 초안을 즉시 지운다. 여기 남은 값이 나중에 접속한 사람에게 흘러가면 안 된다.
    Bus.subscribe(EnvRequest.Event.Resolved, async (event) => envDraftReset(String(event.properties.requestID)))
    Bus.subscribe(SessionStatus.Event.Status, async (event) => {
      track(event.properties.sessionID, event.properties.status.type !== "idle")
    })
  }

  function actorNames(sessionID: SessionID, ids: ActorID[], names?: Record<string, string>) {
    const actors = Database.use((db) =>
      db.select().from(SessionActorTable).where(inArray(SessionActorTable.actor_id, ids)).all(),
    )
    const named = (id: ActorID) =>
      actors.find((actor) => actor.actor_id === id && actor.session_id === sessionID) ??
      actors.find((actor) => actor.actor_id === id)
    return ids.map((id) => {
      const provided = names?.[id] ? cap(names[id]!) : ""
      if (provided) return { actorID: id, name: provided }
      return {
        actorID: id,
        name: named(id)?.name ?? fallback(id),
      }
    })
  }

  function autoKind(kind: string) {
    return kind === "doc" || kind === "question" || kind === "stop"
  }

  function autoActors(ids: ActorID[]) {
    if (ids.length === 0) return new Set<ActorID>()
    return new Set(
      Database.use((db) =>
        db
          .select({ actorID: SessionActorTable.actor_id })
          .from(SessionActorTable)
          .where(and(inArray(SessionActorTable.actor_id, ids), eq(SessionActorTable.auto_consent, true)))
          .all(),
      ).map((row) => row.actorID),
    )
  }

  function targets(route: string, actorID: ActorID) {
    // Connected submit peers are the single source of truth for the initial member set (same set as
    // cast()/leave()). Membership is dynamic from here on — join() adds anyone who connects during a
    // pending vote and leave() removes anyone who drops — so a stale/zombie peer captured here can
    // no longer block consensus: the heartbeat reaps it and leave() drops it from the vote. The
    // requester is always included, even if its own socket has not finished connecting yet.
    if (!Flag.ENK_CONSENT_REQUIRED) return [actorID]
    const result = new Set(Array.from(peers.get(route) ?? []).map((peer) => peer.actorID))
    result.add(actorID)
    return Array.from(result)
  }

  // Shared core for both 'doc' and 'question' votes. `promptBlob` is the persisted payload
  // (a SessionPrompt for doc, a QuestionPayload for question); `docID` is set only for doc votes.
  function create(input: {
    sessionID: SessionID
    targetKind: SubmitTargetKind
    targetID: string
    docID: DocID | null
    actorID: ActorID
    names?: Record<string, string>
    promptBlob: string
    timeoutMs?: number
  }) {
    closeStaleStops(input.sessionID)
    const found = active(input.sessionID, input.targetID, undefined, input.targetKind)
    if (found && found.rollback && found.rollback.sha !== rollbackSha(input.promptBlob)) {
      throw new VoteConflictError({ message: "Another consent vote is in progress" })
    }
    if (found) return found

    // 지우기·되돌리기 합의는 다른 합의와 겹치면 안 된다. 전송 투표가 도는 중에 세션이 사라지거나
    // 파일이 되돌아가면 참가자들이 서로 다른 것에 동의한 셈이 된다. 진행 중인 투표가 있으면 둘을
    // 시작할 수 없고, 둘이 도는 동안에는 다른 투표를 시작할 수 없다.
    const busy = pending(input.sessionID)
    if (busy && (exclusive(input.targetKind) || exclusive(busy.target_kind))) {
      throw new VoteConflictError({ message: "Another consent vote is in progress" })
    }
    // 중지가 전송보다 먼저다. 동의 창은 한 번에 하나만 뜨므로 둘이 함께 돌면 가려진 쪽은 아무도 답하지 못한 채
    // 만료되고, "멈추자"와 "이것도 해 줘"가 함께 통과하는 모순도 생긴다. 중지는 급할 때 누르는 것이라 막지 않고,
    // 대신 중지 투표가 도는 동안에는 새 전송을 받지 않는다(아래 superseded 가 반대 방향을 맡는다). AI 가 스스로
    // 끝나면 track() 이 중지 투표를 닫고, 그 신호를 놓친 투표는 위에서 닫으므로, 이 막힘은 실제로 멈출 것이
    // 있는 동안에만 남는다.
    if (input.targetKind === "doc" && pendingOf(input.sessionID, "stop").length > 0) {
      throw new VoteConflictError({ message: "A stop vote is in progress" })
    }

    if (input.targetKind !== "question") {
      const other = pendingRows(teamRoute(input.sessionID))
        .filter((row) => row.session_id !== input.sessionID)
        .some((row) => expire(row).status === "pending")
      if (other) throw new VoteConflictError({ message: "Another consent vote is in progress" })
    }

    // 돌고 있지 않은 세션의 중지는 멈출 것이 없다. 화면만 "작업 중"으로 남은 경우(끝나지 않은 채 남은 답)에
    // 누르는 것이라, 투표 없이 바로 보내 SessionPrompt.cancel 의 복구 경로가 화면을 풀게 한다. 투표를 열면 쉬는
    // 세션에는 닫아 줄 상태 변화도 오지 않아, 투표가 끝날 때까지 모두의 전송이 막힌다.
    const idleStop = input.targetKind === "stop" && !running().has(input.sessionID)
    const ids = idleStop
      ? [input.actorID]
      : targets(routeOf(input.sessionID, input.targetKind, input.targetID), input.actorID)
    const auto = autoKind(input.targetKind) ? autoActors(ids) : new Set<ActorID>()
    const approved = (id: ActorID) => id === input.actorID || auto.has(id)
    const timeout = clamp(input.timeoutMs)
    const now = Date.now()
    const build = () =>
      Database.transaction((db) => {
        const submit = {
          id: SubmitID.ascending(),
          session_id: input.sessionID,
          target_kind: input.targetKind,
          target_id: input.targetID,
          doc_id: input.docID,
          actor_id: input.actorID,
          status: ids.every(approved) ? "sent" : "pending",
          prompt: input.promptBlob,
          timeout_ms: timeout,
          expires_at: now + timeout,
          cancelled_by: null,
          cancel_reason: null,
          cancelled_by_submit: null,
          user_message_id: null,
          time_created: now,
          time_updated: now,
        }
        db.insert(DocSubmitTable).values(submit).run()
        db.insert(DocSubmitActorTable)
          .values(
            actorNames(input.sessionID, ids, input.names).map((actor) => ({
              submit_id: submit.id,
              actor_id: actor.actorID,
              name: actor.name,
              status: approved(actor.actorID) ? "approved" : "pending",
              time_responded: approved(actor.actorID) ? now : null,
              auto: actor.actorID !== input.actorID && auto.has(actor.actorID),
            })),
          )
          .run()
        return submit
      })

    let row: SubmitRow
    try {
      row = build()
    } catch (err) {
      // Two participants pressed send at the same instant: the pending unique index
      // rejected the loser. Return whoever won rather than surfacing a DB error.
      const winner = active(input.sessionID, input.targetID, undefined, input.targetKind)
      if (winner) return winner
      throw err
    }

    // 중지가 시작되면 기다리던 전송 투표는 접는다. 내용은 공유 문서에 그대로 남아 중지 뒤 다시 보낼 수 있다.
    // 돌고 있지 않은 세션의 중지는 예외다 — 멈출 AI 도, 끼어들 실행도 없으니 그때 기다리던 전송은 스티어가
    // 아니라 평범한 새 요청이고, 한 사람 화면이 "작업 중"으로 멈춰 누른 중지가 그것을 지우면 안 된다.
    if (input.targetKind === "stop" && !idleStop) superseded(input.sessionID, input.actorID, row.id)

    const state = read(row)
    if (state.status === "sent") {
      cast("sent", state)
      send(row)
      return state
    }
    schedule(row)
    cast("created", state)
    return state
  }

  export const submitCreate = fn(SubmitCreateInput, (input) => {
    Session.get(input.sessionID)
    get(input.docID)
    return create({
      sessionID: input.sessionID,
      targetKind: "doc",
      targetID: input.docID,
      docID: input.docID,
      actorID: input.actorID,
      names: input.names,
      promptBlob: JSON.stringify(input.prompt),
      timeoutMs: input.timeoutMs,
    })
  })

  // Consensus to STOP the in-flight AI response. Keyed by the session's prompt docID so it reaches
  // the same connected peers (and dialog) as a doc send; on approval, send() cancels the run.
  export const StopSubmitCreateInput = z.object({
    sessionID: SessionID.zod,
    docID: DocID.zod,
    actorID: ActorID.zod,
    // Deprecated wire field — see SubmitCreateInput.actorIDs.
    actorIDs: ActorID.zod.array().optional(),
    names: z.record(z.string(), z.string()).optional(),
    timeoutMs: z.number().optional(),
  })

  // 세션 지우기 합의. stop 과 마찬가지로 프롬프트 docID 를 대상으로 삼아 같은 참가자들(과 같은
  // 다이얼로그)에게 닿는다. 합의가 서면 send() 가 세션을 보관한다.
  export const ClearSubmitCreateInput = StopSubmitCreateInput

  export const clearSubmitCreate = fn(ClearSubmitCreateInput, (input) => {
    Session.get(input.sessionID)
    get(input.docID)
    return create({
      sessionID: input.sessionID,
      targetKind: "clear",
      targetID: input.docID,
      docID: input.docID,
      actorID: input.actorID,
      names: input.names,
      promptBlob: "{}",
      timeoutMs: input.timeoutMs,
    })
  })

  // 되돌리기 합의. 지우기와 같이 프롬프트 docID 를 대상으로 삼고, 합의가 서면 send() 가 되돌린다. 요청은 sha 만
  // 보내고, 제목·시각은 서버가 기록에서 찾아 붙여 doc_submit.prompt 에 남긴다.
  export const RollbackRequest = StopSubmitCreateInput.extend({ sha: RollbackTarget.shape.sha })

  const RollbackSubmitCreateInput = RollbackRequest.extend({ target: RollbackTarget.omit({ sha: true }) })

  export const rollbackSubmitCreate = fn(RollbackSubmitCreateInput, (input) => {
    Session.get(input.sessionID)
    get(input.docID)
    return create({
      sessionID: input.sessionID,
      targetKind: "rollback",
      targetID: input.docID,
      docID: input.docID,
      actorID: input.actorID,
      names: input.names,
      promptBlob: JSON.stringify({ sha: input.sha, ...input.target }),
      timeoutMs: input.timeoutMs,
    })
  })

  export const stopSubmitCreate = fn(StopSubmitCreateInput, (input) => {
    Session.get(input.sessionID)
    get(input.docID)
    return create({
      sessionID: input.sessionID,
      targetKind: "stop",
      targetID: input.docID,
      docID: input.docID,
      actorID: input.actorID,
      names: input.names,
      promptBlob: "{}",
      timeoutMs: input.timeoutMs,
    })
  })

  export const questionSubmitCreate = fn(QuestionSubmitCreateInput, (input) => {
    Session.get(input.sessionID)
    return create({
      sessionID: input.sessionID,
      targetKind: "question",
      targetID: input.requestID,
      docID: null,
      actorID: input.actorID,
      names: input.names,
      promptBlob: JSON.stringify(input.payload),
      timeoutMs: input.timeoutMs,
    })
  })

  export const submitRespond = fn(SubmitRespondInput, (input) => {
    const row = Database.use((db) =>
      db
        .select()
        .from(DocSubmitTable)
        .where(and(eq(DocSubmitTable.session_id, input.sessionID), eq(DocSubmitTable.id, input.submitID)))
        .get(),
    )
    if (!row) throw new NotFoundError({ message: "Doc submit not found" })
    const next = expire(row)
    if (next.status !== "pending") return read(next)

    const actor = Database.use((db) =>
      db
        .select()
        .from(DocSubmitActorTable)
        .where(and(eq(DocSubmitActorTable.submit_id, input.submitID), eq(DocSubmitActorTable.actor_id, input.actorID)))
        .get(),
    )
    if (!actor) throw new NotFoundError({ message: "Doc submit actor not found" })

    if (input.action === "cancel") {
      const item = Database.use((db) =>
        db
          .update(DocSubmitTable)
          .set({ status: "cancelled", cancelled_by: input.actorID, time_updated: Date.now() })
          .where(eq(DocSubmitTable.id, input.submitID))
          .returning()
          .get(),
      )
      if (!item) throw new NotFoundError({ message: "Doc submit not found" })
      done(input.submitID)
      const state = read(item)
      cast("cancelled", state)
      return state
    }

    if (actor.status !== "approved") {
      Database.use((db) =>
        db
          .update(DocSubmitActorTable)
          .set({ status: "approved", time_responded: Date.now(), auto: false })
          .where(
            and(eq(DocSubmitActorTable.submit_id, input.submitID), eq(DocSubmitActorTable.actor_id, input.actorID)),
          )
          .run(),
      )
    }

    const state = read(next)
    if (!agreed(state)) {
      cast("updated", state)
      return state
    }

    const finished = finalize(next)
    if (!finished) throw new NotFoundError({ message: "Doc submit not found" })
    return finished
  })

  // 남은 참여 인원 전원이 동의했는지. 0명은 동의가 아니다.
  function agreed(state: SubmitState) {
    return state.actors.length > 0 && state.actors.every((item) => item.status === "approved")
  }

  // Mark a pending submit as sent and fire its action. Shared by the last-approval path in
  // submitRespond and by leave() when the last non-approved member drops out of the vote.
  function finalize(row: SubmitRow) {
    const sent = Database.use((db) =>
      db
        .update(DocSubmitTable)
        .set({ status: "sent", time_updated: Date.now() })
        .where(eq(DocSubmitTable.id, row.id))
        .returning()
        .get(),
    )
    if (!sent) return
    done(row.id)
    const finished = read(sent)
    cast("sent", finished)
    send(sent)
    return finished
  }

  function online(route: string, actorID: ActorID) {
    const set = peers.get(route)
    return set ? Array.from(set).some((item) => item.actorID === actorID) : false
  }

  // 남은 전원이 동의했고 지금 모두 접속해 있을 때만 보낸다. 끊긴 채 유예 중인 사람의 표로는 보내지 않는다.
  function evaluate(row: SubmitRow) {
    const state = read(row)
    if (agreed(state) && state.actors.every((item) => online(rowRoute(row), item.actorID))) return finalize(row)
    return state
  }

  // 참여 인원 기준 판단, 퇴장 쪽: 나간 사람들은 결론 나지 않은 모든 투표에서 표와 함께 빠지고, 남은 인원으로
  // 한 번만 다시 판단한다. 요청자도 예외가 아니다. 아무도 남지 않으면 보내지 않는다.
  function leave(route: string, actorIDs: ActorID[]) {
    for (const row of pendingRows(route)) {
      const next = expire(row)
      if (next.status !== "pending") continue
      const gone = read(next).actors.filter((item) => actorIDs.includes(item.actorID))
      if (gone.length === 0) continue
      Database.use((db) =>
        db
          .delete(DocSubmitActorTable)
          .where(
            and(
              eq(DocSubmitActorTable.submit_id, next.id),
              inArray(
                DocSubmitActorTable.actor_id,
                gone.map((item) => item.actorID),
              ),
            ),
          )
          .run(),
      )
      const state = evaluate(next)
      if (state?.status === "pending") cast("updated", state)
    }
  }

  // Dynamic membership, join side: a peer connecting while a vote is pending becomes a pending
  // member of it. This covers late joiners AND clients whose socket happened to be down (reconnect
  // gap, reaped zombie, frozen tab) at create() time — they were the ones who previously never saw
  // the dialog at all. Members reconnecting just get the current state back. Returns the first
  // pending state so connect() can replay it to the joining peer.
  function join(route: string, actorID: ActorID) {
    let first: SubmitState | undefined
    for (const row of pendingRows(route)) {
      const next = expire(row)
      if (next.status !== "pending") continue
      if (!timers.has(next.id)) schedule(next)
      let state = read(next)
      const existing = state.actors.find((actor) => actor.actorID === actorID)
      const auto =
        (!existing || existing.status === "left") && autoKind(next.target_kind) && autoActors([actorID]).has(actorID)
      if (existing?.status === "left") {
        // 예전 규칙으로 "나감" 표시가 남은 사람이 돌아오면 다시 대기로 묻는다.
        Database.use((db) =>
          db
            .update(DocSubmitActorTable)
            .set({ status: auto ? "approved" : "pending", time_responded: auto ? Date.now() : null, auto })
            .where(and(eq(DocSubmitActorTable.submit_id, next.id), eq(DocSubmitActorTable.actor_id, actorID)))
            .run(),
        )
        state = read(extend(next))
        cast("updated", state)
      }
      if (!existing) {
        Database.use((db) =>
          db
            .insert(DocSubmitActorTable)
            .values({
              submit_id: next.id,
              actor_id: actorID,
              name: actorNames(next.session_id, [actorID])[0]!.name,
              status: auto ? "approved" : "pending",
              time_responded: auto ? Date.now() : null,
              auto,
            })
            .onConflictDoNothing()
            .run(),
        )
        state = read(extend(next))
        cast("updated", state)
      }
      if (existing?.status === "approved" || auto) {
        // 동의한 채 잠깐 끊겼던 사람이 돌아와 남은 전원이 접속·동의 상태가 되면 그때 보낸다.
        const after = evaluate(next)
        if (after?.status !== "pending") continue
      }
      first ??= state
    }
    return first
  }

  function cancelLeave(targetID: string, actorID: ActorID) {
    const map = offline.get(targetID)
    if (!map?.delete(actorID)) return
    if (map.size === 0) offline.delete(targetID)
    arm(targetID)
  }

  function scheduleLeave(targetID: string, actorID: ActorID, since = Date.now()) {
    const map = offline.get(targetID) ?? new Map<ActorID, number>()
    if (!map.has(actorID)) map.set(actorID, since)
    offline.set(targetID, map)
    arm(targetID)
  }

  // 대상마다 타이머 하나: 가장 먼저 유예가 끝나는 사람에 맞춘다.
  function arm(targetID: string) {
    const timer = leaveTimers.get(targetID)
    if (timer) clearTimeout(timer)
    leaveTimers.delete(targetID)
    const map = offline.get(targetID)
    if (!map) return
    const first = Math.min(...map.values())
    const next = setTimeout(
      () => {
        leaveTimers.delete(targetID)
        settleLeaves(targetID)
      },
      Math.max(0, first + VOTE_LEAVE_GRACE - Date.now()),
    )
    next.unref?.()
    leaveTimers.set(targetID, next)
  }

  function settleLeaves(targetID: string, now = Date.now()) {
    const map = offline.get(targetID)
    if (!map) return
    const gone: ActorID[] = []
    for (const [actorID, since] of map) {
      if (online(targetID, actorID)) {
        map.delete(actorID)
        continue
      }
      if (since + VOTE_LEAVE_GRACE > now) continue
      map.delete(actorID)
      gone.push(actorID)
    }
    if (map.size === 0) offline.delete(targetID)
    arm(targetID)
    if (gone.length) leave(targetID, gone)
  }

  // Test-only: settle every leave whose grace has passed by Date.now() (use with setSystemTime).
  export function leaveSweep() {
    for (const targetID of Array.from(offline.keys())) settleLeaves(targetID)
  }

  export const submitActive = fn(
    z.object({
      sessionID: SessionID.zod,
      docID: DocID.zod,
      actorID: ActorID.zod,
    }),
    (input) => active(input.sessionID, input.docID, input.actorID),
  )

  export const questionSubmitActive = fn(
    z.object({
      sessionID: SessionID.zod,
      requestID: z.string(),
      actorID: ActorID.zod,
    }),
    (input) => active(input.sessionID, input.requestID, input.actorID),
  )

  // Shared peer-attach core. `targetID` routes casts/leaves; the caller validates the target first.
  // Returns `stop` (run on socket close) and `pong` (call when the client answers a heartbeat ping).
  function connect(input: {
    sessionID: SessionID
    targetID: string
    route: string
    actorID: ActorID
    peer: { send: (data: string) => void; close?: () => void }
    observer?: boolean
  }) {
    // A spectator (?readonly=true) only WATCHES a vote: it joins `observers`, never `peers`, so it is
    // invisible to targets()/cast()/leave() and can never join or block consensus. It still gets the
    // in-progress state on connect (queried with NO actorID so membership isn't required to see it).
    if (input.observer) {
      const peer: LivePeer = { send: input.peer.send, close: input.peer.close, lastSeen: Date.now() }
      const set = observers.get(input.route) ?? new Set<LivePeer>()
      set.add(peer)
      observers.set(input.route, set)
      heartbeatStart()
      const state = active(input.sessionID, input.targetID)
      if (state) peer.send(JSON.stringify({ type: "created", state } satisfies SubmitEvent))
      const stop = () => {
        set.delete(peer)
        if (set.size === 0) observers.delete(input.route)
        heartbeatStop()
      }
      return Object.assign(stop, {
        pong: () => {
          peer.lastSeen = Date.now()
        },
      })
    }
    const peer: SubmitPeer = {
      actorID: input.actorID,
      send: input.peer.send,
      close: input.peer.close,
      lastSeen: Date.now(),
    }
    const set = peers.get(input.route) ?? new Set<SubmitPeer>()
    set.add(peer)
    peers.set(input.route, set)
    heartbeatStart()
    cancelLeave(input.route, input.actorID)
    // Unconditional replay: whatever vote is pending right now is sent to every connecting peer,
    // and a peer that isn't a member yet is joined to it (dynamic membership). No membership gate —
    // that gate was how a client that blipped at create() time ended up never seeing the dialog.
    const state = join(input.route, input.actorID)
    // A send of this peer's that a stop vote took over while the peer was away. Its cancellation is
    // replayed ahead of the stop vote — whether that is still pending or has already ended — so the peer
    // closes the send's dialog with the real outcome and learns why (it carries the stored reason).
    // Only a send this stop vote dropped (superseded() records which one, so this is an exact match, not
    // a guess from timestamps): an earlier, rejected stop vote dropped its own, which this peer was
    // already told about. And only while it is still news (dropIsNews). Looked up by that stop's id, not
    // through recent()'s time window: the stop vote can stay open (30s, topped up on every join) well past
    // that window, and the send was dropped the moment it opened. The stop can be another team session's
    // (the consent socket is shared by the team), so the drop is looked up in the stop's own session.
    const replayDropped = (stop: SubmitState | undefined) => {
      if (stop?.targetKind !== "stop") return
      const dropped = Database.use((db) =>
        db
          .select()
          .from(DocSubmitTable)
          .where(
            and(eq(DocSubmitTable.session_id, stop.sessionID), eq(DocSubmitTable.cancelled_by_submit, stop.submitID)),
          )
          .all(),
      )
        .filter(dropIsNews)
        .map((row) => read(row))
        .find((item) => item.actors.some((actor) => actor.actorID === input.actorID))
      if (dropped) peer.send(JSON.stringify({ type: "cancelled", state: dropped } satisfies SubmitEvent))
    }
    if (state) {
      replayDropped(state)
      peer.send(JSON.stringify({ type: "created", state } satisfies SubmitEvent))
    } else {
      // No live vote — but if one resolved moments ago, replay its terminal state so a
      // client that missed the cast() (e.g. reconnected just after) can update its dialog.
      // That vote can be a dropped send itself (the stop passed without this peer, or the two share a
      // timestamp); the same rule applies to it.
      const last = recent(input.sessionID, input.targetID, input.actorID)
      replayDropped(last?.state)
      if (last && (!droppedByStop(last.row) || dropIsNews(last.row)))
        peer.send(
          JSON.stringify({ type: last.state.status as SubmitEvent["type"], state: last.state } satisfies SubmitEvent),
        )
    }
    // Returns the disposer (run on socket close); `.pong` refreshes liveness on a heartbeat reply.
    const stop = () => {
      set.delete(peer)
      if (!Array.from(set).some((item) => item.actorID === peer.actorID)) scheduleLeave(input.route, peer.actorID)
      if (set.size === 0) peers.delete(input.route)
      heartbeatStop()
    }
    return Object.assign(stop, {
      pong: () => {
        peer.lastSeen = Date.now()
      },
    })
  }

  export const submitConnect = fn(
    z.object({
      sessionID: SessionID.zod,
      docID: DocID.zod,
      actorID: ActorID.zod,
      peer: z.custom<{ send: (data: string) => void; close?: () => void }>(),
      observer: z.boolean().optional(),
    }),
    (input) => {
      Session.get(input.sessionID)
      get(input.docID)
      // Before joining: a peer coming back after a restart must not be joined to a stop vote that has
      // nothing left to stop (and shown its dialog). Without an instance context (the socket opened outside
      // the request's), close it from the session's own instance instead — the peer is then told it closed.
      if (bound()) closeStaleStops(input.sessionID)
      else
        inSession(input.sessionID, () => closeStaleStops(input.sessionID)).catch((err) =>
          Log.Default.warn("stale stop close", { err: String(err) }),
        )
      return connect({
        sessionID: input.sessionID,
        targetID: input.docID,
        route: teamRoute(input.sessionID),
        actorID: input.actorID,
        peer: input.peer,
        observer: input.observer,
      })
    },
  )

  export const questionSubmitConnect = fn(
    z.object({
      sessionID: SessionID.zod,
      requestID: z.string(),
      actorID: ActorID.zod,
      peer: z.custom<{ send: (data: string) => void; close?: () => void }>(),
      observer: z.boolean().optional(),
    }),
    (input) => {
      Session.get(input.sessionID)
      return connect({
        sessionID: input.sessionID,
        targetID: input.requestID,
        route: input.requestID,
        actorID: input.actorID,
        peer: input.peer,
        observer: input.observer,
      })
    },
  )

  // ── Question answer draft + presence relay ─────────────────────────────────────────────────
  // Lets several participants co-edit one shared answer set before a consent send. State is
  // authoritative in-memory per requestID and relayed to connected peers over a bidirectional ws;
  // it is ephemeral and GC'd when the question resolves. Single-choice answers are last-write-wins;
  // multi-choice toggles are commutative; custom text is per-field last-write-wins.

  export const QuestionDraft = z
    .object({
      requestID: z.string(),
      sessionID: SessionID.zod,
      answers: z.array(z.array(z.string())),
      custom: z.array(z.string()),
      customOn: z.array(z.boolean()),
      // Shared current question index — navigation is group-synced (all participants move together).
      step: z.number(),
      rev: z.number(),
    })
    .meta({ ref: "QuestionDraft" })
  export type QuestionDraft = z.infer<typeof QuestionDraft>

  export const QuestionDraftOp = z
    .discriminatedUnion("kind", [
      // Single-choice: replace the question's answer outright (LWW). null clears it.
      z.object({ kind: z.literal("single"), q: z.number(), value: z.string().nullable() }),
      // Multi-choice: add/remove one predefined label (commutative across actors).
      z.object({ kind: z.literal("toggle"), q: z.number(), label: z.string(), on: z.boolean() }),
      // Custom "직접 답변": text + toggle. `multi` mirrors the dock's single vs multi custom handling.
      z.object({ kind: z.literal("custom"), q: z.number(), text: z.string(), on: z.boolean(), multi: z.boolean() }),
      // Group-synced navigation: move the shared current question index for everyone.
      z.object({ kind: z.literal("step"), value: z.number() }),
    ])
    .meta({ ref: "QuestionDraftOp" })
  export type QuestionDraftOp = z.infer<typeof QuestionDraftOp>

  export const QuestionPresenceEntry = z
    .object({
      actorID: ActorID.zod,
      name: z.string(),
      color: z.string(),
      qIndex: z.number(),
      selection: z.array(z.string()),
      customFocused: z.boolean(),
      autoConsent: z.boolean().optional(),
    })
    .meta({ ref: "QuestionPresenceEntry" })
  export type QuestionPresenceEntry = z.infer<typeof QuestionPresenceEntry>

  export const QuestionChannelEvent = z
    .object({
      type: z.enum(["draft", "presence"]),
      draft: QuestionDraft.optional(),
      presence: QuestionPresenceEntry.array().optional(),
    })
    .meta({ ref: "QuestionChannelEvent" })
  export type QuestionChannelEvent = z.infer<typeof QuestionChannelEvent>

  type DraftPeer = { actorID: ActorID; send: (data: string) => void; close?: () => void; lastSeen: number }
  const drafts = new Map<string, QuestionDraft>()
  const presences = new Map<string, Map<ActorID, QuestionPresenceEntry>>()
  const draftPeers = new Map<string, Set<DraftPeer>>()
  const draftLeaveTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function castDraft(requestID: string) {
    const set = draftPeers.get(requestID)
    const draft = drafts.get(requestID)
    if (!set || !draft) return
    const data = JSON.stringify({ type: "draft", draft } satisfies QuestionChannelEvent)
    set.forEach((peer) => peer.send(data))
  }

  function castPresence(requestID: string) {
    const set = draftPeers.get(requestID)
    if (!set) return
    const list = Array.from(presences.get(requestID)?.values() ?? [])
    const data = JSON.stringify({ type: "presence", presence: list } satisfies QuestionChannelEvent)
    set.forEach((peer) => peer.send(data))
  }

  function ensureDraft(sessionID: SessionID, requestID: string) {
    let draft = drafts.get(requestID)
    if (!draft) {
      draft = { requestID, sessionID, answers: [], custom: [], customOn: [], step: 0, rev: 0 }
      drafts.set(requestID, draft)
    }
    return draft
  }

  export const questionDraftApply = fn(
    z.object({ sessionID: SessionID.zod, requestID: z.string(), op: QuestionDraftOp }),
    (input) => {
      const draft = ensureDraft(input.sessionID, input.requestID)
      const op = input.op
      // Group-synced navigation has no `q` — apply it before the per-question padding below.
      if (op.kind === "step") {
        draft.step = Math.max(0, Math.floor(op.value))
        draft.rev += 1
        castDraft(input.requestID)
        return draft
      }
      while (draft.answers.length <= op.q) draft.answers.push([])
      while (draft.custom.length <= op.q) draft.custom.push("")
      while (draft.customOn.length <= op.q) draft.customOn.push(false)

      if (op.kind === "single") {
        draft.answers[op.q] = op.value === null ? [] : [op.value]
        draft.customOn[op.q] = false
      } else if (op.kind === "toggle") {
        const cur = draft.answers[op.q] ?? []
        draft.answers[op.q] = op.on
          ? cur.includes(op.label)
            ? cur
            : [...cur, op.label]
          : cur.filter((item) => item !== op.label)
      } else {
        const prev = (draft.custom[op.q] ?? "").trim()
        const next = op.text.trim()
        draft.custom[op.q] = op.text
        draft.customOn[op.q] = op.on
        if (op.multi) {
          let cur = draft.answers[op.q] ?? []
          if (prev) cur = cur.filter((item) => item.trim() !== prev)
          if (op.on && next && !cur.some((item) => item.trim() === next)) cur = [...cur, op.text]
          draft.answers[op.q] = cur
        } else {
          draft.answers[op.q] = op.on && next ? [op.text] : []
        }
      }
      draft.rev += 1
      castDraft(input.requestID)
      return draft
    },
  )

  export const questionPresenceSet = fn(
    z.object({ sessionID: SessionID.zod, requestID: z.string(), entry: QuestionPresenceEntry }),
    (input) => {
      const map = presences.get(input.requestID) ?? new Map<ActorID, QuestionPresenceEntry>()
      map.set(input.entry.actorID, input.entry)
      presences.set(input.requestID, map)
      castPresence(input.requestID)
    },
  )

  function dropPresence(requestID: string, actorID: ActorID) {
    const map = presences.get(requestID)
    if (!map) return
    if (map.delete(actorID)) castPresence(requestID)
    if (map.size === 0) presences.delete(requestID)
  }

  function draftLeaveKey(requestID: string, actorID: ActorID) {
    return `draft:${requestID}:${actorID}`
  }

  function cancelDraftLeave(requestID: string, actorID: ActorID) {
    const key = draftLeaveKey(requestID, actorID)
    const timer = draftLeaveTimers.get(key)
    if (!timer) return
    clearTimeout(timer)
    draftLeaveTimers.delete(key)
  }

  function scheduleDraftLeave(requestID: string, actorID: ActorID) {
    cancelDraftLeave(requestID, actorID)
    const key = draftLeaveKey(requestID, actorID)
    draftLeaveTimers.set(
      key,
      setTimeout(() => {
        draftLeaveTimers.delete(key)
        const set = draftPeers.get(requestID)
        const online = set ? Array.from(set).some((peer) => peer.actorID === actorID) : false
        if (online) return
        dropPresence(requestID, actorID)
      }, LEAVE_GRACE),
    )
  }

  // GC a resolved question's shared state. Called on reply/reject (vote path and Bus events).
  export function questionDraftReset(requestID: string) {
    drafts.delete(requestID)
    presences.delete(requestID)
    castPresence(requestID)
  }

  export const questionDraftConnect = fn(
    z.object({
      sessionID: SessionID.zod,
      requestID: z.string(),
      actorID: ActorID.zod,
      peer: z.custom<{ send: (data: string) => void; close?: () => void }>(),
    }),
    (input) => {
      Session.get(input.sessionID)
      const peer: DraftPeer = {
        actorID: input.actorID,
        send: input.peer.send,
        close: input.peer.close,
        lastSeen: Date.now(),
      }
      const set = draftPeers.get(input.requestID) ?? new Set<DraftPeer>()
      set.add(peer)
      draftPeers.set(input.requestID, set)
      heartbeatStart()
      cancelDraftLeave(input.requestID, input.actorID)
      // Snapshot current draft + presence so a late joiner sees the in-progress shared answer.
      const draft = drafts.get(input.requestID)
      if (draft) peer.send(JSON.stringify({ type: "draft", draft } satisfies QuestionChannelEvent))
      const list = Array.from(presences.get(input.requestID)?.values() ?? [])
      if (list.length) peer.send(JSON.stringify({ type: "presence", presence: list } satisfies QuestionChannelEvent))
      const stop = () => {
        set.delete(peer)
        if (!Array.from(set).some((item) => item.actorID === peer.actorID))
          scheduleDraftLeave(input.requestID, peer.actorID)
        if (set.size === 0) draftPeers.delete(input.requestID)
        heartbeatStop()
      }
      return Object.assign(stop, {
        pong: () => {
          peer.lastSeen = Date.now()
        },
      })
    },
  )

  // ── Env value request draft + presence relay ───────────────────────────────────────────────
  // AI 가 띄운 값 요청 하나를 팀이 함께 채운다. 질문 초안과 모양은 같지만 나르는 게 비밀 값이라
  // 규칙이 두 가지 다르다.
  //   1) 관전자(readonly 뷰어)는 붙지 못한다 — 세션 actor 로 등록된 참여자만 받는다
  //   2) 요청이 닫히는 즉시 초안을 지운다(EnvRequest.Event.Resolved 구독)
  // 초안은 메모리에만 존재하고 디스크에도 모델 컨텍스트에도 가지 않는다.

  export const EnvDraft = z
    .object({
      requestID: z.string(),
      sessionID: SessionID.zod,
      // 앱이 읽을 환경변수 이름. AI 가 정한 값으로 시작하지만 참가자가 고칠 수 있다.
      key: z.string(),
      value: z.string(),
      rev: z.number(),
    })
    .meta({ ref: "EnvDraft" })
  export type EnvDraft = z.infer<typeof EnvDraft>

  export const EnvDraftOp = z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("key"), text: z.string() }),
      z.object({ kind: z.literal("value"), text: z.string() }),
    ])
    .meta({ ref: "EnvDraftOp" })
  export type EnvDraftOp = z.infer<typeof EnvDraftOp>

  export const EnvPresenceEntry = z
    .object({
      actorID: ActorID.zod,
      name: z.string(),
      color: z.string(),
      editing: z.boolean(),
    })
    .meta({ ref: "EnvPresenceEntry" })
  export type EnvPresenceEntry = z.infer<typeof EnvPresenceEntry>

  export const EnvChannelEvent = z
    .object({
      type: z.enum(["draft", "presence"]),
      draft: EnvDraft.optional(),
      presence: EnvPresenceEntry.array().optional(),
    })
    .meta({ ref: "EnvChannelEvent" })
  export type EnvChannelEvent = z.infer<typeof EnvChannelEvent>

  const envDrafts = new Map<string, EnvDraft>()
  const envPresences = new Map<string, Map<ActorID, EnvPresenceEntry>>()
  const envDraftPeers = new Map<string, Set<DraftPeer>>()
  const envDraftLeaveTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function castEnvDraft(requestID: string) {
    const set = envDraftPeers.get(requestID)
    const draft = envDrafts.get(requestID)
    if (!set || !draft) return
    const data = JSON.stringify({ type: "draft", draft } satisfies EnvChannelEvent)
    set.forEach((peer) => peer.send(data))
  }

  function castEnvPresence(requestID: string) {
    const set = envDraftPeers.get(requestID)
    if (!set) return
    const list = Array.from(envPresences.get(requestID)?.values() ?? [])
    const data = JSON.stringify({ type: "presence", presence: list } satisfies EnvChannelEvent)
    set.forEach((peer) => peer.send(data))
  }

  function ensureEnvDraft(sessionID: SessionID, requestID: string, key: string) {
    let draft = envDrafts.get(requestID)
    if (!draft) {
      draft = { requestID, sessionID, key, value: "", rev: 0 }
      envDrafts.set(requestID, draft)
    }
    return draft
  }

  // 이름과 값 모두 last-write-wins. 동시에 친 글자를 병합하지 않는 건 의도된 단순화다 —
  // 값은 대개 한 사람이 붙여넣고 나머지는 지켜보는 형태라 병합이 오히려 값을 망가뜨린다.
  export const envDraftApply = fn(
    z.object({ sessionID: SessionID.zod, requestID: z.string(), key: z.string(), op: EnvDraftOp }),
    (input) => {
      const draft = ensureEnvDraft(input.sessionID, input.requestID, input.key)
      if (input.op.kind === "key") draft.key = input.op.text
      else draft.value = input.op.text
      draft.rev += 1
      castEnvDraft(input.requestID)
      return draft
    },
  )

  export const envPresenceSet = fn(
    z.object({ sessionID: SessionID.zod, requestID: z.string(), entry: EnvPresenceEntry }),
    (input) => {
      const map = envPresences.get(input.requestID) ?? new Map<ActorID, EnvPresenceEntry>()
      map.set(input.entry.actorID, input.entry)
      envPresences.set(input.requestID, map)
      castEnvPresence(input.requestID)
    },
  )

  function dropEnvPresence(requestID: string, actorID: ActorID) {
    const map = envPresences.get(requestID)
    if (!map) return
    if (map.delete(actorID)) castEnvPresence(requestID)
    if (map.size === 0) envPresences.delete(requestID)
  }

  function scheduleEnvLeave(requestID: string, actorID: ActorID) {
    const key = `env:${requestID}:${actorID}`
    const existing = envDraftLeaveTimers.get(key)
    if (existing) clearTimeout(existing)
    envDraftLeaveTimers.set(
      key,
      setTimeout(() => {
        envDraftLeaveTimers.delete(key)
        const set = envDraftPeers.get(requestID)
        const online = set ? Array.from(set).some((peer) => peer.actorID === actorID) : false
        if (online) return
        dropEnvPresence(requestID, actorID)
      }, LEAVE_GRACE),
    )
  }

  function cancelEnvLeave(requestID: string, actorID: ActorID) {
    const key = `env:${requestID}:${actorID}`
    const timer = envDraftLeaveTimers.get(key)
    if (!timer) return
    clearTimeout(timer)
    envDraftLeaveTimers.delete(key)
  }

  /** 요청이 닫히면 공유 상태를 즉시 버린다. 남겨두면 나중에 붙는 클라이언트에게 값이 흘러간다. */
  export function envDraftReset(requestID: string) {
    envDrafts.delete(requestID)
    envPresences.delete(requestID)
    castEnvPresence(requestID)
  }

  export const envDraftConnect = fn(
    z.object({
      sessionID: SessionID.zod,
      requestID: z.string(),
      actorID: ActorID.zod,
      key: z.string(),
      peer: z.custom<{ send: (data: string) => void; close?: () => void }>(),
    }),
    (input) => {
      Session.get(input.sessionID)

      // 관전자 차단. readonly 뷰어는 actor 를 등록하지 않으므로 이 조회에서 걸러진다.
      const actor = Database.use((db) =>
        db
          .select()
          .from(SessionActorTable)
          .where(and(eq(SessionActorTable.session_id, input.sessionID), eq(SessionActorTable.actor_id, input.actorID)))
          .get(),
      )
      if (!actor) {
        input.peer.close?.()
        return undefined
      }

      const peer: DraftPeer = {
        actorID: input.actorID,
        send: input.peer.send,
        close: input.peer.close,
        lastSeen: Date.now(),
      }
      const set = envDraftPeers.get(input.requestID) ?? new Set<DraftPeer>()
      set.add(peer)
      envDraftPeers.set(input.requestID, set)
      heartbeatStart()
      cancelEnvLeave(input.requestID, input.actorID)

      // 늦게 들어온 사람도 팀이 지금까지 채운 내용을 그대로 본다.
      const draft = ensureEnvDraft(input.sessionID, input.requestID, input.key)
      peer.send(JSON.stringify({ type: "draft", draft } satisfies EnvChannelEvent))
      const list = Array.from(envPresences.get(input.requestID)?.values() ?? [])
      if (list.length) peer.send(JSON.stringify({ type: "presence", presence: list } satisfies EnvChannelEvent))

      const stop = () => {
        set.delete(peer)
        if (!Array.from(set).some((item) => item.actorID === peer.actorID))
          scheduleEnvLeave(input.requestID, peer.actorID)
        if (set.size === 0) envDraftPeers.delete(input.requestID)
        heartbeatStop()
      }
      return Object.assign(stop, {
        pong: () => {
          peer.lastSeen = Date.now()
        },
      })
    },
  )

  export const actorUpsert = fn(
    z.object({
      sessionID: SessionID.zod,
      actorID: ActorID.zod.optional(),
      userID: z.string().optional(),
      name: z.string().optional(),
      color: z.string().optional(),
      autoConsent: z.boolean().optional(),
    }),
    (input) => {
      Session.get(input.sessionID)

      // Identity resolution priority:
      //  1. An explicit actorID (tab-scoped client identity).
      //  2. Otherwise, if a userID is given, reuse that user's existing actor in this session so the
      //     SAME user is one collaborator across tabs/browsers/devices (and distinct users stay
      //     distinct → consent applies between them).
      //  3. Otherwise mint a fresh actor.
      const byUser =
        !input.actorID && input.userID
          ? Database.use((db) =>
              db
                .select()
                .from(SessionActorTable)
                .where(
                  and(eq(SessionActorTable.session_id, input.sessionID), eq(SessionActorTable.user_id, input.userID!)),
                )
                .get(),
            )
          : undefined
      const actorID = input.actorID ?? byUser?.actor_id ?? ActorID.ascending()
      const existing =
        byUser ??
        Database.use((db) =>
          db
            .select()
            .from(SessionActorTable)
            .where(and(eq(SessionActorTable.session_id, input.sessionID), eq(SessionActorTable.actor_id, actorID)))
            .get(),
        )

      const name = (input.name ? cap(input.name) : "") || existing?.name || fallback(actorID)
      const row = {
        session_id: input.sessionID,
        actor_id: actorID,
        user_id: input.userID ?? existing?.user_id ?? null,
        name,
        color: pickColor(input.sessionID, actorID, existing?.color, input.color),
        auto_consent: input.autoConsent ?? existing?.auto_consent ?? userAutoConsent(input.sessionID, input.userID),
        time_seen: Date.now(),
      }

      Database.use((db) =>
        db
          .insert(SessionActorTable)
          .values({
            ...row,
            time_created: existing?.time_created ?? Date.now(),
          })
          .onConflictDoUpdate({
            target: [SessionActorTable.session_id, SessionActorTable.actor_id],
            set: {
              user_id: row.user_id,
              name: row.name,
              color: row.color,
              auto_consent: row.auto_consent,
              time_seen: row.time_seen,
            },
          })
          .run(),
      )

      if (input.autoConsent !== undefined) {
        const changed = [actorID, ...userActors(input.sessionID, row.user_id, actorID, row.auto_consent)]
        if (row.auto_consent === (existing?.auto_consent ?? false)) changed.shift()
        for (const id of changed) {
          if (row.auto_consent) autoApprove(id)
          else autoRevoke(id)
        }
      }

      return {
        actorID,
        sessionID: input.sessionID,
        userID: row.user_id ?? undefined,
        name: row.name,
        color: row.color,
        autoConsent: row.auto_consent,
      }
    },
  )

  export const actorList = fn(SessionID.zod, (sessionID) => {
    Session.get(sessionID)
    return Database.use((db) =>
      db.select().from(SessionActorTable).where(eq(SessionActorTable.session_id, sessionID)).all(),
    ).map((row) => ({
      actorID: row.actor_id,
      sessionID: row.session_id,
      userID: row.user_id ?? undefined,
      name: row.name,
      color: row.color,
      autoConsent: row.auto_consent,
    }))
  })

  function teamSessions(sessionID: SessionID) {
    const directory = teamRoute(sessionID).slice(TEAM.length)
    return Database.use((db) =>
      db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.directory, directory)).all(),
    ).map((item) => item.id)
  }

  function userAutoConsent(sessionID: SessionID, userID?: string) {
    if (!userID) return false
    const sessions = teamSessions(sessionID)
    if (sessions.length === 0) return false
    const latest = Database.use((db) =>
      db
        .select({ value: SessionActorTable.auto_consent })
        .from(SessionActorTable)
        .where(and(inArray(SessionActorTable.session_id, sessions), eq(SessionActorTable.user_id, userID)))
        .orderBy(desc(SessionActorTable.time_seen))
        .get(),
    )
    return latest?.value ?? false
  }

  function userActors(sessionID: SessionID, userID: string | null, self: ActorID, value: boolean) {
    if (!userID) return []
    const sessions = teamSessions(sessionID)
    if (sessions.length === 0) return []
    const stale = Database.use((db) =>
      db
        .select({ actorID: SessionActorTable.actor_id })
        .from(SessionActorTable)
        .where(
          and(
            inArray(SessionActorTable.session_id, sessions),
            eq(SessionActorTable.user_id, userID),
            ne(SessionActorTable.actor_id, self),
            ne(SessionActorTable.auto_consent, value),
          ),
        )
        .all(),
    ).map((item) => item.actorID)
    if (stale.length === 0) return []
    Database.use((db) =>
      db
        .update(SessionActorTable)
        .set({ auto_consent: value })
        .where(and(inArray(SessionActorTable.session_id, sessions), inArray(SessionActorTable.actor_id, stale)))
        .run(),
    )
    return stale
  }

  function autoRevoke(actorID: ActorID) {
    const rows = Database.use((db) =>
      db.select().from(DocSubmitTable).where(eq(DocSubmitTable.status, "pending")).all(),
    )
    for (const row of rows) {
      if (!autoKind(row.target_kind) || row.actor_id === actorID) continue
      const next = expire(row)
      if (next.status !== "pending") continue
      const updated = Database.use((db) =>
        db
          .update(DocSubmitActorTable)
          .set({ status: "pending", time_responded: null, auto: false })
          .where(
            and(
              eq(DocSubmitActorTable.submit_id, next.id),
              eq(DocSubmitActorTable.actor_id, actorID),
              eq(DocSubmitActorTable.status, "approved"),
              eq(DocSubmitActorTable.auto, true),
            ),
          )
          .returning()
          .get(),
      )
      if (!updated) continue
      cast("updated", read(next))
    }
  }

  function autoApprove(actorID: ActorID) {
    const rows = Database.use((db) =>
      db.select().from(DocSubmitTable).where(eq(DocSubmitTable.status, "pending")).all(),
    )
    for (const row of rows) {
      if (!autoKind(row.target_kind)) continue
      const next = expire(row)
      if (next.status !== "pending") continue
      const updated = Database.use((db) =>
        db
          .update(DocSubmitActorTable)
          .set({ status: "approved", time_responded: Date.now(), auto: true })
          .where(
            and(
              eq(DocSubmitActorTable.submit_id, next.id),
              eq(DocSubmitActorTable.actor_id, actorID),
              eq(DocSubmitActorTable.status, "pending"),
            ),
          )
          .returning()
          .get(),
      )
      if (!updated) continue
      const state = evaluate(next)
      if (state?.status === "pending") cast("updated", state)
    }
  }
}
