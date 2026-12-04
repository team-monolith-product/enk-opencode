import { setToastFilter } from "@opencode-ai/ui/toast"
import { readonlyViewer } from "@/context/parent-params"
import { decode64 } from "@/utils/base64"

export function entryDirectory(pathname: string, base: string): string | undefined {
  const root = new URL(base).pathname
  if (!pathname.startsWith(root)) return
  const segment = pathname.slice(root.length).split("/")[0]
  return segment ? decode64(segment) : undefined
}

const viewerDirectory = typeof window === "undefined" ? undefined : entryDirectory(location.pathname, document.baseURI)

const trim = (path: string) => path.replace(/\/+$/, "")

export function outsideViewer(directory: string, readonly = readonlyViewer(), current = viewerDirectory): boolean {
  return readonly && !!current && trim(directory) !== trim(current)
}

export const VIEWER_DENIED = "readonly viewer"

export function viewerDenied(error: unknown): boolean {
  return (error as { error?: unknown } | null)?.error === VIEWER_DENIED
}

function directoryOf(url: string, headers: Headers): string | undefined {
  const raw = headers.get("x-opencode-directory") ?? new URL(url, "http://local").searchParams.get("directory")
  if (!raw) return
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export function viewerBlocks(method: string, url: string, headers: Headers, readonly = readonlyViewer()): boolean {
  if (!readonly) return false
  if (method !== "GET" && method !== "HEAD") return true
  const directory = directoryOf(url, headers)
  return !!directory && outsideViewer(directory, readonly)
}

export function viewerFetch(base?: typeof fetch): typeof fetch {
  const send = base ?? ((input, init) => globalThis.fetch(input, init))
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase()
    const url = request ? request.url : String(input)
    const headers = new Headers(init?.headers ?? request?.headers)
    if (viewerBlocks(method, url, headers)) {
      return Response.json({ error: VIEWER_DENIED }, { status: 403 })
    }
    return send(input, init)
  }) as typeof fetch
}

if (typeof window !== "undefined" && readonlyViewer()) {
  setToastFilter((toast) => !(toast.variant === "error" && toast.description === VIEWER_DENIED))
}
