import { existsSync, readFileSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"
import { structuredPatch } from "diff"

type Args = Record<string, unknown>

const names: Record<string, string> = {
  read: "read",
  write: "write",
  edit: "edit",
  bash: "bash",
  grep: "grep",
  find: "glob",
  ls: "list",
}

export function toolName(name: string) {
  return names[name] ?? name
}

function abs(cwd: string, path: unknown) {
  if (typeof path !== "string" || !path) return cwd
  return isAbsolute(path) ? path : resolve(cwd, path)
}

export function toolInput(name: string, args: Args, cwd: string): Args {
  if (name === "read") return { filePath: abs(cwd, args.path), offset: args.offset, limit: args.limit }
  if (name === "write") return { filePath: abs(cwd, args.path), content: args.content }
  if (name === "edit") {
    const edits = Array.isArray(args.edits) ? (args.edits as { oldText?: string; newText?: string }[]) : []
    return {
      filePath: abs(cwd, args.path),
      oldString: edits.map((item) => item.oldText ?? "").join("\n…\n"),
      newString: edits.map((item) => item.newText ?? "").join("\n…\n"),
    }
  }
  if (name === "bash") return { command: args.command, timeout: args.timeout, description: args.command }
  if (name === "grep") return { pattern: args.pattern, path: abs(cwd, args.path), include: args.glob }
  if (name === "find") return { pattern: args.pattern, path: abs(cwd, args.path) }
  if (name === "ls") return { path: abs(cwd, args.path) }
  return args
}

export function toolTitle(name: string, args: Args, cwd: string) {
  const path = typeof args.path === "string" ? relative(cwd, abs(cwd, args.path)) || "." : ""
  if (name === "bash") return String(args.command ?? "")
  if (name === "grep" || name === "find") return String(args.pattern ?? "")
  return path
}

export function readText(path: string) {
  if (!existsSync(path)) return undefined
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

export function fileDiff(file: string, before: string | undefined, after: string | undefined) {
  const patch = structuredPatch(file, file, before ?? "", after ?? "", "", "", { context: 3 })
  let additions = 0
  let deletions = 0
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++
      if (line.startsWith("-")) deletions++
    }
  }
  return {
    file,
    before: before ?? "",
    after: after ?? "",
    additions,
    deletions,
    status:
      before === undefined ? ("added" as const) : after === undefined ? ("deleted" as const) : ("modified" as const),
  }
}

export function resultText(result: unknown): string {
  if (!result || typeof result !== "object") return String(result ?? "")
  const content = (result as { content?: unknown }).content
  if (!Array.isArray(content)) return ""
  return content
    .map((item) =>
      item && typeof item === "object" && (item as { type?: string }).type === "text"
        ? String((item as { text?: string }).text ?? "")
        : "",
    )
    .filter(Boolean)
    .join("\n")
}
