import fs from "fs/promises"
import path from "path"
import { Instance } from "../project/instance"
import { DevServerReplay } from "../enk/dev-server-replay"
import { History } from "../enk/history"
import { Assets } from "./assets"

export namespace FileRemove {
  export const PROTECTED = [".git"] as const

  function isProtected(segment: string) {
    return (PROTECTED as readonly string[]).includes(segment)
  }

  async function snapshot() {
    await History.commit(Instance.directory, { message: "파일 삭제 전 자동 저장" })
  }

  const RETRY = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const

  async function stopDevServer() {
    const record = await DevServerReplay.loadRecord(Instance.directory)
    if (record) await DevServerReplay.stop(record.port, record.pid).catch(() => false)
  }

  async function sweep(): Promise<number> {
    const entries = await fs.readdir(Instance.directory)
    const targets = entries.filter((name) => !isProtected(name))
    for (const name of targets) await fs.rm(path.join(Instance.directory, name), RETRY).catch(() => undefined)
    return targets.length
  }

  export async function clear(): Promise<number> {
    await snapshot()
    await stopDevServer()
    const removed = await sweep()
    // A process that still held a file open leaves an .nfs* placeholder behind; once the first pass has let go of it, a second pass can take it.
    await sweep()
    Assets.invalidate()
    return removed
  }
}
