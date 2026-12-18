import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { extname, join, relative, resolve, sep } from "node:path"

const ignored = new Set([".git", "node_modules", ".DS_Store", "dist", ".next", ".turbo", ".cache"])

const binary = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".mp3",
  ".mp4",
  ".woff",
  ".woff2",
  ".ttf",
])

const mime: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
}

export function inside(directory: string, path: string) {
  const full = resolve(directory, path)
  if (full !== directory && !full.startsWith(directory + sep)) return undefined
  return full
}

export function list(directory: string, path: string) {
  const full = inside(directory, path || ".")
  if (!full || !existsSync(full)) return []
  return readdirSync(full, { withFileTypes: true })
    .filter((entry) => entry.name !== ".git")
    .map((entry) => {
      const absolute = join(full, entry.name)
      return {
        name: entry.name,
        path: relative(directory, absolute),
        absolute,
        type: entry.isDirectory() ? ("directory" as const) : ("file" as const),
        ignored: ignored.has(entry.name),
      }
    })
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1))
}

export function content(directory: string, path: string) {
  const full = inside(directory, path)
  if (!full || !existsSync(full) || !statSync(full).isFile()) return { type: "text" as const, content: "" }
  const ext = extname(full).toLowerCase()
  if (binary.has(ext)) {
    return {
      type: "binary" as const,
      content: readFileSync(full).toString("base64"),
      encoding: "base64" as const,
      mimeType: mime[ext] ?? "application/octet-stream",
    }
  }
  return { type: "text" as const, content: readFileSync(full, "utf8") }
}

function walk(directory: string, dirs: boolean, limit: number) {
  const out: string[] = []
  const stack = [directory]
  while (stack.length && out.length < limit * 20) {
    const current = stack.pop()!
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (ignored.has(entry.name)) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (dirs) out.push(relative(directory, full) + "/")
        stack.push(full)
        continue
      }
      if (!dirs) out.push(relative(directory, full))
    }
  }
  return out
}

export function find(directory: string, query: string, dirs: boolean, limit = 50) {
  const all = walk(directory, dirs, limit)
  const needle = query.toLowerCase()
  if (!needle) return all.slice(0, limit)
  return all
    .filter((item) => item.toLowerCase().includes(needle))
    .sort((a, b) => a.length - b.length)
    .slice(0, limit)
}
