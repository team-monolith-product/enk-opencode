import { randomBytes } from "node:crypto"

const prefixes = {
  session: "ses",
  message: "msg",
  part: "prt",
  pty: "pty",
  actor: "act",
} as const

type Prefix = keyof typeof prefixes

let lastTimestamp = 0
let counter = 0

function randomBase62(length: number) {
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
  const bytes = randomBytes(length)
  let result = ""
  for (let i = 0; i < length; i++) result += chars[bytes[i] % 62]
  return result
}

function create(prefix: Prefix, descending: boolean) {
  const now = Date.now()
  if (now !== lastTimestamp) {
    lastTimestamp = now
    counter = 0
  }
  counter++
  let value = BigInt(now) * BigInt(0x1000) + BigInt(counter)
  if (descending) value = ~value
  const timeBytes = Buffer.alloc(6)
  for (let i = 0; i < 6; i++) timeBytes[i] = Number((value >> BigInt(40 - 8 * i)) & BigInt(0xff))
  return prefixes[prefix] + "_" + timeBytes.toString("hex") + randomBase62(14)
}

export const Id = {
  ascending: (prefix: Prefix) => create(prefix, false),
  descending: (prefix: Prefix) => create(prefix, true),
}
