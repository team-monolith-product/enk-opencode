import { createEffect, on, onCleanup } from "solid-js"

export const AUTO_THUMBNAIL_SETTLE_MS = 4_000
export const AUTO_THUMBNAIL_MIN_INTERVAL_MS = 3 * 60_000
export const AUTO_THUMBNAIL_WIDTH = 1200
export const AUTO_THUMBNAIL_HEIGHT = 750
const MAX_BYTES = 2 * 1024 * 1024

export function thumbnailLayout(width: number, height: number) {
  const W = AUTO_THUMBNAIL_WIDTH
  const H = AUTO_THUMBNAIL_HEIGHT
  if (width / height > W / H) {
    const sw = Math.round(height * (W / H))
    return { sx: Math.round((width - sw) / 2), sy: 0, sw, sh: height, dx: 0, dy: 0, dw: W, dh: H }
  }
  const dw = Math.round(width * (H / height))
  return { sx: 0, sy: 0, sw: width, sh: height, dx: Math.round((W - dw) / 2), dy: 0, dw, dh: H }
}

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
  let dirty = true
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

async function shrink(dataUrl: string): Promise<{ type: "image/jpeg"; data: string } | undefined> {
  const img = new Image()
  img.src = dataUrl
  await img.decode()
  if (img.naturalWidth < 1 || img.naturalHeight < 1) return
  const layout = thumbnailLayout(img.naturalWidth, img.naturalHeight)
  const canvas = document.createElement("canvas")
  canvas.width = AUTO_THUMBNAIL_WIDTH
  canvas.height = AUTO_THUMBNAIL_HEIGHT
  const ctx = canvas.getContext("2d")
  if (!ctx) return
  ctx.drawImage(img, 0, 0, 1, 1, 0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, layout.sx, layout.sy, layout.sw, layout.sh, layout.dx, layout.dy, layout.dw, layout.dh)
  for (const quality of [0.82, 0.6]) {
    const data = canvas.toDataURL("image/jpeg", quality).split(",")[1] ?? ""
    if (data && (data.length * 3) / 4 <= MAX_BYTES) return { type: "image/jpeg", data }
  }
}

export function createAutoThumbnail(opts: {
  revision: () => string | undefined
  ready: () => boolean
  capture: () => Promise<string | undefined>
  upload: (image: { type: "image/jpeg"; data: string }) => Promise<unknown>
}) {
  const scheduler = createThumbnailScheduler({
    ready: opts.ready,
    visible: () => document.visibilityState === "visible",
    run: async () => {
      const shot = await opts.capture()
      if (!shot) return false
      const image = await shrink(shot)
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
