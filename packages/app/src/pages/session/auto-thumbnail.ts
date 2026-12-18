import { createEffect, on, onCleanup } from "solid-js"

export const AUTO_THUMBNAIL_SETTLE_MS = 4_000
export const AUTO_THUMBNAIL_MIN_INTERVAL_MS = 3 * 60_000
export const AUTO_THUMBNAIL_WIDTH = 1200
export const AUTO_THUMBNAIL_HEIGHT = 750
const MAX_BYTES = 2 * 1024 * 1024

export function thumbnailCrop(width: number, height: number) {
  const ratio = AUTO_THUMBNAIL_WIDTH / AUTO_THUMBNAIL_HEIGHT
  if (width / height > ratio) {
    const w = Math.round(height * ratio)
    return { x: Math.round((width - w) / 2), y: 0, width: w, height }
  }
  return { x: 0, y: 0, width, height: Math.round(width / ratio) }
}

export function createThumbnailScheduler(opts: {
  ready: () => boolean
  visible: () => boolean
  run: () => Promise<void>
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
  let timer: unknown

  const schedule = (ms: number) => {
    if (timer !== undefined) clearTimer(timer)
    timer = setTimer(() => {
      timer = undefined
      void tick()
    }, ms)
  }

  const tick = async () => {
    if (!dirty || running || !opts.ready()) return
    if (!opts.visible()) return schedule(AUTO_THUMBNAIL_SETTLE_MS)
    const wait = last + AUTO_THUMBNAIL_MIN_INTERVAL_MS - now()
    if (wait > 0) return schedule(wait)
    dirty = false
    last = now()
    running = true
    await opts.run().catch(() => {})
    running = false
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
      if (timer !== undefined) clearTimer(timer)
      timer = undefined
    },
  }
}

async function shrink(dataUrl: string): Promise<{ type: "image/jpeg"; data: string } | undefined> {
  const img = new Image()
  img.src = dataUrl
  await img.decode()
  const crop = thumbnailCrop(img.naturalWidth, img.naturalHeight)
  if (crop.width < 1 || crop.height < 1) return
  const canvas = document.createElement("canvas")
  canvas.width = Math.min(AUTO_THUMBNAIL_WIDTH, crop.width)
  canvas.height = Math.round(canvas.width * (AUTO_THUMBNAIL_HEIGHT / AUTO_THUMBNAIL_WIDTH))
  const ctx = canvas.getContext("2d")
  if (!ctx) return
  ctx.fillStyle = "#fff"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, crop.x, crop.y, crop.width, crop.height, 0, 0, canvas.width, canvas.height)
  for (const quality of [0.82, 0.6]) {
    const data = canvas.toDataURL("image/jpeg", quality).split(",")[1] ?? ""
    if (data && (data.length * 3) / 4 <= MAX_BYTES) return { type: "image/jpeg", data }
  }
}

export function createAutoThumbnail(opts: {
  src: () => string | undefined
  ready: () => boolean
  capture: () => Promise<string | undefined>
  upload: (image: { type: "image/jpeg"; data: string }) => Promise<unknown>
}) {
  const scheduler = createThumbnailScheduler({
    ready: opts.ready,
    visible: () => document.visibilityState === "visible",
    run: async () => {
      const shot = await opts.capture()
      if (!shot) return
      const image = await shrink(shot)
      if (image) await opts.upload(image)
    },
  })

  createEffect(on(opts.src, (src) => src && scheduler.changed(), { defer: false }))
  createEffect(on(opts.ready, (ready) => ready && scheduler.poke()))
  onCleanup(() => scheduler.dispose())
}
