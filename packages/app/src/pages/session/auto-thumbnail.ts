import { createEffect, createRoot, on, onCleanup } from "solid-js"
import { createPreviewBridge } from "./preview-bridge"

export const AUTO_THUMBNAIL_SETTLE_MS = 4_000
export const AUTO_THUMBNAIL_MIN_INTERVAL_MS = 3 * 60_000
const FRAME_WIDTH = 1280
const FRAME_HEIGHT = 800
const WIDTH = 1200
const HEIGHT = 750
const MAX_BYTES = 2 * 1024 * 1024
const CONNECT_TIMEOUT_MS = 20_000
const RENDER_MS = 6_000
const CAPTURE_TIMEOUT_MS = 30_000

export function createThumbnailScheduler(opts: {
  ready: () => boolean
  visible: () => boolean
  run: () => Promise<boolean>
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}) {
  const now = opts.now ?? Date.now
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = opts.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  let dirty = false
  let last = -Infinity
  let running = false
  let disposed = false
  let timer: unknown

  const schedule = (ms: number) => {
    if (disposed) return
    if (timer !== undefined) clearTimer(timer)
    timer = setTimer(() => {
      timer = undefined
      void tick()
    }, ms)
  }

  const tick = async () => {
    if (disposed || !dirty || !opts.ready() || !opts.visible()) return
    if (running) return schedule(AUTO_THUMBNAIL_SETTLE_MS)
    const wait = last + AUTO_THUMBNAIL_MIN_INTERVAL_MS - now()
    if (wait > 0) return schedule(wait)
    dirty = false
    last = now()
    running = true
    const ok = await opts.run().catch(() => false)
    running = false
    if (!ok) {
      dirty = true
      schedule(AUTO_THUMBNAIL_MIN_INTERVAL_MS)
    }
  }

  return {
    changed() {
      dirty = true
      schedule(AUTO_THUMBNAIL_SETTLE_MS)
    },
    poke() {
      schedule(AUTO_THUMBNAIL_SETTLE_MS)
    },
    dispose() {
      disposed = true
      if (timer !== undefined) clearTimer(timer)
      timer = undefined
    },
  }
}

const sleep = (ms: number) => new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms))

// credentialless iframe 은 쿠키·localStorage 가 비어 있는 일회용 저장소로 열린다. 이걸 모르는 브라우저에서는
// 참가자의 로그인 상태가 그대로 찍히므로 아예 찍지 않는다.
export const canShootMainPage = () => "credentialless" in HTMLIFrameElement.prototype

/**
 * 앱의 메인페이지를 처음 온 방문자처럼 새로 열어 찍는다. 참가자가 보고 있는 미리보기는 건드리지 않는다.
 * 화면 밖에 두면 브라우저가 그리기를 멈춰 캡처가 끝나지 않으므로, 화면 안에 투명하게 둔다.
 */
export function shootMainPage(url: string): Promise<string | undefined> {
  return createRoot(async (dispose) => {
    const frame = document.createElement("iframe")
    const bridge = createPreviewBridge({ origin: () => new URL(url).origin })
    frame.setAttribute("credentialless", "")
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin")
    frame.setAttribute("aria-hidden", "true")
    frame.tabIndex = -1
    frame.inert = true
    frame.style.cssText = `position:fixed;top:0;left:0;width:${FRAME_WIDTH}px;height:${FRAME_HEIGHT}px;border:0;opacity:0;pointer-events:none;z-index:-1`
    bridge.attach(frame)
    try {
      frame.src = new URL("/", url).toString()
      document.body.append(frame)
      const deadline = Date.now() + CONNECT_TIMEOUT_MS
      while (!bridge.connected() && Date.now() < deadline) await sleep(200)
      if (!bridge.connected()) return
      await sleep(RENDER_MS)
      return await Promise.race([bridge.child()?.capture(), sleep(CAPTURE_TIMEOUT_MS)])
    } finally {
      frame.remove()
      dispose()
    }
  })
}

async function shrink(dataUrl: string): Promise<{ type: "image/jpeg"; data: string } | undefined> {
  const img = new Image()
  img.src = dataUrl
  await img.decode()
  const canvas = document.createElement("canvas")
  canvas.width = WIDTH
  canvas.height = HEIGHT
  const ctx = canvas.getContext("2d")
  if (!ctx) return
  ctx.fillStyle = "#fff"
  ctx.fillRect(0, 0, WIDTH, HEIGHT)
  ctx.drawImage(img, 0, 0, WIDTH, HEIGHT)
  for (const quality of [0.82, 0.6]) {
    const data = canvas.toDataURL("image/jpeg", quality).split(",")[1] ?? ""
    if (data && (data.length * 3) / 4 <= MAX_BYTES) return { type: "image/jpeg", data }
  }
}

export function createAutoThumbnail(opts: {
  url: () => string | undefined
  revision: () => string | undefined
  ready: () => boolean
  upload: (image: { type: "image/jpeg"; data: string }) => Promise<unknown>
}) {
  if (!canShootMainPage()) return
  const scheduler = createThumbnailScheduler({
    ready: opts.ready,
    visible: () => document.visibilityState === "visible",
    run: async () => {
      const url = opts.url()
      const shot = url && (await shootMainPage(url))
      const image = shot && (await shrink(shot))
      if (!image) return false
      await opts.upload(image)
      return true
    },
  })

  const onVisible = () => document.visibilityState === "visible" && scheduler.poke()
  document.addEventListener("visibilitychange", onVisible)

  createEffect(on(opts.revision, (revision) => revision && scheduler.changed()))
  createEffect(on(opts.ready, (ready) => ready && scheduler.poke()))
  onCleanup(() => {
    document.removeEventListener("visibilitychange", onVisible)
    scheduler.dispose()
  })
}
