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

  export function phase(directory: string): "main_event" | "tutorial" {
    return ServeTargets.forCwd(directory)?.kind === "tutorial" ? "tutorial" : "main_event"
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
