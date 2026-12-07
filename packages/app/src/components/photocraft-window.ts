import { fileExtension } from "@opencode-ai/ui/pierre/media"
import { readPsdComposite } from "@/utils/psd-composite"
import { sha256 } from "@/utils/sha256"

// PhotoCraft(Rust/wasm 이미지 편집기) 웹 빌드는 public/photocraft 에 들어 있다. 앱 자산이 CDN 에서
// 서빙돼도 이 페이지는 pod(same-origin)에서 열어야 부모가 자식 창 문서에 손을 댈 수 있으므로,
// 라우터와 같은 기준(<base href> 가 있으면 그 경로, 없으면 origin 루트)으로 주소를 만든다.
const editorUrl = () => {
  // Electron 패키지 앱은 렌더러를 loadFile() 로 열어 origin 이 "null" 이다. 그때는 public 이 렌더러
  // index.html 옆에 있으므로 문서 위치 기준으로 푼다(new URL(…, "null") 은 예외를 던진다).
  if (location.protocol === "file:") return new URL("photocraft/index.html", document.baseURI).href
  const base = document.querySelector("base")?.getAttribute("href")
  return new URL("photocraft/index.html", new URL(base || "/", location.origin)).href
}

// wasm(약 25MB) 다운로드·컴파일이 느린 망을 감안한 상한. 넘기면 실패로 보여 준다.
const READY_TIMEOUT_MS = 120_000

// 원본에 다시 쓸 수 있는 형식: 브라우저 canvas 가 인코딩할 수 있는 것만. 확장자 → MIME.
const ENCODABLE: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
}
const sameFormat = (a: string, b: string) => !!ENCODABLE[a] && ENCODABLE[a] === ENCODABLE[b]

// PhotoCraft 0.7.0 이 열 수 있는 이미지(README 의 지원 형식, HEIC 는 웹 빌드에도 들어 있다).
// AVIF 는 쓰기만 되고 읽지 못해, 편집 버튼을 보여 줘도 열리지 않는다.
const READABLE = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff", "heic"])

/** 이 파일을 PhotoCraft 편집기로 열 수 있는지. */
const stem = (name: string) => name.replace(/\.[^./]*$/, "")

export const canEditImage = (path: string) => READABLE.has(fileExtension(path))

/**
 * 원본을 그 형식으로 정확히 덮어쓸 수 없는 결과(16 bit, CMYK 등). 실패가 아니라 정해진 한계라, 원본은
 * 그대로 두고 편집 결과는 PSD 로 내려받게 한다.
 */
class LossyOverwrite extends Error {}

/** PSD 합성 이미지를 원본과 같은 형식으로 인코딩한다. 원본을 손상 없이 덮어쓸 수 없으면 LossyOverwrite. */
async function encodeComposite(psd: Blob, mime: string) {
  const bytes = new Uint8Array(await psd.arrayBuffer())
  const composite = (() => {
    try {
      return readPsdComposite(bytes)
    } catch (error) {
      // CMYK·Lab·32 bit 처럼 읽지 못하는 PSD: 근사 변환으로 원본 색을 바꿔 쓰지 않는다.
      throw new LossyOverwrite(reason(error))
    }
  })()
  // 16 bit 를 8 bit 로 내려 덮어쓰면 하위 바이트가 되돌릴 수 없게 사라진다. canvas 는 8 bit 만 인코딩한다.
  if (composite.depth !== 8) throw new LossyOverwrite(`${composite.depth}-bit image`)
  const source = document.createElement("canvas")
  source.width = composite.width
  source.height = composite.height
  source.getContext("2d")!.putImageData(new ImageData(composite.data, composite.width, composite.height), 0, 0)

  let target = source
  if (mime === "image/jpeg") {
    // JPEG 은 투명도가 없어 그대로 두면 투명한 곳이 검게 된다. PhotoCraft·Photoshop 처럼 흰 바탕에 얹는다.
    target = document.createElement("canvas")
    target.width = composite.width
    target.height = composite.height
    const context = target.getContext("2d")!
    context.fillStyle = "#fff"
    context.fillRect(0, 0, target.width, target.height)
    context.drawImage(source, 0, 0)
  }
  const blob = await new Promise<Blob | null>((resolve) => target.toBlob(resolve, mime, 0.92))
  // 지원하지 않는 형식이면 toBlob 은 조용히 PNG 를 준다. 그걸 원본 자리에 쓰면 확장자와 내용이 어긋난다.
  if (!blob || blob.type !== mime) throw new Error(`This browser cannot encode ${mime}`)
  return blob
}

// SDK 는 서버가 거절하면 응답 본문을 그대로 던진다(HTTPException 이면 텍스트, NamedError 면 객체).
const reason = (error: unknown): string | undefined => {
  if (typeof error === "string") return error || undefined
  if (error instanceof Error) return error.message
  if (error && typeof error === "object") {
    const record = error as { message?: unknown; data?: { message?: unknown } }
    const message = record.data?.message ?? record.message
    if (typeof message === "string") return message
  }
}

/** PUT /file/content 가 원본이 바뀌어 거절할 때의 응답 본문. */
const CONFLICT = "File changed since it was opened"
/** PUT /file/content 가 AI 편집 중이라 거절할 때의 응답 본문. */
const LOCKED = "Image is being edited by AI"

type Translate = (key: string, params?: Record<string, string>) => string
type EditorWindow = Window & typeof globalThis

/** 파일 경로별로 열린 편집 창. 같은 파일을 다시 열면 새로 띄우지 않고 그 창을 앞으로 가져온다. */
const opened = new Map<string, EditorWindow>()

/**
 * 이미지를 PhotoCraft 자식 창으로 연다. 창에서 저장(⌘S)하면 onSave 로 원본을 덮어쓴다.
 * 저장 처리는 이 (부모) 창의 코드가 하므로, 부모가 닫히거나 새로고침되면 자식 창에 그 사실을 알리고
 * PhotoCraft 원래 동작(PSD 내려받기)으로 되돌린다.
 *
 * 팝업이 막혀 창을 못 열었으면 false. 창은 열렸지만 편집기가 뜨지 못하면 onError.
 */
export function openPhotocraftWindow(input: {
  key: string
  file: File
  /** expected: 편집을 시작한 원본 바이트의 SHA-256. 그 뒤 원본이 바뀌었으면 서버가 거절한다. */
  onSave: (image: Blob, expected: string) => Promise<void>
  onError: () => void
  /** 서버에 있는 지금의 원본. AI 편집이 끝난 뒤 새 내용을 받거나, 덮어쓰기 전에 현재 해시를 구할 때 쓴다. */
  readCurrent: () => Promise<File | undefined>
  /** AI 가 이 파일을 잠그고 푸는 것을 듣는다(image.edit.lock). 구독 해제 함수를 돌려준다. */
  watchLock: (listener: (locked: boolean) => void) => () => void
  /** 창을 연 순간 이미 AI 가 편집 중인지. */
  isLocked: () => Promise<boolean>
  t: Translate
}) {
  const existing = opened.get(input.key)
  if (existing && !existing.closed) {
    existing.focus()
    return true
  }

  // noopener 를 주면 부모가 창 문서에 접근할 수 없다. 클릭 핸들러 안에서 동기적으로 불러야 팝업 차단을 피한다.
  const win = window.open(editorUrl(), "_blank", "popup,width=1280,height=860") as EditorWindow | null
  if (!win) return false
  opened.set(input.key, win)

  const session = createSession(win, input)
  const onParentGone = () => session.parentGone()
  window.addEventListener("pagehide", onParentGone)
  // 알림을 받을 때마다 늘린다. 그 사이에 온 알림이 있으면 먼저 보낸 목록 조회 결과는 낡은 것이라 버린다.
  let seen = 0
  const unwatch = input.watchLock((locked) => {
    seen++
    session.setLocked(locked)
  })
  // 잠금 알림은 놓칠 수 있다(연결이 끊긴 사이, 또는 같은 저장소를 다른 폴더로 연 인스턴스가 잠그고 풀면
  // 그 알림은 이 창의 폴더로 오지 않는다). 그래서 잠겼든 아니든 서버 목록을 몇 초마다 다시 보고 맞춘다.
  let ready = false
  let tick = 0
  let checking = false
  const reconcile = () => {
    if (!ready) return
    // 3초 사이에 시작해 끝난 편집, 연결이 끊긴 사이 끝난 편집은 잠금 변화로 보이지 않는다. 원본 내용도
    // 가끔(15초) 받아 해시를 견준다. 이미지를 통째로 받으므로 잠금 확인보다 드물게 한다.
    if (tick % 15 === 14) session.checkRemote()
    if (checking || ++tick % 3) return
    checking = true
    const before = seen
    void input
      .isLocked()
      .then((locked) => {
        if (seen === before) session.setLocked(locked)
      })
      .catch(() => {})
      .finally(() => (checking = false))
  }
  // 창이 닫혔는지는 이벤트로 알 수 없어(닫힌 창의 unload 는 부모가 듣기 어렵다) 주기적으로 본다.
  const watch = setInterval(() => {
    if (!win.closed) return reconcile()
    clearInterval(watch)
    window.removeEventListener("pagehide", onParentGone)
    unwatch()
    if (opened.get(input.key) === win) opened.delete(input.key)
    session.dispose()
  }, 1000)

  void session
    .start()
    .then(async () => {
      const before = seen
      const locked = await input.isLocked().catch(() => false)
      if (seen === before) session.setLocked(locked)
      ready = true
    })
    .catch(() => {
      // Electron 의 file: 처럼 창 문서에 접근할 수 없으면 창 안에 알릴 수도 없다.
      session.notify(input.t("file.imageEditor.failed"), "error", true)
      input.onError()
    })
  return true
}

function createSession(
  win: EditorWindow,
  input: {
    file: File
    onSave: (image: Blob, expected: string) => Promise<void>
    readCurrent: () => Promise<File | undefined>
    t: Translate
  },
) {
  const { t } = input
  // AI 가 바꾼 새 내용을 다시 열면 바뀐다.
  let file = input.file
  const original = fileExtension(file.name)
  const mime = ENCODABLE[original]
  let disposed = false
  let gone = false
  // 저장 뒤에 편집기를 건드렸는지. PhotoCraft 는 변경 여부를 밖에 알려 주지 않아, 캔버스에서 일어난
  // 마우스·키 입력을 변경으로 친다(확대·이동만 해도 경고가 뜰 수 있지만, 편집을 잃는 것보단 낫다).
  let edits = 0
  let savedAt = 0
  const dirty = () => edits !== savedAt
  const restore: Array<() => void> = []

  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (!dirty()) return
    event.preventDefault()
    event.returnValue = ""
  }

  // 자식 창 안의 알림. 부모의 토스트는 부모 창에 떠서 편집 중인 사람에게 보이지 않는다.
  let notice: HTMLDivElement | undefined
  let hide: ReturnType<typeof setTimeout> | undefined
  const notify = (text: string, variant: "default" | "success" | "error" = "default", sticky = false) => {
    const doc = win.document
    // 다시 읽은 뒤에는 옛 문서의 요소가 그 문서에선 여전히 연결돼 있으니, 지금 문서 것인지로 판단한다.
    if (!notice || notice.ownerDocument !== doc) {
      notice = doc.createElement("div")
      notice.setAttribute("role", "status")
      Object.assign(notice.style, {
        position: "fixed",
        right: "16px",
        bottom: "40px",
        maxWidth: "min(420px, calc(100vw - 32px))",
        padding: "10px 14px",
        borderRadius: "8px",
        font: "13px/1.5 system-ui, sans-serif",
        color: "#f2f2f2",
        boxShadow: "0 4px 16px rgba(0,0,0,0.35)",
        pointerEvents: "none",
        zIndex: "10",
      })
      doc.body.appendChild(notice)
    }
    notice.textContent = text
    notice.style.background = variant === "error" ? "#8f2d2d" : variant === "success" ? "#2f6b3a" : "#3a3a3a"
    notice.style.display = "block"
    if (hide) clearTimeout(hide)
    hide = sticky ? undefined : setTimeout(() => notice && (notice.style.display = "none"), 4000)
  }

  // 원본이 바뀐 뒤의 저장: 덮어쓰기 / 따로 내려받기 / 취소. 창 안의 버튼으로 묻는다(confirm 은 두 개뿐이고
  // 떠 있는 동안 편집기가 멈춘다).
  const ask = () =>
    new Promise<"overwrite" | "download" | "cancel">((resolve) => {
      const doc = win.document
      const backdrop = doc.createElement("div")
      Object.assign(backdrop.style, {
        position: "fixed",
        inset: "0",
        background: "rgba(0,0,0,0.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: "30",
        font: "13px/1.5 system-ui, sans-serif",
      })
      const box = doc.createElement("div")
      box.setAttribute("role", "dialog")
      Object.assign(box.style, {
        background: "#2b2b2b",
        color: "#f2f2f2",
        padding: "18px 20px",
        borderRadius: "10px",
        maxWidth: "420px",
        boxShadow: "0 8px 32px rgba(0,0,0,0.5)",
      })
      const title = doc.createElement("div")
      title.textContent = t("file.imageEditor.conflictTitle")
      Object.assign(title.style, { fontWeight: "600", fontSize: "14px", marginBottom: "6px" })
      const body = doc.createElement("div")
      body.textContent = t("file.imageEditor.conflictBody")
      Object.assign(body.style, { color: "#c8c8c8", marginBottom: "14px" })
      const row = doc.createElement("div")
      Object.assign(row.style, { display: "flex", gap: "8px", justifyContent: "flex-end", flexWrap: "wrap" })
      const done = (choice: "overwrite" | "download" | "cancel") => {
        backdrop.remove()
        resolve(choice)
      }
      const button = (label: string, choice: "overwrite" | "download" | "cancel", primary = false) => {
        const b = doc.createElement("button")
        b.textContent = label
        Object.assign(b.style, {
          padding: "6px 12px",
          borderRadius: "6px",
          border: primary ? "none" : "1px solid #555",
          background: primary ? "#c0392b" : "transparent",
          color: "#f2f2f2",
          cursor: "pointer",
          font: "inherit",
        })
        b.addEventListener("click", () => done(choice))
        return b
      }
      row.append(
        button(t("file.imageEditor.conflictCancel"), "cancel"),
        button(t("file.imageEditor.conflictDownload"), "download"),
        button(t("file.imageEditor.conflictOverwrite"), "overwrite", true),
      )
      box.append(title, body, row)
      backdrop.append(box)
      doc.body.appendChild(backdrop)
    })

  // AI 가 편집하는 동안: 창 전체를 덮어 마우스를 막고, 키 입력도 편집기에 닿기 전에 막는다(보기만).
  let locked = false
  let cover: HTMLDivElement | undefined
  const blockKeys = (event: KeyboardEvent) => {
    if (!locked) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const showCover = (on: boolean) => {
    const doc = win.document
    if (on && (!cover || cover.ownerDocument !== doc)) {
      cover = doc.createElement("div")
      cover.setAttribute("role", "status")
      Object.assign(cover.style, {
        position: "fixed",
        inset: "0",
        background: "rgba(0,0,0,0.35)",
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        paddingTop: "56px",
        cursor: "not-allowed",
        zIndex: "20",
        font: "13px/1.5 system-ui, sans-serif",
      })
      const label = doc.createElement("div")
      label.textContent = t("file.imageEditor.locked")
      Object.assign(label.style, {
        background: "#3a3a3a",
        color: "#f2f2f2",
        padding: "8px 14px",
        borderRadius: "999px",
        boxShadow: "0 4px 16px rgba(0,0,0,0.35)",
      })
      cover.append(label)
      doc.body.appendChild(cover)
    }
    // 참조를 버려야 다음 AI 편집 때 같은 문서에 덮개를 새로 붙인다(편집 중이라 다시 열지 않은 창).
    if (!on) {
      cover?.remove()
      cover = undefined
    }
  }

  // 새 버전이 있는데 사용자가 편집 중이라 바로 바꾸지 않았을 때 띄우는 배너(버튼이 있어 notice 와 따로 둔다).
  let banner: HTMLDivElement | undefined
  const showBanner = (onLoad: () => void) => {
    const doc = win.document
    banner?.remove()
    banner = doc.createElement("div")
    Object.assign(banner.style, {
      position: "fixed",
      left: "50%",
      top: "48px",
      transform: "translateX(-50%)",
      background: "#3a3a3a",
      color: "#f2f2f2",
      padding: "8px 10px 8px 14px",
      borderRadius: "8px",
      display: "flex",
      gap: "10px",
      alignItems: "center",
      boxShadow: "0 4px 16px rgba(0,0,0,0.35)",
      zIndex: "15",
      font: "13px/1.5 system-ui, sans-serif",
    })
    const text = doc.createElement("span")
    text.textContent = t("file.imageEditor.remoteChanged")
    const load = doc.createElement("button")
    load.textContent = t("file.imageEditor.loadLatest")
    const close = doc.createElement("button")
    close.textContent = "×"
    for (const b of [load, close])
      Object.assign(b.style, {
        border: "1px solid #555",
        background: "transparent",
        color: "#f2f2f2",
        borderRadius: "6px",
        padding: "2px 8px",
        cursor: "pointer",
        font: "inherit",
      })
    load.addEventListener("click", () => {
      banner?.remove()
      onLoad()
    })
    close.addEventListener("click", () => banner?.remove())
    banner.append(text, load, close)
    doc.body.appendChild(banner)
  }

  // AI 편집이 끝나 원본이 바뀌었다. 손대지 않은 창은 새 내용으로 다시 열고, 편집 중인 창은 그대로 둔 채 알린다
  // (저장하면 덮어쓸지 묻는다).
  // 이미 알린 원본(해시). 사용자가 배너를 닫았으면 같은 변경으로 다시 띄우지 않는다.
  let announced: string | undefined
  let comparing = false
  const remoteChanged = async () => {
    if (comparing) return
    comparing = true
    try {
      const latest = await input.readCurrent().catch(() => undefined)
      if (!latest || gone || disposed) return
      const hash = await sha256(latest)
      if (hash === (await expected) || hash === announced) return
      if (!dirty()) return reload(latest)
      announced = hash
      showBanner(() => void reload(latest))
    } finally {
      comparing = false
    }
  }

  // 새 내용으로 편집기를 처음부터 다시 연다. PhotoCraft 는 문서를 바꿔 끼우는 API 가 없어 페이지를 다시 읽는다.
  const reload = async (latest: File) => {
    file = latest
    expected = sha256(latest)
    edits = savedAt = 0
    detach()
    const previous = win.document
    win.location.reload()
    await start(previous)
    notify(t("file.imageEditor.reloaded"), "success")
  }

  // 원본에 쓰지 못한 편집 결과를 PhotoCraft 원래 방식대로 내려받는다(창 고유 함수로, 가로채지 않게).
  let download: ((blob: Blob, name: string) => void) | undefined

  // 저장이 연달아 눌려도 원본에는 누른 순서대로 쓰이게 한 줄로 세운다. 원본에 쓰지 못하면(서버 거절,
  // 연결 끊김, 손상 없이 바꿀 수 없는 형식) 편집이 갈 곳이 없어지므로 PhotoCraft 가 만든 파일을 내려받는다.
  // 편집을 시작한 원본(또는 마지막으로 저장한 내용)의 해시. 서버가 이걸로 사이에 생긴 변경을 알아챈다.
  let expected = sha256(file)
  let saving = Promise.resolve()
  const save = (produce: () => Promise<Blob>, fallback: { blob: Blob; name: string }) => {
    const at = edits
    saving = saving.then(async () => {
      let image: Blob | undefined
      const written = async (base: string) => {
        await input.onSave(image!, base)
        // 다음 저장은 방금 쓴 내용 위에서 이어지는 편집이다.
        expected = sha256(image!)
        if (gone || disposed) return
        savedAt = Math.max(savedAt, at)
        notify(t("file.imageEditor.saved", { name: file.name }), "success")
      }
      try {
        image = await produce()
        await written(await expected)
      } catch (error) {
        if (gone || disposed) return
        const detail = reason(error)
        // AI 가 편집 중이면 저장을 받지 않는다. 편집은 창에 그대로 있으니 끝난 뒤 다시 저장하면 된다.
        if (detail === LOCKED) {
          notify(t("file.imageEditor.saveLocked"), "error")
          return
        }
        // 편집을 연 뒤 원본이 다른 곳(AI·다른 사람)에서 바뀌었다: 덮어쓸지 사람에게 묻는다.
        if (detail === CONFLICT && image) {
          const choice = await ask()
          if (choice === "cancel") return
          if (choice === "overwrite") {
            try {
              const current = await input.readCurrent()
              await written(current ? await sha256(current) : await expected)
              return
            } catch (retry) {
              if (gone || disposed) return
              const again = reason(retry)
              download?.(fallback.blob, fallback.name)
              notify(
                t("file.imageEditor.saveFailed", { name: fallback.name }) + (again ? ` — ${again}` : ""),
                "error",
                true,
              )
              return
            }
          }
          download?.(fallback.blob, fallback.name)
          notify(t("file.imageEditor.saveConflict", { name: fallback.name }), "default", true)
          return
        }
        download?.(fallback.blob, fallback.name)
        if (error instanceof LossyOverwrite) {
          notify(t("file.imageEditor.saveLossy", { name: fallback.name, detail: error.message }), "error", true)
          return
        }
        notify(
          t("file.imageEditor.saveFailed", { name: fallback.name }) + (detail ? ` — ${detail}` : ""),
          "error",
          true,
        )
      }
    })
  }

  // PhotoCraft 의 저장(⌘S)·내보내기는 Blob URL 을 단 <a download> 를 click() 해 내려받는 것뿐이다.
  // 그 click 을 가로채, 원본에 쓸 수 있는 결과면 내려받는 대신 원본 파일에 쓴다. 쓰지 못하는 것은
  // 원래대로 내려받게 둔다. click() 은 앵커와 Blob 이 다 만들어진 뒤라, URL→Blob 을 동기적으로 기억해 둔다.
  const interceptDownloads = () => {
    const blobs = new Map<string, Blob>()
    const url = win.URL
    const createObjectURL = url.createObjectURL
    const revokeObjectURL = url.revokeObjectURL
    url.createObjectURL = (object) => {
      const created = createObjectURL.call(url, object)
      if (object instanceof win.Blob) blobs.set(created, object)
      return created
    }
    url.revokeObjectURL = (target) => {
      blobs.delete(target)
      revokeObjectURL.call(url, target)
    }

    const proto = win.HTMLAnchorElement.prototype
    const click = proto.click
    proto.click = function (this: HTMLAnchorElement) {
      // PhotoCraft 는 저장 파일 이름을 문서 이름에서 따온다(test.png → test.psd). 창에서 새로 만들거나 연
      // 다른 문서는 이름이 달라, 그 저장은 원본을 덮지 않고 원래대로 내려받는다.
      const ours = !!this.download && stem(this.download) === stem(file.name)
      const blob = ours ? blobs.get(this.href) : undefined
      const saved = blob ? fileExtension(this.download) : ""
      const fallback = { blob: blob!, name: this.download }
      // 원본과 같은 형식으로 내보낸 것은 그 바이트 그대로 쓴다(내보내기 설정을 존중).
      if (blob && sameFormat(saved, original)) return save(async () => blob, fallback)
      // 저장(⌘S)은 언제나 PSD 다. 원본 형식으로 인코딩할 수 있으면 합성 이미지를 꺼내 바꿔 쓴다.
      if (blob && (saved === "psd" || saved === "psb")) {
        if (mime) return save(() => encodeComposite(blob, mime), fallback)
        notify(t("file.imageEditor.saveUnsupported", { ext: original.toUpperCase() }))
      }
      return click.call(this)
    }

    download = (target, name) => {
      const anchor = win.document.createElement("a")
      anchor.href = createObjectURL.call(url, target)
      anchor.download = name
      click.call(anchor)
      setTimeout(() => revokeObjectURL.call(url, anchor.href), 60_000)
    }

    // 부모가 사라지면 이 함수들은 죽은 창의 코드가 되므로 창 고유의 것으로 되돌린다.
    restore.push(() => {
      proto.click = click
      url.createObjectURL = createObjectURL
      url.revokeObjectURL = revokeObjectURL
    })
  }

  // PhotoCraft 는 파일을 넣는 API 가 없고 열기는 파일 선택창뿐이다. 대신 캔버스에 떨어뜨린 파일을
  // 문서로 여므로(eframe 드래그앤드롭), 앱이 뜬 뒤 그 이미지를 담은 drop 이벤트를 캔버스에 보낸다.
  const start = async (previous?: Document) => {
    const started = Date.now()
    const wait = () => new Promise((resolve) => setTimeout(resolve, 100))
    const timedOut = () => Date.now() - started > READY_TIMEOUT_MS
    // 막 연 창은 about:blank 였다가 편집기 페이지로 바뀐다. 그 전에 단 리스너는 문서와 함께 사라지므로
    // 편집기 문서가 생길 때까지 기다린다.
    while (win.document === previous || !win.document.getElementById("photocraft_canvas")) {
      if (disposed || gone) return
      if (timedOut()) throw new Error("PhotoCraft did not load")
      await wait()
    }
    win.document.title = t("file.imageEditor.title", { name: file.name })
    // index.html 의 #photocraft_loading 은 앱이 이벤트 핸들러를 다 건 뒤 지운다.
    while (win.document.getElementById("photocraft_loading")) {
      if (disposed || gone) return
      if (timedOut()) throw new Error("PhotoCraft did not start")
      await wait()
    }
    const canvas = win.document.getElementById("photocraft_canvas")!
    interceptDownloads()

    const touch = () => {
      if (!locked) edits++
    }
    canvas.addEventListener("pointerdown", touch)
    win.addEventListener("keydown", touch, true)
    win.addEventListener("beforeunload", onBeforeUnload)
    win.addEventListener("keydown", blockKeys, true)
    win.addEventListener("keyup", blockKeys, true)
    if (locked) showCover(true)
    restore.push(() => {
      win.removeEventListener("keydown", blockKeys, true)
      win.removeEventListener("keyup", blockKeys, true)
      canvas.removeEventListener("pointerdown", touch)
      win.removeEventListener("keydown", touch, true)
      win.removeEventListener("beforeunload", onBeforeUnload)
    })

    // 이벤트·파일은 자식 창 realm 의 생성자로 만들어야 wasm-bindgen 의 타입 검사(instanceof)를 통과한다.
    const bytes = await file.arrayBuffer()
    if (disposed || gone) return
    const transfer = new win.DataTransfer()
    transfer.items.add(new win.File([bytes], file.name, { type: file.type }))
    const rect = canvas.getBoundingClientRect()
    const point = { clientX: rect.width / 2, clientY: rect.height / 2 }
    for (const type of ["dragenter", "dragover", "drop"]) {
      canvas.dispatchEvent(
        new win.DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true, ...point }),
      )
    }
    notify(mime ? t("file.imageEditor.saveHint") : t("file.imageEditor.saveHintUnsupported"))
    win.focus()
  }

  const detach = () => {
    for (const undo of restore.splice(0)) undo()
  }

  return {
    start: () => start(),
    get locked() {
      return locked
    },
    setLocked(value: boolean) {
      if (gone || disposed || value === locked) return
      locked = value
      try {
        showCover(value)
      } catch {}
      if (!value) void remoteChanged()
    },
    /** 잠금 변화를 보지 못해도(짧은 편집, 끊긴 사이 끝난 편집) 원본이 바뀌었는지 내용으로 확인한다. */
    checkRemote() {
      if (gone || disposed || locked) return
      void remoteChanged()
    },
    notify: (text: string, variant: "default" | "success" | "error", sticky: boolean) => {
      try {
        notify(text, variant, sticky)
      } catch {}
    },
    parentGone() {
      if (gone || disposed || win.closed) return
      gone = true
      try {
        detach()
        // 잠금을 풀어 줄 부모가 없으니 덮개를 걷어, 남은 창에서 평소처럼 편집하고 내려받게 한다.
        locked = false
        showCover(false)
        notify(t("file.imageEditor.parentGone"), "error", true)
      } catch {}
    },
    dispose() {
      disposed = true
      if (hide) clearTimeout(hide)
    },
  }
}
