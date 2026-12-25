import { describe, expect, test } from "bun:test"
import {
  AUTO_THUMBNAIL_MIN_INTERVAL_MS,
  AUTO_THUMBNAIL_SETTLE_MS,
  createThumbnailScheduler,
  firstContentRow,
  thumbnailCrop,
} from "./auto-thumbnail"

function harness(state: { ready: boolean; visible: boolean; ok?: boolean; slow?: boolean }) {
  let clock = 0
  const timers: { at: number; fn: () => void }[] = []
  let runs = 0
  let release: () => void = () => {}
  const scheduler = createThumbnailScheduler({
    ready: () => state.ready,
    visible: () => state.visible,
    run: async () => {
      runs++
      if (state.slow) await new Promise<void>((resolve) => (release = resolve))
      return state.ok ?? true
    },
    now: () => clock,
    setTimer: (fn, ms) => {
      const timer = { at: clock + ms, fn }
      timers.push(timer)
      return timer
    },
    clearTimer: (handle) => {
      const index = timers.indexOf(handle as (typeof timers)[number])
      if (index >= 0) timers.splice(index, 1)
    },
  })
  const advance = async (ms: number) => {
    clock += ms
    for (;;) {
      const due = timers.filter((t) => t.at <= clock).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      timers.splice(timers.indexOf(due), 1)
      due.fn()
      await Promise.resolve()
      await Promise.resolve()
    }
  }
  const change = () => {
    scheduler.requested()
    scheduler.loaded()
  }
  return { scheduler, change, advance, runs: () => runs, release: () => release(), pending: () => timers.length }
}

describe("thumbnailCrop", () => {
  test("keeps the top of a tall preview when content starts there", () => {
    expect(thumbnailCrop(800, 1600, 10)).toEqual({ sx: 0, sy: 0, sw: 800, sh: 500 })
  })

  test("skips the blank space above centered content", () => {
    expect(thumbnailCrop(800, 1600, 700)).toEqual({ sx: 0, sy: 625, sw: 800, sh: 500 })
  })

  test("stays inside the preview when content starts near the bottom", () => {
    expect(thumbnailCrop(800, 1600, 1500)).toEqual({ sx: 0, sy: 1100, sw: 800, sh: 500 })
  })

  test("shows more of a very narrow preview", () => {
    expect(thumbnailCrop(300, 900, 0, 325)).toEqual({ sx: 0, sy: 0, sw: 300, sh: 325 })
    expect(thumbnailCrop(300, 900, 400, 325)).toEqual({ sx: 0, sy: 351, sw: 300, sh: 325 })
  })

  test("does not widen a preview that already shows enough", () => {
    expect(thumbnailCrop(800, 1600, 0, 325)).toEqual({ sx: 0, sy: 0, sw: 800, sh: 500 })
  })

  test("never reaches past a short narrow preview", () => {
    expect(thumbnailCrop(300, 250, 100, 325)).toEqual({ sx: 0, sy: 0, sw: 300, sh: 250 })
  })

  test("crops the sides of a wide preview", () => {
    expect(thumbnailCrop(2000, 750, 300)).toEqual({ sx: 400, sy: 0, sw: 1200, sh: 750 })
  })

  test("keeps a 16:10 preview whole", () => {
    expect(thumbnailCrop(1600, 1000, 400)).toEqual({ sx: 0, sy: 0, sw: 1600, sh: 1000 })
  })
})

describe("firstContentRow", () => {
  const image = (rows: number[][]) => new Uint8ClampedArray(rows.flat().flatMap((v) => [v, v, v, 255]))

  test("finds the first row that is not one flat color", () => {
    expect(
      firstContentRow(
        image([
          [250, 250, 250],
          [90, 90, 90],
          [250, 20, 250],
        ]),
        3,
        3,
      ),
    ).toBe(2)
  })

  test("ignores faint noise and starts at the top when everything is blank", () => {
    expect(
      firstContentRow(
        image([
          [250, 245, 250],
          [250, 250, 248],
        ]),
        3,
        2,
      ),
    ).toBe(0)
  })
})

describe("createThumbnailScheduler", () => {
  test("captures once the preview settles", async () => {
    const h = harness({ ready: true, visible: true })
    h.change()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS - 1)
    expect(h.runs()).toBe(0)
    await h.advance(1)
    expect(h.runs()).toBe(1)
  })

  test("waits for the minimum interval between captures", async () => {
    const h = harness({ ready: true, visible: true })
    h.change()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    h.change()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    expect(h.runs()).toBe(1)
    await h.advance(AUTO_THUMBNAIL_MIN_INTERVAL_MS)
    expect(h.runs()).toBe(2)
  })

  test("does not capture again without a change", async () => {
    const h = harness({ ready: true, visible: true })
    h.change()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    h.scheduler.poke()
    await h.advance(AUTO_THUMBNAIL_MIN_INTERVAL_MS * 2)
    expect(h.runs()).toBe(1)
  })

  test("captures when the preview becomes ready later", async () => {
    const state = { ready: false, visible: true }
    const h = harness(state)
    h.change()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    expect(h.runs()).toBe(0)
    state.ready = true
    h.scheduler.poke()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    expect(h.runs()).toBe(1)
  })

  test("waits while the tab is hidden and captures once it is shown", async () => {
    const state = { ready: true, visible: false }
    const h = harness(state)
    h.change()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS * 3)
    expect(h.runs()).toBe(0)
    state.visible = true
    h.scheduler.poke()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    expect(h.runs()).toBe(1)
  })

  test("retries after the minimum interval when a capture fails", async () => {
    const state = { ready: true, visible: true, ok: false }
    const h = harness(state)
    h.change()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    expect(h.runs()).toBe(1)
    state.ok = true
    await h.advance(AUTO_THUMBNAIL_MIN_INTERVAL_MS)
    expect(h.runs()).toBe(2)
    await h.advance(AUTO_THUMBNAIL_MIN_INTERVAL_MS * 2)
    expect(h.runs()).toBe(2)
  })

  test("keeps a change that arrives during a capture", async () => {
    const state = { ready: true, visible: true, slow: true }
    const h = harness(state)
    h.change()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    expect(h.runs()).toBe(1)
    h.change()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    state.slow = false
    h.release()
    for (let i = 0; i < 5; i++) await Promise.resolve()
    await h.advance(AUTO_THUMBNAIL_MIN_INTERVAL_MS)
    expect(h.runs()).toBe(2)
  })

  test("stops retrying once disposed during a failing capture", async () => {
    const state = { ready: true, visible: true, ok: false, slow: true }
    const h = harness(state)
    h.change()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    h.scheduler.dispose()
    h.release()
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(h.pending()).toBe(0)
    await h.advance(AUTO_THUMBNAIL_MIN_INTERVAL_MS * 3)
    expect(h.runs()).toBe(1)
  })

  test("waits for the refreshed page to load instead of capturing the old one", async () => {
    const h = harness({ ready: true, visible: true })
    h.scheduler.requested()
    h.scheduler.poke()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS * 5)
    expect(h.runs()).toBe(0)
    h.scheduler.loaded()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    expect(h.runs()).toBe(1)
  })

  test("ignores loads caused by moving around inside the app", async () => {
    const h = harness({ ready: true, visible: true })
    h.change()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    h.scheduler.loaded()
    await h.advance(AUTO_THUMBNAIL_MIN_INTERVAL_MS * 2)
    expect(h.runs()).toBe(1)
  })
})
