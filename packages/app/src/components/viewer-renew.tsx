import { onCleanup, onMount } from "solid-js"
import { readonlyViewer } from "@/context/parent-params"

export const VIEWER_RENEW_MS = 10 * 60 * 1000
export const VIEWER_EXPIRED = "opencode.viewer.expired"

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

export function ViewerRenew() {
  onMount(() => {
    if (!readonlyViewer()) return
    const renew = async () => {
      if ((await renewViewer()) !== false) return
      window.parent?.postMessage({ type: VIEWER_EXPIRED }, "*")
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") void renew()
    }
    const timer = setInterval(() => void renew(), VIEWER_RENEW_MS)
    document.addEventListener("visibilitychange", onVisible)
    onCleanup(() => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisible)
    })
  })
  return null
}
