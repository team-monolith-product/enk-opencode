import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { ModelRuntime } from "@earendil-works/pi-coding-agent"
import { Store } from "./store"

export const PROVIDER_ID = "jitda"

export function modelID() {
  return process.env.JITDA_LLM_MODEL ?? "jitda-chat"
}

function config() {
  return {
    providers: {
      [PROVIDER_ID]: {
        baseUrl: process.env.JITDA_LLM_BASE_URL ?? "https://hackathon.jitda.io/llm/v1",
        api: process.env.JITDA_LLM_API ?? "openai-responses",
        apiKey: "$JITDA_LLM_KEY",
        models: [
          {
            id: modelID(),
            name: "짓다 AI",
            reasoning: process.env.JITDA_LLM_REASONING !== "false",
            input: ["text", "image"],
            contextWindow: 400000,
            maxTokens: 64000,
          },
        ],
      },
    },
  }
}

let runtime: Promise<ModelRuntime> | undefined

export function modelRuntime() {
  if (runtime) return runtime
  const dir = Store.piDir()
  const modelsPath = join(dir, "models.json")
  writeFileSync(modelsPath, JSON.stringify(config(), null, 2))
  runtime = ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath })
  return runtime
}

export async function model() {
  const found = (await modelRuntime()).getModel(PROVIDER_ID, modelID())
  if (!found) throw new Error(`model ${PROVIDER_ID}/${modelID()} is not configured`)
  return found
}

export function providerList() {
  const id = modelID()
  const provider = {
    id: PROVIDER_ID,
    name: "짓다",
    source: "custom",
    env: [],
    options: {},
    models: {
      [id]: {
        id,
        providerID: PROVIDER_ID,
        name: "짓다 AI",
        family: "jitda",
        api: { id, url: "", npm: "" },
        status: "active",
        headers: {},
        options: {},
        cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
        limit: { context: 400000, output: 64000 },
        capabilities: {
          temperature: false,
          reasoning: true,
          attachment: true,
          toolcall: true,
          input: { text: true, audio: false, image: true, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: false,
        },
        release_date: "2026-12-01",
        variants: {},
      },
    },
  }
  return { provider, defaults: { [PROVIDER_ID]: id } }
}
