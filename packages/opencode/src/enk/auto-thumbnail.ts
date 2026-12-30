import { ServeTargets } from "./serve-targets"
import { Rails } from "./rails"

export namespace AutoThumbnail {
  const route = "/api/v1/opencode/auto_thumbnail"
  const TIMEOUT_MS = 15_000
  export const MAX_BYTES = 2 * 1024 * 1024
  export const TYPES = ["image/jpeg", "image/png", "image/webp"] as const
  export type Type = (typeof TYPES)[number]

  export type Result = "uploaded" | "unavailable"

  export class Invalid extends Error {}

  export function phase(directory: string): Phase {
    return ServeTargets.forCwd(directory)?.kind === "tutorial" ? "tutorial" : "main_event"
  }

  export type Phase = "main_event" | "tutorial"

  /** 끝난 해커톤에서 보여줄 이미지가 하나도 없는 구간. */
  export async function missing(): Promise<Phase[]> {
    const rails = Rails.endpoint(route)
    if (!rails) return []
    const res = await fetch(rails.url, { headers: rails.headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!res.ok) return []
    const body = (await res.json()) as { missing_phases?: Phase[] }
    return body.missing_phases ?? []
  }

  export async function upload(input: { directory: string; type: string; data: string }): Promise<Result> {
    if (!TYPES.includes(input.type as Type)) throw new Invalid(`unsupported type ${input.type}`)
    const bytes = Buffer.from(input.data, "base64")
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES) throw new Invalid(`invalid size ${bytes.byteLength}`)

    const rails = Rails.endpoint(route)
    if (!rails) return "unavailable"

    const form = new FormData()
    form.set("phase", phase(input.directory))
    form.set("image", new Blob([bytes], { type: input.type }), `auto-thumbnail.${input.type.split("/")[1]}`)

    const res = await fetch(rails.url, {
      method: "PUT",
      headers: rails.headers,
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (res.status === 403) return "unavailable"
    if (!res.ok) throw new Error(`rails PUT ${route} responded ${res.status}`)
    return "uploaded"
  }
}
