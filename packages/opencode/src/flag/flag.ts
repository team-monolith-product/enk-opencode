import { Config } from "effect"

function truthy(key: string) {
  const value = process.env[key]?.toLowerCase()
  return value === "true" || value === "1"
}

function falsy(key: string) {
  const value = process.env[key]?.toLowerCase()
  return value === "false" || value === "0"
}

export namespace Flag {
  export const OPENCODE_AUTO_SHARE = truthy("OPENCODE_AUTO_SHARE")
  export const OPENCODE_GIT_BASH_PATH = process.env["OPENCODE_GIT_BASH_PATH"]
  export const OPENCODE_CONFIG = process.env["OPENCODE_CONFIG"]
  export declare const OPENCODE_PURE: boolean
  export declare const OPENCODE_TUI_CONFIG: string | undefined
  export declare const OPENCODE_CONFIG_DIR: string | undefined
  export declare const OPENCODE_PLUGIN_META_FILE: string | undefined
  export const OPENCODE_CONFIG_CONTENT = process.env["OPENCODE_CONFIG_CONTENT"]
  export const OPENCODE_DISABLE_AUTOUPDATE = truthy("OPENCODE_DISABLE_AUTOUPDATE")
  export const OPENCODE_ALWAYS_NOTIFY_UPDATE = truthy("OPENCODE_ALWAYS_NOTIFY_UPDATE")
  export const OPENCODE_DISABLE_PRUNE = truthy("OPENCODE_DISABLE_PRUNE")
  export const OPENCODE_DISABLE_TERMINAL_TITLE = truthy("OPENCODE_DISABLE_TERMINAL_TITLE")
  export const OPENCODE_SHOW_TTFD = truthy("OPENCODE_SHOW_TTFD")
  export const OPENCODE_PERMISSION = process.env["OPENCODE_PERMISSION"]
  export const OPENCODE_DISABLE_DEFAULT_PLUGINS = truthy("OPENCODE_DISABLE_DEFAULT_PLUGINS")
  export const OPENCODE_DISABLE_LSP_DOWNLOAD = truthy("OPENCODE_DISABLE_LSP_DOWNLOAD")
  export const OPENCODE_ENABLE_EXPERIMENTAL_MODELS = truthy("OPENCODE_ENABLE_EXPERIMENTAL_MODELS")
  export const OPENCODE_DISABLE_AUTOCOMPACT = truthy("OPENCODE_DISABLE_AUTOCOMPACT")
  export const OPENCODE_DISABLE_MODELS_FETCH = truthy("OPENCODE_DISABLE_MODELS_FETCH")
  export const OPENCODE_DISABLE_CLAUDE_CODE = truthy("OPENCODE_DISABLE_CLAUDE_CODE")
  export const OPENCODE_DISABLE_CLAUDE_CODE_PROMPT =
    OPENCODE_DISABLE_CLAUDE_CODE || truthy("OPENCODE_DISABLE_CLAUDE_CODE_PROMPT")
  export const OPENCODE_DISABLE_CLAUDE_CODE_SKILLS =
    OPENCODE_DISABLE_CLAUDE_CODE || truthy("OPENCODE_DISABLE_CLAUDE_CODE_SKILLS")
  export const OPENCODE_DISABLE_EXTERNAL_SKILLS =
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS || truthy("OPENCODE_DISABLE_EXTERNAL_SKILLS")
  export declare const OPENCODE_DISABLE_PROJECT_CONFIG: boolean
  export const OPENCODE_FAKE_VCS = process.env["OPENCODE_FAKE_VCS"]
  export declare const OPENCODE_CLIENT: string
  export const OPENCODE_SERVER_PASSWORD = process.env["OPENCODE_SERVER_PASSWORD"]
  export const OPENCODE_SERVER_USERNAME = process.env["OPENCODE_SERVER_USERNAME"]

  // JupyterHub integration
  export const JUPYTERHUB_API_URL = process.env["JUPYTERHUB_API_URL"]
  export const JUPYTERHUB_API_TOKEN = process.env["JUPYTERHUB_API_TOKEN"]
  export const JUPYTERHUB_USER = process.env["JUPYTERHUB_USER"]
  export const JUPYTERHUB_CLIENT_ID = process.env["JUPYTERHUB_CLIENT_ID"]
  export const JUPYTERHUB_OAUTH_CALLBACK_URL = process.env["JUPYTERHUB_OAUTH_CALLBACK_URL"]
  export const JUPYTERHUB_BASE_URL = process.env["JUPYTERHUB_BASE_URL"]
  export const JUPYTERHUB_SERVICE_PREFIX = process.env["JUPYTERHUB_SERVICE_PREFIX"]
  export const JUPYTERHUB_ACTIVITY_URL = process.env["JUPYTERHUB_ACTIVITY_URL"]
  export const JUPYTERHUB_ACTIVITY_INTERVAL = nonNegativeNumber("JUPYTERHUB_ACTIVITY_INTERVAL")
  export const JUPYTERHUB_SERVER_NAME = process.env["JUPYTERHUB_SERVER_NAME"]
  // enk-hackathon-rails AI usage reporting (ai_usages API)
  export const ENK_HACKATHON_RAILS_URL = process.env["ENK_HACKATHON_RAILS_URL"]
  export const ENK_AI_USAGE_TOKEN = process.env["ENK_AI_USAGE_TOKEN"]
  // Runs read/glob/grep/edit/write/apply_patch/bash only as scripts inside the `execute` tool (Code Mode).
  // On by default; ENK_CODEMODE=0 turns it off.
  export declare const ENK_CODEMODE: boolean
  export declare const ENK_AI_MODEL: string | undefined
  export declare const ENK_AI_MODEL_VARIANT: string | undefined
  // The vision partner of ENK_AI_MODEL ("provider/model"): the model that image-carrying
  // messages are routed to (docker/image-model-router-plugin.js). Also derives a directional
  // fallback exclusion — this vision model never falls back to ENK_AI_MODEL, while the
  // reverse direction stays allowed (src/enk/model-fallback.ts).
  export declare const ENK_AI_IMAGE_MODEL: string | undefined
  export declare const ENK_AI_IMAGE_MODEL_VARIANT: string | undefined
  // Model fallback. See src/enk/model-fallback.ts.
  // JSON array of "provider/model" strings or { model, variant } objects. "[]" disables fallback.
  export declare const ENK_AI_FALLBACK_MODELS: string | undefined
  // Retries allowed per model before moving to the next one, so a model gets 1 + N stream attempts.
  export declare const ENK_AI_FALLBACK_RETRIES: number
  // Team image generation limit of the hackathon, injected by the hub at spawn.
  export declare const ENK_IMAGE_GENERATION_LIMIT: number | undefined
  // Hackathon phase (tutorial | main_event) the hub spawned this pod in; the limit is counted per phase.
  export declare const ENK_IMAGE_GENERATION_PHASE: string | undefined
  // Image model and quality the hackathon operator picked for generate_image.
  export declare const ENK_IMAGE_GENERATION_MODEL: string | undefined
  export declare const ENK_IMAGE_GENERATION_QUALITY: string | undefined
  // Whether team consent votes need every connected member. The hub injects 0 when the hackathon turned it off.
  export declare const ENK_CONSENT_REQUIRED: boolean
  // Whether participants may empty the whole workspace. The hub injects 0 when the hackathon turned it off.
  export declare const ENK_DELETE_ALL_FILES: boolean
  export declare const ENK_SESSION_LIMIT: number
  // Once a session has fallen back this many times it stops granting the primary model any
  // retries: the primary still gets one attempt per turn, so a recovered provider is picked
  // back up automatically, but a dead one costs a single failed round trip instead of N.
  export declare const ENK_AI_FALLBACK_STICKY_AFTER: number

  // Serve proxy (subdomain routing)
  export const OPENCODE_SERVE_DOMAIN = process.env["OPENCODE_SERVE_DOMAIN"]

  // Deployment environment (helm 이 주입: "development" | "production")
  export const ENVIRONMENT = process.env["ENVIRONMENT"]

  export const OPENCODE_ENABLE_QUESTION_TOOL = truthy("OPENCODE_ENABLE_QUESTION_TOOL")

  // Experimental
  export const OPENCODE_EXPERIMENTAL = truthy("OPENCODE_EXPERIMENTAL")
  export const OPENCODE_EXPERIMENTAL_FILEWATCHER = Config.Boolean("OPENCODE_EXPERIMENTAL_FILEWATCHER").pipe(
    Config.withDefault(false),
  )
  export const OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER = Config.Boolean(
    "OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER",
  ).pipe(Config.withDefault(false))
  // 워처 구독(초기 재귀 크롤)을 부팅 창 밖으로 미루는 지연(ms). cold EFS 에서 크롤이
  // 부트스트랩 I/O 와 경쟁해 첫 응답을 밀어내는 것을 막는다. 테스트는 0 으로 끈다.
  export const OPENCODE_FILEWATCHER_DEFER_MS = Config.Number("OPENCODE_FILEWATCHER_DEFER_MS").pipe(
    Config.withDefault(5_000),
  )
  export const OPENCODE_EXPERIMENTAL_ICON_DISCOVERY =
    OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_ICON_DISCOVERY")

  const copy = process.env["OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT"]
  export const OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT =
    copy === undefined ? process.platform === "win32" : truthy("OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT")
  export const OPENCODE_ENABLE_EXA =
    truthy("OPENCODE_ENABLE_EXA") || OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_EXA")
  export const OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS = number("OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS")
  export const OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX = number("OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX")
  export const OPENCODE_EXPERIMENTAL_OXFMT = OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_OXFMT")
  export const OPENCODE_EXPERIMENTAL_LSP_TY = truthy("OPENCODE_EXPERIMENTAL_LSP_TY")
  export const OPENCODE_EXPERIMENTAL_LSP_TOOL = OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_LSP_TOOL")
  export const OPENCODE_DISABLE_FILETIME_CHECK = Config.Boolean("OPENCODE_DISABLE_FILETIME_CHECK").pipe(
    Config.withDefault(false),
  )
  export const OPENCODE_EXPERIMENTAL_PLAN_MODE = OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_PLAN_MODE")
  export const OPENCODE_EXPERIMENTAL_WORKSPACES = OPENCODE_EXPERIMENTAL || truthy("OPENCODE_EXPERIMENTAL_WORKSPACES")
  export const OPENCODE_EXPERIMENTAL_MARKDOWN = !falsy("OPENCODE_EXPERIMENTAL_MARKDOWN")
  export const OPENCODE_MODELS_URL = process.env["OPENCODE_MODELS_URL"]
  export const OPENCODE_MODELS_PATH = process.env["OPENCODE_MODELS_PATH"]
  export const OPENCODE_DISABLE_EMBEDDED_WEB_UI = truthy("OPENCODE_DISABLE_EMBEDDED_WEB_UI")
  export const OPENCODE_DB = process.env["OPENCODE_DB"]
  // DB 를 네트워크 FS(EFS 등)에 둘 때 사용. locking_mode=EXCLUSIVE 로 WAL 의 -shm
  // 공유메모리 의존을 없애 단일 프로세스가 네트워크 FS 위에서 WAL 을 쓸 수 있게 한다.
  export const OPENCODE_DB_EXCLUSIVE_LOCK = truthy("OPENCODE_DB_EXCLUSIVE_LOCK")
  export const OPENCODE_DISABLE_CHANNEL_DB = truthy("OPENCODE_DISABLE_CHANNEL_DB")
  export const OPENCODE_SKIP_MIGRATIONS = truthy("OPENCODE_SKIP_MIGRATIONS")
  export const OPENCODE_STRICT_CONFIG_DEPS = truthy("OPENCODE_STRICT_CONFIG_DEPS")

  function number(key: string) {
    const value = process.env[key]
    if (!value) return undefined
    const parsed = Number(value)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
  }

  // Unlike number(), accepts 0 — a retry budget of zero is meaningful. Which is also why the digits
  // are matched rather than coerced: Number(" ") is 0, and a stray space must not read as "no retries".
  export function nonNegativeNumber(key: string) {
    const value = process.env[key]
    if (!value || !/^\d+$/.test(value)) return undefined
    return Number(value)
  }
}

// Dynamic getter for OPENCODE_DISABLE_PROJECT_CONFIG
// This must be evaluated at access time, not module load time,
// because external tooling may set this env var at runtime
Object.defineProperty(Flag, "OPENCODE_DISABLE_PROJECT_CONFIG", {
  get() {
    return truthy("OPENCODE_DISABLE_PROJECT_CONFIG")
  },
  enumerable: true,
  configurable: false,
})

// Dynamic getter for OPENCODE_TUI_CONFIG
// This must be evaluated at access time, not module load time,
// because tests and external tooling may set this env var at runtime
Object.defineProperty(Flag, "OPENCODE_TUI_CONFIG", {
  get() {
    return process.env["OPENCODE_TUI_CONFIG"]
  },
  enumerable: true,
  configurable: false,
})

// Dynamic getter for OPENCODE_CONFIG_DIR
// This must be evaluated at access time, not module load time,
// because external tooling may set this env var at runtime
Object.defineProperty(Flag, "OPENCODE_CONFIG_DIR", {
  get() {
    return process.env["OPENCODE_CONFIG_DIR"]
  },
  enumerable: true,
  configurable: false,
})

// Dynamic getter for OPENCODE_PURE
// This must be evaluated at access time, not module load time,
// because the CLI can set this flag at runtime
Object.defineProperty(Flag, "OPENCODE_PURE", {
  get() {
    return truthy("OPENCODE_PURE")
  },
  enumerable: true,
  configurable: false,
})

// Dynamic getter for OPENCODE_PLUGIN_META_FILE
// This must be evaluated at access time, not module load time,
// because tests and external tooling may set this env var at runtime
Object.defineProperty(Flag, "OPENCODE_PLUGIN_META_FILE", {
  get() {
    return process.env["OPENCODE_PLUGIN_META_FILE"]
  },
  enumerable: true,
  configurable: false,
})

// Dynamic getter for OPENCODE_CLIENT
// This must be evaluated at access time, not module load time,
// because some commands override the client at runtime
Object.defineProperty(Flag, "OPENCODE_CLIENT", {
  get() {
    return process.env["OPENCODE_CLIENT"] ?? "cli"
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_CODEMODE", {
  get() {
    return !falsy("ENK_CODEMODE")
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_AI_MODEL", {
  get() {
    return process.env["ENK_AI_MODEL"]
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_AI_MODEL_VARIANT", {
  get() {
    return process.env["ENK_AI_MODEL_VARIANT"]
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_AI_IMAGE_MODEL", {
  get() {
    return process.env["ENK_AI_IMAGE_MODEL"]
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_AI_IMAGE_MODEL_VARIANT", {
  get() {
    return process.env["ENK_AI_IMAGE_MODEL_VARIANT"]
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_AI_FALLBACK_MODELS", {
  get() {
    return process.env["ENK_AI_FALLBACK_MODELS"]
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_IMAGE_GENERATION_LIMIT", {
  get() {
    return Flag.nonNegativeNumber("ENK_IMAGE_GENERATION_LIMIT")
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_CONSENT_REQUIRED", {
  get() {
    return !falsy("ENK_CONSENT_REQUIRED")
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_DELETE_ALL_FILES", {
  get() {
    return !falsy("ENK_DELETE_ALL_FILES")
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_SESSION_LIMIT", {
  get() {
    const value = Flag.nonNegativeNumber("ENK_SESSION_LIMIT")
    if (value === undefined || value < 1) return 1
    return Math.min(5, Math.floor(value))
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_IMAGE_GENERATION_PHASE", {
  get() {
    return process.env["ENK_IMAGE_GENERATION_PHASE"] || undefined
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_IMAGE_GENERATION_MODEL", {
  get() {
    return process.env["ENK_IMAGE_GENERATION_MODEL"] || undefined
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_IMAGE_GENERATION_QUALITY", {
  get() {
    return process.env["ENK_IMAGE_GENERATION_QUALITY"] || undefined
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_AI_FALLBACK_RETRIES", {
  get() {
    return Flag.nonNegativeNumber("ENK_AI_FALLBACK_RETRIES") ?? 3
  },
  enumerable: true,
  configurable: false,
})

Object.defineProperty(Flag, "ENK_AI_FALLBACK_STICKY_AFTER", {
  get() {
    return Flag.nonNegativeNumber("ENK_AI_FALLBACK_STICKY_AFTER") ?? 3
  },
  enumerable: true,
  configurable: false,
})
