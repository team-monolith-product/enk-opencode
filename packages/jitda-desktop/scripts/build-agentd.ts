import { $ } from "bun"
import { getCurrentSidecar, RUST_TARGET } from "./utils"

const targets: Record<string, string> = {
  "aarch64-apple-darwin": "bun-darwin-arm64",
  "x86_64-apple-darwin": "bun-darwin-x64-baseline",
  "aarch64-pc-windows-msvc": "bun-windows-arm64",
  "x86_64-pc-windows-msvc": "bun-windows-x64-baseline",
  "x86_64-unknown-linux-gnu": "bun-linux-x64-baseline",
  "aarch64-unknown-linux-gnu": "bun-linux-arm64",
}

const sidecar = getCurrentSidecar(RUST_TARGET)
const target = targets[sidecar.rustTarget]
const suffix = sidecar.rustTarget.includes("windows") ? ".exe" : ""
const outfile = `resources/jitda-agentd${suffix}`

await $`bun build ../jitda-agentd/src/index.ts --compile --target=${target} --outfile ${outfile}`
console.log(`Built ${outfile} for ${target}`)
