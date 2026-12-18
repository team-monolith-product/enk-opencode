export type Payload = { type: string; properties: Record<string, unknown> }

type Listener = (event: { directory?: string; payload: Payload }) => void

const listeners = new Set<Listener>()

export const Bus = {
  publish(directory: string | undefined, payload: Payload) {
    const event = directory ? { directory, payload } : { payload }
    for (const listener of listeners) listener(event)
  },
  subscribe(listener: Listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
}
