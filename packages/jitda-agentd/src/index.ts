#!/usr/bin/env bun
import { disposeAll } from "./runner"
import { serve } from "./server"
import { Store } from "./store"

function flag(args: string[], name: string) {
  const index = args.indexOf(`--${name}`)
  if (index >= 0) return args[index + 1]
  const inline = args.find((arg) => arg.startsWith(`--${name}=`))
  return inline?.slice(name.length + 3)
}

const args = process.argv.slice(2)
const hostname = flag(args, "hostname") ?? "127.0.0.1"
const port = Number(flag(args, "port") ?? 4096)

const server = serve(hostname, port)
console.log(`jitda-agentd listening on http://${server.hostname}:${server.port}`)

function shutdown() {
  disposeAll()
  Store.flushAll()
  process.exit(0)
}

process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)
