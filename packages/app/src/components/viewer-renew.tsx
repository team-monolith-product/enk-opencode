import { onCleanup, onMount } from "solid-js"
import { useGlobalSDK } from "@/context/global-sdk"
import { readonlyViewer } from "@/context/parent-params"

export const VIEWER_EXPIRED = "opencode.viewer.expired"
export const VIEWER_TICKET = "opencode.viewer.ticket"
export const VIEWER_EXPIRED_EVENT = "server.viewer.expired"

export async function renewViewer(ticket: string, base = document.baseURI): Promise<boolean | undefined> {
  try {
    const res = await fetch(new URL("viewer/renew", base), {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "manual",
      headers: { "x-viewer-ticket": ticket },
    })
    if (res.status >= 500) return undefined
    return res.ok
  } catch {
    return undefined
  }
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

export function ticketFrom(event: MessageEvent, origin: string | undefined, parent: unknown): string | undefined {
  if (!origin || event.origin !== origin || event.source !== parent) return
  const data = event.data as { type?: unknown; ticket?: unknown } | null
  if (data?.type !== VIEWER_TICKET || typeof data.ticket !== "string") return
  return data.ticket
}

export function ViewerRenew() {
  const globalSDK = useGlobalSDK()
  onMount(() => {
    if (!readonlyViewer() || window.parent === window) return
    const origin = parentOrigin()
    const onMessage = (event: MessageEvent) => {
      const ticket = ticketFrom(event, origin, window.parent)
      if (!ticket) return
      void renewViewer(ticket).then((ok) => {
        if (ok === false) notifyExpired()
      })
    }
    window.addEventListener("message", onMessage)
    const unlisten = globalSDK.event.listen((e) => {
      if ((e.details?.type as string | undefined) === VIEWER_EXPIRED_EVENT) notifyExpired()
    })
    onCleanup(() => {
      window.removeEventListener("message", onMessage)
      unlisten()
    })
  })
  return null
}
