import { describe, expect, test } from "bun:test"
import { AUTO_THUMBNAIL_MIN_INTERVAL_MS, AUTO_THUMBNAIL_SETTLE_MS, createThumbnailScheduler } from "./auto-thumbnail"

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
  return { scheduler, advance, runs: () => runs, release: () => release(), pending: () => timers.length }
}

describe("createThumbnailScheduler", () => {
  test("captures once the preview settles", async () => {
    const h = harness({ ready: true, visible: true })
    h.scheduler.changed()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS - 1)
    expect(h.runs()).toBe(0)
    await h.advance(1)
    expect(h.runs()).toBe(1)
  })

  test("waits for the minimum interval between captures", async () => {
    const h = harness({ ready: true, visible: true })
    h.scheduler.changed()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    h.scheduler.changed()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    expect(h.runs()).toBe(1)
    await h.advance(AUTO_THUMBNAIL_MIN_INTERVAL_MS)
    expect(h.runs()).toBe(2)
  })

  test("does not capture again without a change", async () => {
    const h = harness({ ready: true, visible: true })
    h.scheduler.changed()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    h.scheduler.poke()
    await h.advance(AUTO_THUMBNAIL_MIN_INTERVAL_MS * 2)
    expect(h.runs()).toBe(1)
  })

  test("captures when the preview becomes ready later", async () => {
    const state = { ready: false, visible: true }
    const h = harness(state)
    h.scheduler.changed()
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
    h.scheduler.changed()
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
    h.scheduler.changed()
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
    h.scheduler.changed()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    expect(h.runs()).toBe(1)
    h.scheduler.changed()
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
    h.scheduler.changed()
    await h.advance(AUTO_THUMBNAIL_SETTLE_MS)
    h.scheduler.dispose()
    h.release()
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(h.pending()).toBe(0)
    await h.advance(AUTO_THUMBNAIL_MIN_INTERVAL_MS * 3)
    expect(h.runs()).toBe(1)
  })
})
