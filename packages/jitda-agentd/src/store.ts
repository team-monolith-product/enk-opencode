import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type SessionInfo = {
  id: string
  slug: string
  projectID: string
  directory: string
  parentID?: string
  title: string
  version: string
  time: { created: number; updated: number; archived?: number }
  revert?: { messageID: string; partID?: string; snapshot?: string; diff?: string }
}

export type MessageInfo = Record<string, unknown> & { id: string; sessionID: string; role: "user" | "assistant" }
export type Part = Record<string, unknown> & { id: string; sessionID: string; messageID: string; type: string }
export type MessageWithParts = { info: MessageInfo; parts: Part[] }

export type SessionRecord = {
  info: SessionInfo
  piSessionFile?: string
  messages: MessageWithParts[]
}

export type ProjectInfo = {
  id: string
  worktree: string
  vcs?: "git"
  name?: string
  icon?: { url?: string; override?: string; color?: string }
  time: { created: number; updated: number; initialized?: number }
  sandboxes: string[]
}

export const VERSION = "jitda-agentd"

export function root() {
  return process.env.JITDA_HOME ?? join(homedir(), ".jitda")
}

function dir(...parts: string[]) {
  const path = join(root(), ...parts)
  mkdirSync(path, { recursive: true })
  return path
}

function writeJson(path: string, value: unknown) {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(value))
  renameSync(tmp, path)
}

function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T
  } catch {
    return undefined
  }
}

const sessions = new Map<string, SessionRecord>()
const pending = new Map<string, ReturnType<typeof setTimeout>>()
let loaded = false

function load() {
  if (loaded) return
  loaded = true
  const base = dir("sessions")
  for (const file of readdirSync(base)) {
    if (!file.endsWith(".json")) continue
    const record = readJson<SessionRecord>(join(base, file))
    if (record?.info?.id) sessions.set(record.info.id, record)
  }
}

function flush(id: string) {
  const record = sessions.get(id)
  if (!record) return
  writeJson(join(dir("sessions"), `${id}.json`), record)
}

export const Store = {
  sessions() {
    load()
    return [...sessions.values()]
  },
  session(id: string) {
    load()
    return sessions.get(id)
  },
  put(record: SessionRecord) {
    load()
    sessions.set(record.info.id, record)
    Store.save(record.info.id, true)
  },
  save(id: string, now = false) {
    const timer = pending.get(id)
    if (timer) clearTimeout(timer)
    if (now) {
      pending.delete(id)
      flush(id)
      return
    }
    pending.set(
      id,
      setTimeout(() => {
        pending.delete(id)
        flush(id)
      }, 250),
    )
  },
  remove(id: string) {
    load()
    sessions.delete(id)
    rmSync(join(dir("sessions"), `${id}.json`), { force: true })
  },
  flushAll() {
    for (const id of [...pending.keys()]) Store.save(id, true)
  },
  projects() {
    return readJson<ProjectInfo[]>(join(dir(), "projects.json")) ?? []
  },
  project(worktree: string) {
    const list = Store.projects()
    const existing = list.find((item) => item.worktree === worktree)
    if (existing) return existing
    const now = Date.now()
    const project: ProjectInfo = {
      id: createHash("sha1").update(worktree).digest("hex"),
      worktree,
      vcs: existsSync(join(worktree, ".git")) ? "git" : undefined,
      time: { created: now, updated: now },
      sandboxes: [],
    }
    writeJson(join(dir(), "projects.json"), [...list, project])
    return project
  },
  updateProject(id: string, patch: Partial<ProjectInfo>) {
    const list = Store.projects()
    const next = list.map((item) =>
      item.id === id ? { ...item, ...patch, time: { ...item.time, updated: Date.now() } } : item,
    )
    writeJson(join(dir(), "projects.json"), next)
    return next.find((item) => item.id === id)
  },
  piDir() {
    return dir("pi")
  },
}
