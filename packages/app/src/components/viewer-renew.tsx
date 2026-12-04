import { onCleanup, onMount } from "solid-js"
import { useGlobalSDK } from "@/context/global-sdk"
import { readonlyViewer } from "@/context/parent-params"
import { decode64 } from "@/utils/base64"

export const VIEWER_RENEW_MS = 10 * 60 * 1000
export const VIEWER_EXPIRED = "opencode.viewer.expired"
export const VIEWER_EXPIRED_EVENT = "server.viewer.expired"

export async function renewViewer(base = document.baseURI): Promise<boolean | undefined> {
  try {
    const res = await fetch(new URL("viewer/renew", base), {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "manual",
    })
    return res.ok
  } catch {
    return undefined
  }
}

export function entryDirectory(pathname: string, base: string): string | undefined {
  const root = new URL(base).pathname
  if (!pathname.startsWith(root)) return
  const segment = pathname.slice(root.length).split("/")[0]
  return segment ? decode64(segment) : undefined
}

const viewerDirectory =
  typeof window === "undefined" ? undefined : entryDirectory(location.pathname, document.baseURI)

const trim = (path: string) => path.replace(/\/+$/, "")

export function outsideViewer(directory: string, readonly = readonlyViewer(), current = viewerDirectory): boolean {
  return readonly && !!current && trim(directory) !== trim(current)
}

export function viewerDenied(error: unknown): boolean {
  return (error as { error?: unknown } | null)?.error === "readonly viewer"
}

export function parentOrigin(
  ancestors: ArrayLike<string> | undefined = location.ancestorOrigins,
  referrer = document.referrer,
): string | undefined {
  if (ancestors && ancestors.length > 0) return ancestors[0]
  if (!referrer) return
  try {
    return new URL(referrer).origin
  } catch {
    return
  }
}

export function notifyExpired() {
  const origin = parentOrigin()
  if (!origin || window.parent === window) return
  window.parent.postMessage({ type: VIEWER_EXPIRED }, origin)
}

export function ViewerRenew() {
  const globalSDK = useGlobalSDK()
  onMount(() => {
    if (!readonlyViewer()) return
    const renew = async () => {
      if ((await renewViewer()) === false) notifyExpired()
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") void renew()
    }
    const timer = setInterval(() => void renew(), VIEWER_RENEW_MS)
    document.addEventListener("visibilitychange", onVisible)
    const unlisten = globalSDK.event.listen((e) => {
      if ((e.details?.type as string | undefined) === VIEWER_EXPIRED_EVENT) notifyExpired()
    })
    onCleanup(() => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisible)
      unlisten()
    })
  })
  return null
}
