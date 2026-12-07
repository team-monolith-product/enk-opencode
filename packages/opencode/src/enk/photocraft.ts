import z from "zod"
import path from "path"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { Instance } from "@/project/instance"
import { Filesystem } from "@/util/filesystem"

/**
 * 헤드리스 PhotoCraft(`photocraft-cli serve`)로 이미지를 편집한다. AI 편집 도구(image_edit)가 쓴다.
 *
 * 편집 창의 웹 빌드(packages/app/public/photocraft)와 같은 엔진·같은 명령이라, 같은 명령을 실행하면 웹과
 * 바이트 단위로 같은 결과가 나온다(0.7.0 에서 웹·arm64·amd64 PSD SHA-256 일치 확인). 서버 이미지에는
 * Dockerfile 이 같은 커밋에서 빌드해 /usr/local/bin/photocraft-cli 로 넣는다. 로컬은 OPENCODE_PHOTOCRAFT_CLI.
 */
export namespace PhotoCraft {
  export const TIMEOUT_MS = 120_000
  /** serve 의 batch 한도(256)보다 작게 둬 한 번에 너무 많은 편집을 몰아넣지 않게 한다. */
  export const MAX_STEPS = 64

  export function binary() {
    const configured = process.env["OPENCODE_PHOTOCRAFT_CLI"]
    if (configured) return configured
    return Bun.which("photocraft-cli") ?? undefined
  }

  export function available() {
    return binary() !== undefined
  }

  export type Step = { command: string; params?: Record<string, unknown> }
  export type Reply = { ok: true; result: unknown } | { ok: false; error: unknown }

  /**
   * serve 세션 하나를 연다. call 로 요청을 한 줄씩 보내고 응답을 받으며, 다 쓰면 close 한다.
   * 파일 접근은 프로젝트 디렉터리로 제한한다(serve 가 그 밖의 경로를 거절한다).
   */
  export function open(signal?: AbortSignal) {
    const bin = binary()
    if (!bin) throw new Error("photocraft-cli is not installed")
    // 권한 확인·잠금을 기다리는 사이 취소됐으면 띄우지 않는다. abort 리스너는 이미 지난 취소를 다시 알려 주지 않는다.
    signal?.throwIfAborted()
    const root = Instance.directory
    const proc = Bun.spawn([bin, "serve", "--automation-read-root", root, "--automation-write-root", root], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      cwd: root,
    })
    const kill = () => proc.kill()
    const timer = setTimeout(kill, TIMEOUT_MS)
    signal?.addEventListener("abort", kill, { once: true })

    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let buffered = ""
    let id = 0
    const nextLine = async () => {
      while (true) {
        const newline = buffered.indexOf("\n")
        if (newline >= 0) {
          const line = buffered.slice(0, newline)
          buffered = buffered.slice(newline + 1)
          return line
        }
        const { done, value } = await reader.read()
        if (done) return undefined
        buffered += decoder.decode(value, { stream: true })
      }
    }

    return {
      async call(method: string, params: unknown = {}): Promise<Reply> {
        proc.stdin.write(JSON.stringify({ id: id++, method, params }) + "\n")
        proc.stdin.flush()
        const line = await nextLine()
        if (line === undefined) {
          const stderr = await new Response(proc.stderr).text().catch(() => "")
          throw new Error(`photocraft-cli stopped${stderr ? `: ${stderr.trim().slice(0, 500)}` : ""}`)
        }
        return JSON.parse(line) as Reply
      },
      close() {
        clearTimeout(timer)
        signal?.removeEventListener("abort", kill)
        proc.stdin.end()
        // 문서는 저장했거나 버릴 것이라 닫는 데 시간을 들일 이유가 없다.
        proc.kill()
      },
    }
  }

  /**
   * 명령 파라미터의 형식 맞추기. serve 는 숫자 자리에 "128" 같은 글자가 오면 오류 없이 무시한다
   * (image.imageSize 에 {"width":"128"} 을 주면 64×64 그대로 성공). 모델은 종종 숫자를 글자로 보내므로,
   * engine.commands 의 params 설명에서 숫자·참거짓 자리를 읽어 실행 전에 바꾼다.
   */
  export namespace Params {
    export type Kind = "number" | "boolean"

    // 설명 예: {"width":px,"height":1..300000=1080,"angle":deg,"mode":"rgb|gray"="rgb","flip":bool=false}
    const NUMBER = /^(-?\d|px\b|ppi\b|%|deg\b|pt\b|n\b|[ui](8|16|32|64)\b|f(32|64)\b|index\b)/
    const BOOLEAN = /^bool\b/

    /** params 설명에서 최상위 키마다 숫자·참거짓 자리인지 읽는다. 다른 형식의 키는 넣지 않는다. */
    export function kinds(spec: string | undefined) {
      const result: Record<string, Kind> = {}
      if (!spec) return result
      const keys = [...spec.matchAll(/"(\w+)":/g)]
      keys.forEach((match, i) => {
        const start = match.index! + match[0].length
        const end = keys[i + 1]?.index ?? spec.length
        const token = spec.slice(start, end).trim()
        if (NUMBER.test(token)) result[match[1]!] ??= "number"
        else if (BOOLEAN.test(token)) result[match[1]!] ??= "boolean"
      })
      return result
    }

    const NUMERIC = /^(-?(?:\d+\.?\d*|\.\d+))\s*(?:px|ppi|%|deg|pt)?$/i

    /** 숫자·참거짓 자리에 온 글자를 바꾼다. 바꿀 수 없는 값은 invalid 에 "키: 값" 으로 남긴다. */
    export function coerce(params: Record<string, unknown> | undefined, kinds: Record<string, Kind>) {
      const invalid: string[] = []
      if (!params) return { params, invalid }
      const next: Record<string, unknown> = { ...params }
      for (const [key, value] of Object.entries(params)) {
        const kind = kinds[key]
        if (!kind || typeof value !== "string") continue
        const text = value.trim()
        if (kind === "number") {
          const match = NUMERIC.exec(text)
          if (match) next[key] = Number(match[1])
          else invalid.push(`${key}: ${JSON.stringify(value)} (숫자여야 합니다)`)
          continue
        }
        if (text === "true" || text === "false") next[key] = text === "true"
        else invalid.push(`${key}: ${JSON.stringify(value)} (true/false 여야 합니다)`)
      }
      return { params: next, invalid }
    }
  }

  /** 사람이 읽을 오류 문구. serve 는 문자열이나 {message} 로 준다. */
  export function message(error: unknown) {
    if (typeof error === "string") return error
    if (error && typeof error === "object" && "message" in error) return String((error as { message: unknown }).message)
    return JSON.stringify(error)
  }

  /**
   * AI 가 편집 중인 이미지. 그동안 편집 창은 보기만 되고, 사람의 저장(PUT /file/content)은 거절된다.
   * 경로는 프로젝트 디렉터리 기준 상대 경로(/ 구분)다.
   */
  export namespace Lock {
    export const Event = {
      Updated: BusEvent.define(
        "image.edit.lock",
        z.object({ path: z.string(), locked: z.boolean(), sessionID: z.string().optional() }),
      ),
    }

    // 실제 경로(심볼릭 링크를 따라간 것)로 잠근다. 같은 파일을 다른 이름(링크)으로 열어도, 같은 저장소를
    // 다른 폴더(루트·하위 폴더)로 연 다른 인스턴스에서 열어도 같은 잠금이어야 하므로 프로세스 전체가 하나를 쓴다.
    const held = new Map<string, { full: string; sessionID: string; since: number }>()

    /**
     * 이 인스턴스에서 보이는 잠금. 경로는 이 인스턴스 폴더 기준이다. real 을 주면 그 실제 파일의 잠금만 준다
     * (편집 창은 링크 이름으로 열었을 수 있어, 이름이 아니라 실제 파일로 맞춰 봐야 한다).
     */
    export function list(real?: string) {
      return [...held.entries()].flatMap(([key, lock]) => {
        if (real !== undefined && key !== real) return []
        if (real === undefined && !Filesystem.contains(Instance.directory, lock.full)) return []
        const file = path.relative(Instance.directory, lock.full).split(path.sep).join("/")
        return [{ path: file, sessionID: lock.sessionID, since: lock.since }]
      })
    }

    export function isLocked(real: string) {
      return held.has(real)
    }

    /**
     * target.real 을 잠그고 해제 함수를 돌려준다. 이미 다른 편집이 잡고 있으면 undefined.
     * target.relative 는 사람이 부른 이름으로, 목록·알림에만 쓴다.
     */
    export async function acquire(target: { real: string; relative: string }, sessionID: string) {
      if (held.has(target.real)) return
      const relative = target.relative
      const full = path.resolve(Instance.directory, relative)
      held.set(target.real, { full, sessionID, since: Date.now() })
      await Bus.publish(Event.Updated, { path: relative, locked: true, sessionID })
      let released = false
      return async () => {
        if (released) return
        released = true
        held.delete(target.real)
        await Bus.publish(Event.Updated, { path: relative, locked: false, sessionID })
      }
    }
  }

  /** 프로젝트 기준 상대 경로(/ 구분). */
  export function relative(absolute: string) {
    return path.relative(Instance.directory, absolute).split(path.sep).join("/")
  }
}
