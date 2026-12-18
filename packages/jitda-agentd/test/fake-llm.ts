type Message = { role: string; content?: unknown; tool_calls?: { function: { name: string } }[] }

function chunk(delta: Record<string, unknown>, finish: string | null = null) {
  return {
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "jitda-chat",
    choices: [{ index: 0, delta, finish_reason: finish }],
  }
}

function plan(messages: Message[]) {
  const last = messages[messages.length - 1]
  if (last?.role !== "tool") return { tool: "write", args: { path: "hello.txt", content: "hi\n" } }
  const lastCall = [...messages].reverse().find((item) => item.role === "assistant" && item.tool_calls?.length)
  const name = lastCall?.tool_calls?.[0]?.function.name
  if (name === "write") return { tool: "bash", args: { command: "ls" } }
  return { text: "hello.txt 를 만들고 ls 로 확인했어요." }
}

export function startFakeLlm(port = 0) {
  return Bun.serve({
    port,
    async fetch(req) {
      const body = (await req.json()) as { messages: Message[] }
      const step = plan(body.messages)
      const encoder = new TextEncoder()
      const stream = new ReadableStream({
        start(controller) {
          const send = (value: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
          send(chunk({ role: "assistant", content: "" }))
          if ("text" in step) {
            for (const piece of step.text!.match(/.{1,6}/gu) ?? []) send(chunk({ content: piece }))
            send(chunk({}, "stop"))
          } else {
            send(chunk({ content: "작업할게요. " }))
            send(
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${step.tool}_${Date.now()}`,
                    type: "function",
                    function: { name: step.tool, arguments: JSON.stringify(step.args) },
                  },
                ],
              }),
            )
            send(chunk({}, "tool_calls"))
          }
          send({ ...chunk({}), choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
          controller.close()
        },
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    },
  })
}

if (import.meta.main) {
  const server = startFakeLlm(Number(process.env.PORT ?? 4999))
  console.log(`fake llm on http://localhost:${server.port}`)
}
