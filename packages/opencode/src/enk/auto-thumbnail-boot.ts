import { readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ChildEnv } from "@/util/child-env"
import { Log } from "@/util/log"
import { Process } from "@/util/process"
import { AutoThumbnail } from "./auto-thumbnail"
import { ServeTargets } from "./serve-targets"

// 끝난 해커톤은 팀이 작업 화면을 다시 열지 않아 앱(브라우저)이 썸네일을 찍을 기회가 없다. 갤러리 방문이나
// rails 의 채우기 작업으로 서버가 켜질 때, 이미지가 없는 결과물만 이미지에 든 Chrome 으로 한 번 찍어 올린다.
export namespace AutoThumbnailBoot {
  const log = Log.create({ service: "enk.auto-thumbnail-boot" })
  const READY_TIMEOUT_MS = 4 * 60_000
  const READY_POLL_MS = 3_000
  const COMMAND_TIMEOUT_MS = 60_000
  const SAMPLE_MS = 2_000
  const QUIET_SAMPLES = 4
  const MAX_SAMPLES = 15
  const SESSION = "auto-thumbnail"
  // 화면에 보이는 것의 지문. 비어 있으면 "empty".
  const FINGERPRINT =
    "(()=>{const t=document.body?.innerText.trim()??'',i=[...document.images],m=document.querySelectorAll('canvas,svg,video').length;return t||i.length||m?[t.length,i.length,i.filter(e=>e.complete).length,m].join('/'):'empty'})()"

  // Chrome 이 쓰는 약 330MB 에 앱이 뜨며 더 쓸 몫을 얹은 값. 이만큼 비어 있지 않으면 찍지 않는다.
  const HEADROOM_BYTES = 800 * 1024 * 1024
  const CGROUP = "/sys/fs/cgroup"

  export type Deps = {
    roomy: () => Promise<boolean>
    ready: (url: string) => Promise<boolean>
    shoot: (url: string) => Promise<string | undefined>
  }

  async function ready(url: string) {
    const deadline = Date.now() + READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      const res = await fetch(url, { signal: AbortSignal.timeout(READY_TIMEOUT_MS) }).catch(() => undefined)
      void res?.body?.cancel().catch(() => {})
      if (res?.ok) return true
      await Bun.sleep(READY_POLL_MS)
    }
    return false
  }

  /** 컨테이너 메모리 상한까지 남은 양. 상한이 없거나 읽을 수 없는 환경(로컬 등)에서는 undefined. */
  export function headroom(files: { max: string; current: string; stat: string }) {
    const max = Number(files.max)
    if (!max) return
    const cache = Number(files.stat.match(/^inactive_file (\d+)$/m)?.[1] ?? 0)
    return max - (Number(files.current) - cache)
  }

  async function roomy() {
    const read = (name: string) => readFile(join(CGROUP, name), "utf8")
    const [max, current, stat] = await Promise.all([
      read("memory.max"),
      read("memory.current"),
      read("memory.stat"),
    ]).catch(() => ["", "", ""])
    const free = headroom({ max: max!, current: current!, stat: stat! })
    return free === undefined || free >= HEADROOM_BYTES
  }

  async function browser(...args: string[]) {
    const result = await Process.run(["agent-browser", "--session", SESSION, ...args], {
      env: ChildEnv.mask(),
      abort: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
    })
    return result.stdout.toString().trim()
  }

  /** 화면이 잠잠해질 때까지 기다린다. 계속 바뀌는 앱은 상한까지만 보고 찍는다. 끝까지 비어 있으면 false. */
  export async function settle(read: () => Promise<string>, sleep: (ms: number) => Promise<unknown> = Bun.sleep) {
    let last = "empty"
    let quiet = 0
    for (let sample = 0; sample < MAX_SAMPLES && quiet < QUIET_SAMPLES; sample++) {
      await sleep(SAMPLE_MS)
      const next = (await read()).replaceAll('"', "")
      quiet = next !== "empty" && next === last ? quiet + 1 : 0
      last = next
    }
    return last !== "empty"
  }

  async function shoot(url: string) {
    const file = join(tmpdir(), `auto-thumbnail-${process.pid}.jpeg`)
    try {
      await browser("set", "viewport", "1280", "800")
      await browser("open", url)
      if (!(await settle(() => browser("eval", FINGERPRINT)))) return
      await browser("screenshot", "--screenshot-format", "jpeg", "--screenshot-quality", "82", file)
      return (await readFile(file)).toString("base64")
    } finally {
      await browser("close").catch(() => {})
      await rm(file, { force: true })
    }
  }

  export async function run(deps: Deps = { ready, roomy, shoot }) {
    for (const phase of await AutoThumbnail.missing()) {
      const target = phase === "tutorial" ? ServeTargets.tutorial() : ServeTargets.project()
      if (!target) continue
      const url = `http://localhost:${target.port}`
      try {
        if (!(await deps.ready(url))) {
          log.info("app did not come up, skipping", { phase })
          continue
        }
        if (!(await deps.roomy())) {
          log.info("not enough memory, skipping", { phase })
          continue
        }
        const data = await deps.shoot(url)
        if (!data) {
          log.info("app stayed blank, skipping", { phase })
          continue
        }
        const result = await AutoThumbnail.upload({ directory: target.dir, type: "image/jpeg", data })
        log.info("captured", { phase, result })
      } catch (err) {
        log.warn("capture failed", { phase, error: err instanceof Error ? err.message : String(err) })
      }
    }
  }
}
