import { join } from "node:path"
import {
  createAgentSession,
  SessionManager,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent"
import { Bus } from "./bus"
import { Id } from "./id"
import { model, modelRuntime, PROVIDER_ID } from "./provider"
import { Store, type MessageInfo, type MessageWithParts, type Part, type SessionRecord } from "./store"
import { fileDiff, readText, resultText, toolInput, toolName, toolTitle } from "./tools"

type Status = { type: "idle" } | { type: "busy" } | { type: "retry"; attempt: number; message: string; next: number }

type Turn = {
  user: string
  assistant?: MessageWithParts
  blocks: Map<number, Part>
  tools: Map<string, Part>
  before: Map<string, string | undefined>
}

type Live = {
  record: SessionRecord
  agent: AgentSession
  turn?: Turn
  queue: string[]
}

const live = new Map<string, Live>()
const statuses = new Map<string, Status>()
const diffs = new Map<string, Map<string, { before: string | undefined; after: string | undefined }>>()

export const TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"]

export function statusMap() {
  return Object.fromEntries([...statuses.entries()].filter(([, value]) => value.type !== "idle"))
}

function setStatus(record: SessionRecord, status: Status) {
  statuses.set(record.info.id, status)
  Bus.publish(record.info.directory, {
    type: "session.status",
    properties: { sessionID: record.info.id, status },
  })
  if (status.type === "idle") {
    Bus.publish(record.info.directory, { type: "session.idle", properties: { sessionID: record.info.id } })
  }
}

function publishMessage(record: SessionRecord, info: MessageInfo) {
  Bus.publish(record.info.directory, { type: "message.updated", properties: { sessionID: record.info.id, info } })
}

function publishPart(record: SessionRecord, part: Part) {
  Bus.publish(record.info.directory, {
    type: "message.part.updated",
    properties: { sessionID: record.info.id, part, time: Date.now() },
  })
}

function publishDelta(record: SessionRecord, part: Part, delta: string) {
  Bus.publish(record.info.directory, {
    type: "message.part.delta",
    properties: { sessionID: record.info.id, messageID: part.messageID, partID: part.id, field: "text", delta },
  })
}

export function touchSession(record: SessionRecord) {
  record.info.time.updated = Date.now()
  Bus.publish(record.info.directory, {
    type: "session.updated",
    properties: { sessionID: record.info.id, info: record.info },
  })
  Store.save(record.info.id)
}

function addPart(record: SessionRecord, message: MessageWithParts, part: Part) {
  message.parts.push(part)
  publishPart(record, part)
  Store.save(record.info.id)
}

function updatePart(record: SessionRecord, part: Part) {
  publishPart(record, part)
  Store.save(record.info.id)
}

function trackDiff(sessionID: string, file: string, before: string | undefined, after: string | undefined) {
  const map = diffs.get(sessionID) ?? new Map()
  const prev = map.get(file)
  map.set(file, { before: prev ? prev.before : before, after })
  diffs.set(sessionID, map)
}

export function sessionDiff(sessionID: string) {
  const map = diffs.get(sessionID)
  if (!map) return []
  return [...map.entries()].map(([file, value]) => fileDiff(file, value.before, value.after))
}

function startAssistant(state: Live, turn: Turn) {
  const record = state.record
  const now = Date.now()
  const info: MessageInfo = {
    id: Id.ascending("message"),
    sessionID: record.info.id,
    role: "assistant",
    time: { created: now },
    parentID: turn.user,
    modelID: state.agent.model?.id ?? "",
    providerID: PROVIDER_ID,
    mode: "build",
    agent: "build",
    path: { cwd: record.info.directory, root: record.info.directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  const message: MessageWithParts = { info, parts: [] }
  record.messages.push(message)
  turn.assistant = message
  turn.blocks.clear()
  publishMessage(record, info)
  addPart(record, message, {
    id: Id.ascending("part"),
    sessionID: record.info.id,
    messageID: info.id,
    type: "step-start",
  })
  return message
}

function finishAssistant(state: Live, turn: Turn, piMessage: any) {
  const record = state.record
  const message = turn.assistant
  if (!message) return
  const usage = piMessage?.usage
  const tokens = {
    total: usage?.totalTokens ?? 0,
    input: usage?.input ?? 0,
    output: usage?.output ?? 0,
    reasoning: usage?.reasoning ?? 0,
    cache: { read: usage?.cacheRead ?? 0, write: usage?.cacheWrite ?? 0 },
  }
  const cost = usage?.cost?.total ?? 0
  const reason = String(piMessage?.stopReason ?? "stop")
  for (const part of message.parts) {
    if ((part.type === "text" || part.type === "reasoning") && part.time && !(part.time as any).end) {
      ;(part.time as any).end = Date.now()
      updatePart(record, part)
    }
  }
  addPart(record, message, {
    id: Id.ascending("part"),
    sessionID: record.info.id,
    messageID: message.info.id,
    type: "step-finish",
    reason: reason === "toolUse" ? "tool-calls" : reason,
    cost,
    tokens,
  })
  message.info.tokens = tokens
  message.info.cost = cost
  message.info.finish = reason === "toolUse" ? "tool-calls" : reason
  ;(message.info.time as any).completed = Date.now()
  if (reason === "aborted") {
    message.info.error = { name: "MessageAbortedError", data: { message: "중지했어요" } }
  } else if (reason === "error") {
    message.info.error = { name: "UnknownError", data: { message: piMessage?.errorMessage ?? "알 수 없는 오류" } }
  }
  publishMessage(record, message.info)
  turn.assistant = undefined
}

function onEvent(state: Live, event: AgentSessionEvent) {
  const record = state.record
  const turn = state.turn
  const cwd = record.info.directory

  if (event.type === "agent_settled") {
    flushDiff(record)
    state.turn = undefined
    setStatus(record, { type: "idle" })
    Store.save(record.info.id, true)
    const next = state.queue.shift()
    if (next) void run(state, next)
    return
  }
  if (event.type === "auto_retry_start") {
    setStatus(record, {
      type: "retry",
      attempt: event.attempt,
      message: event.errorMessage,
      next: Date.now() + event.delayMs,
    })
    return
  }
  if (event.type === "auto_retry_end") {
    setStatus(record, { type: "busy" })
    return
  }
  if (!turn) return

  if (event.type === "message_start" && (event.message as any).role === "assistant") {
    startAssistant(state, turn)
    return
  }
  if (event.type === "message_update") {
    const message = turn.assistant ?? startAssistant(state, turn)
    const update = event.assistantMessageEvent as any
    const kind = String(update.type)
    if (kind === "text_start" || kind === "thinking_start") {
      const part: Part = {
        id: Id.ascending("part"),
        sessionID: record.info.id,
        messageID: message.info.id,
        type: kind === "text_start" ? "text" : "reasoning",
        text: "",
        time: { start: Date.now() },
      }
      turn.blocks.set(update.contentIndex, part)
      addPart(record, message, part)
      return
    }
    if (kind === "text_delta" || kind === "thinking_delta") {
      const part = turn.blocks.get(update.contentIndex)
      if (!part) return
      part.text = String(part.text ?? "") + update.delta
      publishDelta(record, part, update.delta)
      Store.save(record.info.id)
      return
    }
    if (kind === "text_end" || kind === "thinking_end") {
      const part = turn.blocks.get(update.contentIndex)
      if (!part) return
      part.text = update.content
      part.time = { ...(part.time as object), end: Date.now() }
      updatePart(record, part)
      return
    }
    if (kind === "toolcall_start") {
      const part: Part = {
        id: Id.ascending("part"),
        sessionID: record.info.id,
        messageID: message.info.id,
        type: "tool",
        callID: "",
        tool: "",
        state: { status: "pending", input: {}, raw: "" },
      }
      turn.blocks.set(update.contentIndex, part)
      addPart(record, message, part)
      return
    }
    if (kind === "toolcall_end") {
      const part = turn.blocks.get(update.contentIndex)
      if (!part) return
      const call = update.toolCall
      part.callID = call.id
      part.tool = toolName(call.name)
      part.state = { status: "pending", input: toolInput(call.name, call.arguments ?? {}, cwd), raw: "" }
      turn.tools.set(call.id, part)
      updatePart(record, part)
      return
    }
    return
  }
  if (event.type === "message_end" && (event.message as any).role === "assistant") {
    finishAssistant(state, turn, event.message)
    return
  }
  if (event.type === "tool_execution_start") {
    const part = turn.tools.get(event.toolCallId)
    if (!part) return
    const input = toolInput(event.toolName, event.args ?? {}, cwd)
    if (event.toolName === "edit" || event.toolName === "write") {
      const file = String(input.filePath)
      turn.before.set(event.toolCallId, readText(file))
    }
    part.state = {
      status: "running",
      input,
      title: toolTitle(event.toolName, event.args ?? {}, cwd),
      metadata: {},
      time: { start: Date.now() },
    }
    updatePart(record, part)
    return
  }
  if (event.type === "tool_execution_update") {
    const part = turn.tools.get(event.toolCallId)
    if (!part || event.toolName !== "bash") return
    const output = resultText(event.partialResult)
    const current = part.state as any
    part.state = { ...current, metadata: { ...(current.metadata ?? {}), output } }
    updatePart(record, part)
    return
  }
  if (event.type === "tool_execution_end") {
    const part = turn.tools.get(event.toolCallId)
    if (!part) return
    const current = part.state as any
    const input = current.input ?? toolInput(event.toolName, {}, cwd)
    const start = current.time?.start ?? Date.now()
    const output = resultText(event.result)
    const metadata: Record<string, unknown> = {}
    if (event.toolName === "bash") metadata.output = output
    if ((event.toolName === "edit" || event.toolName === "write") && !event.isError) {
      const file = String(input.filePath)
      const before = turn.before.get(event.toolCallId)
      const after = readText(file)
      metadata.filediff = fileDiff(file, before, after)
      trackDiff(record.info.id, file, before, after)
    }
    part.state = event.isError
      ? {
          status: "error",
          input,
          error: output || "도구 실행에 실패했어요",
          metadata,
          time: { start, end: Date.now() },
        }
      : {
          status: "completed",
          input,
          output,
          title: current.title ?? toolTitle(event.toolName, {}, cwd),
          metadata,
          time: { start, end: Date.now() },
        }
    updatePart(record, part)
    return
  }
}

function flushDiff(record: SessionRecord) {
  Bus.publish(record.info.directory, {
    type: "session.diff",
    properties: { sessionID: record.info.id, diff: sessionDiff(record.info.id) },
  })
}

async function open(record: SessionRecord) {
  const existing = live.get(record.info.id)
  if (existing) return existing
  const cwd = record.info.directory
  const sessionDir = join(Store.piDir(), "sessions")
  const sessionManager = record.piSessionFile
    ? SessionManager.open(record.piSessionFile, sessionDir)
    : SessionManager.create(cwd, sessionDir)
  const { session } = await createAgentSession({
    cwd,
    agentDir: Store.piDir(),
    modelRuntime: await modelRuntime(),
    model: await model(),
    thinkingLevel: "medium",
    tools: TOOLS,
    sessionManager,
  })
  record.piSessionFile = session.sessionFile
  Store.save(record.info.id, true)
  const state: Live = { record, agent: session, queue: [] }
  session.subscribe((event) => onEvent(state, event))
  live.set(record.info.id, state)
  return state
}

async function run(state: Live, userMessageID: string) {
  const record = state.record
  const message = record.messages.find((item) => item.info.id === userMessageID)
  if (!message) return
  const text = message.parts
    .filter((part) => part.type === "text" && !part.synthetic)
    .map((part) => String(part.text ?? ""))
    .join("\n")
  state.turn = { user: userMessageID, blocks: new Map(), tools: new Map(), before: new Map() }
  setStatus(record, { type: "busy" })
  try {
    await state.agent.prompt(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    Bus.publish(record.info.directory, {
      type: "session.error",
      properties: { sessionID: record.info.id, error: { name: "UnknownError", data: { message } } },
    })
    if (state.turn) {
      state.turn = undefined
      setStatus(record, { type: "idle" })
    }
  }
}

export type PromptInput = {
  messageID?: string
  parts: { id?: string; type: string; text?: string; synthetic?: boolean }[]
  model?: { providerID: string; modelID: string }
  agent?: string
}

export function addUserMessage(record: SessionRecord, input: PromptInput) {
  const id = input.messageID ?? Id.ascending("message")
  const info: MessageInfo = {
    id,
    sessionID: record.info.id,
    role: "user",
    time: { created: Date.now() },
    agent: input.agent ?? "build",
    model: input.model ?? { providerID: PROVIDER_ID, modelID: "" },
  }
  const message: MessageWithParts = { info, parts: [] }
  record.messages.push(message)
  publishMessage(record, info)
  for (const part of input.parts) {
    if (part.type !== "text") continue
    addPart(record, message, {
      id: part.id ?? Id.ascending("part"),
      sessionID: record.info.id,
      messageID: id,
      type: "text",
      text: part.text ?? "",
      synthetic: part.synthetic,
    })
  }
  if (record.info.title.startsWith("New session")) {
    const first = input.parts.find((part) => part.type === "text" && part.text)?.text ?? ""
    const title = first.replace(/\s+/g, " ").trim().slice(0, 40)
    if (title) record.info.title = title
  }
  touchSession(record)
  return message
}

export async function prompt(record: SessionRecord, input: PromptInput) {
  const message = addUserMessage(record, input)
  const state = await open(record)
  if (state.turn) {
    state.queue.push(message.info.id)
    return message
  }
  void run(state, message.info.id)
  return message
}

export async function abort(sessionID: string) {
  const state = live.get(sessionID)
  if (!state) return
  state.queue = []
  await state.agent.abort()
}

export function dispose(sessionID: string) {
  const state = live.get(sessionID)
  if (!state) return
  state.agent.dispose()
  live.delete(sessionID)
}

export function disposeAll() {
  for (const id of [...live.keys()]) dispose(id)
}
