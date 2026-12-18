import { createOpencodeClient } from "@opencode-ai/sdk/v2/client"
import { createClient } from "@opencode-ai/sdk/v2/gen/client"
import type { ServerConnection } from "@/context/server"
import type { PromptLocale } from "@/utils/prompt-locale"
import { readonlyViewer } from "@/context/parent-params"
import { viewerFetch } from "@/utils/viewer-guard"

function basicAuth(server: ServerConnection.HttpBase) {
  if (!server.password) return
  return {
    Authorization: `Basic ${btoa(`${server.username ?? "opencode"}:${server.password}`)}`,
  }
}

export function createSdkForServer({
  server,
  ...config
}: Omit<NonNullable<Parameters<typeof createOpencodeClient>[0]>, "baseUrl"> & {
  server: ServerConnection.HttpBase
}) {
  return createOpencodeClient({
    ...config,
    ...(readonlyViewer() ? { fetch: viewerFetch(config.fetch) } : {}),
    headers: { ...config.headers, ...basicAuth(server) },
    baseUrl: server.url,
  })
}

// /dev-server/* 는 sdk.gen.ts 에도 생성돼 있지만, 여기서는 SDK 가 쓰는 것과 동일한 저수준 client 로 직접 호출한다.
// baseUrl·Basic auth·디렉토리 헤더(x-opencode-directory)를 createOpencodeClient 와 동일하게 세팅한다.
// 따라서 응답 타입(DevServerStatusResult 등)은 손으로 관리한다 — 서버 스키마를 바꾸면 여기도 같이 고칠 것.
// (디렉토리는 헤더로 전달되고, 서버 WorkspaceRouterMiddleware 가 이 값으로 instance 컨텍스트를 잡는다 — GET/POST 공통.)
function devServerClient(opts: { server: ServerConnection.HttpBase; directory: string; fetch?: typeof fetch }) {
  return createClient({
    baseUrl: opts.server.url,
    throwOnError: true,
    ...(readonlyViewer() ? { fetch: viewerFetch(opts.fetch) } : opts.fetch ? { fetch: opts.fetch } : {}),
    headers: {
      ...basicAuth(opts.server),
      "x-opencode-directory": encodeURIComponent(opts.directory),
    },
  })
}

export type DevServerState = "none" | "starting" | "startable" | "ready" | "errored"

export type DevServerStatusResult = {
  state: DevServerState
  port?: number
  httpStatus?: number
  // errored 의 하위 갈래 — 서버는 루프백으로 정상 응답하는데 파드 외부 주소로는 안 닿는다.
  // `--host 0.0.0.0` 없이 띄운 dev 서버라 미리보기 프록시가 못 붙는 경우. httpStatus 는 오지 않는다.
  loopbackOnly?: boolean
}

export function getDevServerStatus(opts: {
  server: ServerConnection.HttpBase
  directory: string
  fetch?: typeof fetch
}): Promise<DevServerStatusResult> {
  return devServerClient(opts)
    .get({ url: "/dev-server/status" })
    .then((res) => res.data as DevServerStatusResult)
}

export function uploadAutoThumbnail(opts: {
  server: ServerConnection.HttpBase
  directory: string
  fetch?: typeof fetch
  image: { type: string; data: string }
}): Promise<{ state: "uploaded" | "unavailable" }> {
  return devServerClient(opts)
    .put({ url: "/enk/auto-thumbnail", body: opts.image, headers: { "Content-Type": "application/json" } })
    .then((res) => res.data as { state: "uploaded" | "unavailable" })
}

export type DevServerRestartResult = {
  status: "already_running" | "started" | "failed" | "no_command" | "already_starting"
  url?: string
  port?: number
  ms: number
  reason?: string
}

export function restartDevServer(opts: {
  server: ServerConnection.HttpBase
  directory: string
  fetch?: typeof fetch
}): Promise<DevServerRestartResult> {
  return devServerClient(opts)
    .post({ url: "/dev-server/restart" })
    .then((res) => res.data as DevServerRestartResult)
}

export type DevServerLogsResult = {
  lines: string[]
  cmd?: string
  port?: number
}

// 미리보기 대기/오류 화면에 흘려 보여 줄 dev 서버 출력 tail. 실패는 호출부에서 빈 로그로 흡수한다.
export function getDevServerLogs(opts: {
  server: ServerConnection.HttpBase
  directory: string
  tail?: number
  fetch?: typeof fetch
}): Promise<DevServerLogsResult> {
  const tail = opts.tail ? `?tail=${opts.tail}` : ""
  return devServerClient(opts)
    .get({ url: `/dev-server/logs${tail}` })
    .then((res) => res.data as DevServerLogsResult)
}

// /env-file/* 도 SDK 코드젠 미포함이라 devServerClient 와 같은 방식으로 호출한다.
// 목록에는 값이 실리지 않는다 — 값은 revealEnvKey 로 한 건씩만 가져온다.
type EnvFileOpts = { server: ServerConnection.HttpBase; directory: string; fetch?: typeof fetch }
type EnvFileKeys = { keys: string[]; updated_at?: Record<string, number>; empty?: string[] }
export type EnvKeyEntry = { name: string; updated_at?: number; empty?: boolean }

export function listEnvKeys(opts: EnvFileOpts): Promise<EnvKeyEntry[]> {
  return devServerClient(opts)
    .get({ url: "/env-file" })
    .then((res) => {
      const data = res.data as EnvFileKeys
      const stamp = data.updated_at ?? {}
      const empty = new Set(data.empty ?? [])
      return data.keys.map((name) => ({ name, updated_at: stamp[name], empty: empty.has(name) }))
    })
}

export function revealEnvKey(opts: EnvFileOpts, name: string): Promise<string> {
  return devServerClient(opts)
    .get({ url: `/env-file/${name}/value` })
    .then((res) => (res.data as { value: string }).value)
}

export function saveEnvKeys(opts: EnvFileOpts, values: Record<string, string>): Promise<string[]> {
  return devServerClient(opts)
    .put({ url: "/env-file", body: { values } })
    .then((res) => (res.data as EnvFileKeys).keys)
}

export function deleteEnvKey(opts: EnvFileOpts, name: string): Promise<string[]> {
  return devServerClient(opts)
    .delete({ url: `/env-file/${name}` })
    .then((res) => (res.data as EnvFileKeys).keys)
}

type GitHubOpts = EnvFileOpts
export type GitHubRepo = { owner: string; name: string; url: string; private?: boolean; pushedAt?: string }
export type GitHubStatus = {
  enabled: boolean
  connectUrl?: string
  manageUrl?: string
  login?: string
  linkedBy?: string
  app?: boolean
  repo?: GitHubRepo
  push?: { sha: string; time: number; by?: string }
  firstPush?: { attempts: number; code: string; reason: string }
  conflict?: GitHubConflict
}
export type GitHubConflict = {
  branch: string
  target: string
  files: string[]
  resolving: boolean
  linking?: boolean
  queued?: "ours" | "theirs" | "ai"
  compare?: string
}

export function githubCode(err: unknown) {
  if (typeof err !== "object" || err === null || !("code" in err)) return
  return typeof err.code === "string" ? err.code : undefined
}

export function getGitHubStatus(opts: GitHubOpts): Promise<GitHubStatus> {
  return devServerClient(opts)
    .get({ url: "/github" })
    .then((res) => res.data as GitHubStatus)
}

export function pushGitHub(
  opts: GitHubOpts,
  input: { locale?: PromptLocale },
): Promise<GitHubStatus & { pushed: boolean }> {
  return devServerClient(opts)
    .post({ url: "/github/push", body: input })
    .then((res) => res.data as GitHubStatus & { pushed: boolean })
}

export function mergeGitHub(
  opts: GitHubOpts,
  input: { sessionID: string; locale?: PromptLocale },
): Promise<GitHubStatus & { files: string[]; kept: string[] }> {
  return devServerClient(opts)
    .post({ url: "/github/merge", body: input })
    .then((res) => res.data as GitHubStatus & { files: string[]; kept: string[] })
}

export function resolveGitHub(
  opts: GitHubOpts,
  input: { prefer: "ours" | "theirs"; locale?: PromptLocale },
): Promise<GitHubStatus & { pushed: boolean }> {
  return devServerClient(opts)
    .post({ url: "/github/resolve", body: input })
    .then((res) => res.data as GitHubStatus & { pushed: boolean })
}

export function getGitHubRepositories(opts: GitHubOpts): Promise<GitHubRepo[]> {
  return devServerClient(opts)
    .get({ url: "/github/repositories" })
    .then((res) => (res.data as { repositories: GitHubRepo[] }).repositories)
}

export function selectGitHubRepo(
  opts: GitHubOpts,
  input: { owner: string; name: string; locale?: PromptLocale },
): Promise<GitHubStatus> {
  return devServerClient(opts)
    .put({ url: "/github/repository", body: input })
    .then((res) => res.data as GitHubStatus)
}

export function createGitHubRepo(
  opts: GitHubOpts,
  input: { name: string; locale?: PromptLocale },
): Promise<GitHubStatus> {
  return devServerClient(opts)
    .post({ url: "/github/repo", body: input })
    .then((res) => res.data as GitHubStatus)
}
