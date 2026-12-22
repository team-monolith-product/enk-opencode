import { createEffect, on, onCleanup } from "solid-js"

export const AUTO_THUMBNAIL_SETTLE_MS = 4_000
export const AUTO_THUMBNAIL_MIN_INTERVAL_MS = 3 * 60_000
export const AUTO_THUMBNAIL_WIDTH = 1200
export const AUTO_THUMBNAIL_HEIGHT = 750
const MAX_BYTES = 2 * 1024 * 1024
const MIN_VISIBLE_HEIGHT = 325
const CONTENT_PADDING = 0.15
const CONTENT_CONTRAST = 24
const SCAN_WIDTH = 300

export function thumbnailCrop(width: number, height: number, contentTop: number, minHeight = 0) {
  const ratio = AUTO_THUMBNAIL_WIDTH / AUTO_THUMBNAIL_HEIGHT
  if (width / height > ratio) {
    const sw = Math.round(height * ratio)
    return { sx: Math.round((width - sw) / 2), sy: 0, sw, sh: height }
  }
  const sh = Math.max(Math.round(width / ratio), Math.min(Math.round(minHeight), height))
  const top = Math.round(contentTop - sh * CONTENT_PADDING)
  return { sx: 0, sy: Math.min(Math.max(top, 0), height - sh), sw: width, sh }
}

export function firstContentRow(data: Uint8ClampedArray, width: number, height: number) {
  for (let y = 0; y < height; y++) {
    const start = y * width * 4
    for (let i = start; i < start + width * 4; i += 4) {
      for (let c = 0; c < 3; c++) {
        if (Math.abs(data[i + c]! - data[start + c]!) > CONTENT_CONTRAST) return y
      }
    }
  }
  return 0
}

function contentTop(img: HTMLImageElement) {
  const scale = Math.min(1, SCAN_WIDTH / img.naturalWidth)
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
  const ctx = canvas.getContext("2d")
  if (!ctx) return 0
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
  return firstContentRow(data, canvas.width, canvas.height) / scale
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
  let dirty = false
  let awaiting = false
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
    requested() {
      awaiting = true
    },
    loaded() {
      if (!awaiting) return
      awaiting = false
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
  const crop = thumbnailCrop(
    img.naturalWidth,
    img.naturalHeight,
    contentTop(img),
    MIN_VISIBLE_HEIGHT * devicePixelRatio,
  )
  const canvas = document.createElement("canvas")
  canvas.width = Math.min(AUTO_THUMBNAIL_WIDTH, Math.round((crop.sh * AUTO_THUMBNAIL_WIDTH) / AUTO_THUMBNAIL_HEIGHT))
  canvas.height = Math.round((canvas.width * AUTO_THUMBNAIL_HEIGHT) / AUTO_THUMBNAIL_WIDTH)
  const ctx = canvas.getContext("2d")
  if (!ctx) return
  ctx.fillStyle = "#fff"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const dw = Math.min(canvas.width, Math.round((crop.sw * canvas.height) / crop.sh))
  const dx = Math.round((canvas.width - dw) / 2)
  if (dx > 0) {
    ctx.drawImage(img, crop.sx, crop.sy, 1, crop.sh, 0, 0, dx + 1, canvas.height)
    ctx.drawImage(
      img,
      crop.sx + crop.sw - 1,
      crop.sy,
      1,
      crop.sh,
      dx + dw - 1,
      0,
      canvas.width - dx - dw + 1,
      canvas.height,
    )
  }
  ctx.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, dx, 0, dw, canvas.height)
  for (const quality of [0.82, 0.6]) {
    const data = canvas.toDataURL("image/jpeg", quality).split(",")[1] ?? ""
    if (data && (data.length * 3) / 4 <= MAX_BYTES) return { type: "image/jpeg", data }
  }
}

export function createAutoThumbnail(opts: {
  revision: () => string | undefined
  loads: () => number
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

  createEffect(on(opts.revision, (revision) => revision && scheduler.requested()))
  createEffect(on(opts.loads, (loads) => loads > 0 && scheduler.loaded()))
  createEffect(on(opts.ready, (ready) => ready && scheduler.poke()))
  onCleanup(() => {
    document.removeEventListener("visibilitychange", onVisible)
    scheduler.dispose()
  })
}
