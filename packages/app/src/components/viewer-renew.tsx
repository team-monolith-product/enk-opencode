import { onCleanup, onMount } from "solid-js"
import { readonlyViewer } from "@/context/parent-params"

export const VIEWER_RENEW_MS = 10 * 60 * 1000

export async function renewViewer(base = document.baseURI) {
  try {
    return await fetch(new URL("viewer/renew", base), { credentials: "same-origin", cache: "no-store" })
  } catch {
    return undefined
  }
}

export function ViewerRenew() {
  onMount(() => {
    if (!readonlyViewer()) return
    const timer = setInterval(() => void renewViewer(), VIEWER_RENEW_MS)
    onCleanup(() => clearInterval(timer))
  })
  return null
}
