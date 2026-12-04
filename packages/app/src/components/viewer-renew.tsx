import { onCleanup, onMount } from "solid-js"
import { useGlobalSDK } from "@/context/global-sdk"
import { readonlyViewer } from "@/context/parent-params"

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
