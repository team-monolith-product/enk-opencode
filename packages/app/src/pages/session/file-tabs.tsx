import { createEffect, createMemo, Match, on, onCleanup, Show, Switch } from "solid-js"
import { createStore } from "solid-js/store"
import { Dynamic } from "solid-js/web"
import type { FileSearchHandle } from "@opencode-ai/ui/file"
import { useFileComponent } from "@opencode-ai/ui/context/file"
import { cloneSelectedLineRange, previewSelectedLines } from "@opencode-ai/ui/pierre/selection-bridge"
import { mediaKindFromPath, type MediaKind } from "@opencode-ai/ui/pierre/media"
import { createLineCommentController } from "@opencode-ai/ui/line-comment-annotations"
import { sampledChecksum } from "@opencode-ai/util/encode"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"
import { Button } from "@opencode-ai/ui/button"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Tabs } from "@opencode-ai/ui/tabs"
import { ScrollView } from "@opencode-ai/ui/scroll-view"
import { showToast } from "@opencode-ai/ui/toast"
import { canEditImage, openPhotocraftWindow } from "@/components/photocraft-window"
import { selectionFromLines, useFile, type FileSelection, type SelectedLineRange } from "@/context/file"
import { useComments } from "@/context/comments"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useGlobalSDK } from "@/context/global-sdk"
import { usePrompt } from "@/context/prompt"
import { usePromptDocBridge } from "@/context/prompt-doc-bridge"
import { addLineContext } from "@/utils/doc-line-reference"
import { getSessionHandoff } from "@/pages/session/handoff"
import { useSessionLayout } from "@/pages/session/session-layout"
import { createSessionTabs } from "@/pages/session/helpers"

export function FileCommentMenu(props: {
  moreLabel: string
  editLabel: string
  deleteLabel: string
  onEdit: VoidFunction
  onDelete: VoidFunction
}) {
  return (
    <div onMouseDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
      <DropdownMenu gutter={4} placement="bottom-end">
        <DropdownMenu.Trigger
          as={IconButton}
          icon="dot-grid"
          variant="ghost"
          size="small"
          class="size-6 rounded-md"
          aria-label={props.moreLabel}
        />
        <DropdownMenu.Portal>
          <DropdownMenu.Content>
            <DropdownMenu.Item onSelect={props.onEdit}>
              <DropdownMenu.ItemLabel>{props.editLabel}</DropdownMenu.ItemLabel>
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={props.onDelete}>
              <DropdownMenu.ItemLabel>{props.deleteLabel}</DropdownMenu.ItemLabel>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    </div>
  )
}

type ScrollPos = { x: number; y: number }

export function createScrollSync(input: { tab: () => string; view: ReturnType<typeof useSessionLayout>["view"] }) {
  let scroll: HTMLDivElement | undefined
  let scrollFrame: number | undefined
  let restoreFrame: number | undefined
  let pending: ScrollPos | undefined
  let code: HTMLElement[] = []

  const getCode = () => {
    const el = scroll
    if (!el) return []

    const host = el.querySelector("diffs-container")
    if (!(host instanceof HTMLElement)) return []

    const root = host.shadowRoot
    if (!root) return []

    return Array.from(root.querySelectorAll("[data-code]")).filter(
      (node): node is HTMLElement => node instanceof HTMLElement && node.clientWidth > 0,
    )
  }

  const save = (next: ScrollPos) => {
    pending = next
    if (scrollFrame !== undefined) return

    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = undefined

      const out = pending
      pending = undefined
      if (!out) return

      input.view().setScroll(input.tab(), out)
    })
  }

  const onCodeScroll = (event: Event) => {
    const el = scroll
    if (!el) return

    const target = event.currentTarget
    if (!(target instanceof HTMLElement)) return

    save({
      x: target.scrollLeft,
      y: el.scrollTop,
    })
  }

  const sync = () => {
    const next = getCode()
    if (next.length === code.length && next.every((el, i) => el === code[i])) return

    for (const item of code) {
      item.removeEventListener("scroll", onCodeScroll)
    }

    code = next

    for (const item of code) {
      item.addEventListener("scroll", onCodeScroll)
    }
  }

  const restore = () => {
    const el = scroll
    if (!el) return

    const pos = input.view().scroll(input.tab())
    if (!pos) return

    sync()

    if (code.length > 0) {
      for (const item of code) {
        if (item.scrollLeft !== pos.x) item.scrollLeft = pos.x
      }
    }

    if (el.scrollTop !== pos.y) el.scrollTop = pos.y
    if (code.length > 0) return
    if (el.scrollLeft !== pos.x) el.scrollLeft = pos.x
  }

  const queueRestore = () => {
    if (restoreFrame !== undefined) return

    restoreFrame = requestAnimationFrame(() => {
      restoreFrame = undefined
      restore()
    })
  }

  const handleScroll = (event: Event & { currentTarget: HTMLDivElement }) => {
    if (code.length === 0) sync()

    save({
      x: code[0]?.scrollLeft ?? event.currentTarget.scrollLeft,
      y: event.currentTarget.scrollTop,
    })
  }

  const setViewport = (el: HTMLDivElement) => {
    scroll = el
    restore()
  }

  onCleanup(() => {
    for (const item of code) {
      item.removeEventListener("scroll", onCodeScroll)
    }

    if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame)
    if (restoreFrame !== undefined) cancelAnimationFrame(restoreFrame)
  })

  return {
    handleScroll,
    queueRestore,
    setViewport,
  }
}

export function FileTabContent(props: { tab: string }) {
  const file = useFile()
  const comments = useComments()
  const language = useLanguage()
  const prompt = usePrompt()
  const bridge = usePromptDocBridge()
  const fileComponent = useFileComponent()
  const sdk = useSDK()
  const globalSDK = useGlobalSDK()
  const { sessionKey, tabs, view } = useSessionLayout()
  const activeFileTab = createSessionTabs({
    tabs,
    pathFromTab: (tab) => file.pathFromTab(tab) ?? file.pathFromDiffTab(tab),
    normalizeTab: (tab) => {
      if (tab.startsWith("file://")) return file.tab(tab)
      if (tab.startsWith("diff://")) {
        const path = file.pathFromDiffTab(tab)
        if (path) return file.diffTab(path)
      }
      return tab
    },
  }).activeFileTab

  let find: FileSearchHandle | null = null

  const search = {
    register: (handle: FileSearchHandle | null) => {
      find = handle
    },
  }

  const path = createMemo(() => file.pathFromTab(props.tab))
  const state = createMemo(() => {
    const p = path()
    if (!p) return
    return file.get(p)
  })
  const contents = createMemo(() => state()?.content?.content ?? "")
  const cacheKey = createMemo(() => sampledChecksum(contents()))
  const selectedLines = createMemo<SelectedLineRange | null>(() => {
    const p = path()
    if (!p) return null
    if (file.ready()) return (file.selectedLines(p) as SelectedLineRange | undefined) ?? null
    return (getSessionHandoff(sessionKey())?.files[p] as SelectedLineRange | undefined) ?? null
  })
  const scrollSync = createScrollSync({
    tab: () => props.tab,
    view,
  })

  const selectionPreview = (source: string, selection: FileSelection) => {
    return previewSelectedLines(source, {
      start: selection.startLine,
      end: selection.endLine,
    })
  }

  const buildPreview = (filePath: string, selection: FileSelection) => {
    const source = filePath === path() ? contents() : file.get(filePath)?.content?.content
    if (!source) return undefined
    return selectionPreview(source, selection)
  }

  const addCommentToContext = (input: {
    file: string
    selection: SelectedLineRange
    comment: string
    preview?: string
    origin?: "review" | "file"
  }) => {
    const selection = selectionFromLines(input.selection)
    const preview = input.preview ?? buildPreview(input.file, selection)
    addLineContext(
      bridge,
      { file: input.file, selection: input.selection, comment: input.comment, preview },
      () => {
        const saved = comments.add({
          file: input.file,
          selection: input.selection,
          comment: input.comment,
        })
        prompt.context.add({
          type: "file",
          path: input.file,
          selection,
          comment: input.comment,
          commentID: saved.id,
          commentOrigin: input.origin,
          preview,
        })
      },
    )
  }

  const updateCommentInContext = (input: {
    id: string
    file: string
    selection: SelectedLineRange
    comment: string
  }) => {
    comments.update(input.file, input.id, input.comment)
    const preview = input.file === path() ? buildPreview(input.file, selectionFromLines(input.selection)) : undefined
    prompt.context.updateComment(input.file, input.id, {
      comment: input.comment,
      ...(preview ? { preview } : {}),
    })
  }

  const removeCommentFromContext = (input: { id: string; file: string }) => {
    comments.remove(input.file, input.id)
    prompt.context.removeComment(input.file, input.id)
  }

  const fileComments = createMemo(() => {
    const p = path()
    if (!p) return []
    return comments.list(p)
  })

  const commentedLines = createMemo(() => fileComments().map((comment) => comment.selection))

  const [note, setNote] = createStore({
    openedComment: null as string | null,
    commenting: null as SelectedLineRange | null,
    selected: null as SelectedLineRange | null,
  })

  const syncSelected = (range: SelectedLineRange | null) => {
    const p = path()
    if (!p) return
    file.setSelectedLines(p, range ? cloneSelectedLineRange(range) : null)
  }

  const activeSelection = () => note.selected ?? selectedLines()

  const commentsUi = createLineCommentController({
    comments: fileComments,
    label: language.t("ui.lineComment.submit"),
    draftKey: () => path() ?? props.tab,
    state: {
      opened: () => note.openedComment,
      setOpened: (id) => setNote("openedComment", id),
      selected: () => note.selected,
      setSelected: (range) => setNote("selected", range),
      commenting: () => note.commenting,
      setCommenting: (range) => setNote("commenting", range),
      syncSelected,
      hoverSelected: syncSelected,
    },
    getHoverSelectedRange: activeSelection,
    cancelDraftOnCommentToggle: true,
    clearSelectionOnSelectionEndNull: true,
    onSubmit: ({ comment, selection }) => {
      const p = path()
      if (!p) return
      addCommentToContext({ file: p, selection, comment, origin: "file" })
    },
    onUpdate: ({ id, comment, selection }) => {
      const p = path()
      if (!p) return
      updateCommentInContext({ id, file: p, selection, comment })
    },
    onDelete: (comment) => {
      const p = path()
      if (!p) return
      removeCommentFromContext({ id: comment.id, file: p })
    },
    editSubmitLabel: language.t("common.save"),
    renderCommentActions: (_, controls) => (
      <FileCommentMenu
        moreLabel={language.t("common.moreOptions")}
        editLabel={language.t("common.edit")}
        deleteLabel={language.t("common.delete")}
        onEdit={controls.edit}
        onDelete={controls.remove}
      />
    ),
  })

  createEffect(() => {
    if (typeof window === "undefined") return

    const onKeyDown = (event: KeyboardEvent) => {
      if (activeFileTab() !== props.tab) return
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== "f") return

      event.preventDefault()
      event.stopPropagation()
      find?.focus()
    }

    window.addEventListener("keydown", onKeyDown, { capture: true })
    onCleanup(() => window.removeEventListener("keydown", onKeyDown, { capture: true }))
  })

  createEffect(
    on(
      path,
      () => {
        commentsUi.note.reset()
      },
      { defer: true },
    ),
  )

  createEffect(() => {
    const focus = comments.focus()
    const p = path()
    if (!focus || !p) return
    if (focus.file !== p) return
    if (activeFileTab() !== props.tab) return

    const target = fileComments().find((comment) => comment.id === focus.id)
    if (!target) return

    commentsUi.note.openComment(target.id, target.selection, { cancelDraft: true })
    requestAnimationFrame(() => comments.clearFocus())
  })

  const cancelCommenting = () => {
    const p = path()
    if (p) file.setSelectedLines(p, null)
    setNote("commenting", null)
  }

  let prev = {
    loaded: false,
    ready: false,
    active: false,
  }

  createEffect(() => {
    const loaded = !!state()?.loaded
    const ready = file.ready()
    const active = activeFileTab() === props.tab
    const restore = (loaded && !prev.loaded) || (ready && !prev.ready) || (active && loaded && !prev.active)
    prev = { loaded, ready, active }
    if (!restore) return
    scrollSync.queueRestore()
  })

  // 서버가 이미지를 base64 로 주므로 바이트로 되돌려 PhotoCraft 편집기에 넘길 File 로 만든다.
  const toImageFile = (p: string, content: { content?: string; encoding?: string; mimeType?: string } | undefined) => {
    if (content?.encoding !== "base64" || !content.content) return
    const bytes = Uint8Array.from(atob(content.content), (char) => char.charCodeAt(0))
    return new File([bytes], p.split("/").pop() ?? p, { type: content.mimeType ?? "" })
  }
  const imageFile = createMemo(() => {
    const p = path()
    if (!p || mediaKindFromPath(p) !== "image" || !canEditImage(p)) return
    return toImageFile(p, state()?.content)
  })

  // 편집기에서 저장한 이미지로 원본을 덮어쓰고, 탭이 새 바이트를 보이게 다시 읽는다(파일 감시 이벤트를
  // 기다리지 않는다).
  const saveImage = async (
    client: typeof sdk.client,
    directory: string,
    target: string,
    image: Blob,
    expected: string,
  ) => {
    // 생성된 메서드는 바이트 본문과 Content-Type 을 버린다(asset-upload.ts 와 같은 사정). 그래서 본문은
    // 요청 옵션으로 직접 싣고, 그 headers 가 클라이언트 기본 헤더(x-opencode-directory)를 덮어쓰므로
    // directory 도 쿼리로 넘긴다. 빼면 서버가 프로젝트가 아닌 자기 cwd 에서 파일을 찾는다.
    await client.file.write({ path: target, directory, expected, body: image }, {
      body: image,
      bodySerializer: null,
      headers: { "content-type": "application/octet-stream" },
    } as unknown as Parameters<typeof client.file.write>[1])
    // 다른 프로젝트로 옮겨 간 뒤의 저장이면 이 화면은 이미 없으니 다시 읽지 않는다.
    if (directory === sdk.directory) await file.load(target, { force: true })
  }

  const renderFile = (source: string) => (
    <div class="relative overflow-hidden" classList={{ "pb-40": mediaKindFromPath(path()) !== "pdf" }}>
      <Show when={imageFile()}>
        {(image) => (
          <Button
            icon="edit"
            size="small"
            class="absolute right-3 top-3 z-10"
            onClick={() => {
              const target = path()
              if (!target) return
              // 편집 창은 다른 프로젝트로 옮겨 가도 살아 있다. 그때 이 프로젝트의 SDK 컨텍스트가 정리돼도
              // 잠금 알림·조회가 끊기지 않게, 앱 전체에 걸린 이벤트 흐름과 이 시점의 클라이언트를 쓴다.
              const directory = sdk.directory
              const client = sdk.client
              const lockedNow = () => client.file.lock({ path: target }).then((x) => (x.data ?? []).length > 0)
              const opened = openPhotocraftWindow({
                // 같은 상대 경로라도 서버·프로젝트가 다르면 다른 파일이다.
                key: `${sdk.url}\n${sdk.directory}\n${target}`,
                file: image(),
                onSave: (edited, expected) => saveImage(client, directory, target, edited, expected),
                onError: () => showToast({ variant: "error", title: language.t("file.imageEditor.failed") }),
                readCurrent: () =>
                  client.file.read({ path: target }).then((x) => toImageFile(target, x.data ?? undefined)),
                // AI 가 이 이미지를 편집하는 동안(image_edit) 편집 창은 보기만 된다.
                // 알림의 경로는 AI 가 부른 이름이라 링크로 열었으면 이 창의 이름과 다를 수 있다. 그래서 잠금
                // 알림이 오면 이름을 견주지 않고, 서버가 실제 파일로 맞춰 보는 조회로 이 파일이 잠겼는지 다시 본다.
                watchLock: (listener) =>
                  globalSDK.event.on(directory, (event) => {
                    if (event.type !== "image.edit.lock") return
                    void lockedNow()
                      .then(listener)
                      .catch(() => {})
                  }),
                isLocked: () => lockedNow(),
                t: (key, params) => language.t(key as Parameters<typeof language.t>[0], params),
              })
              if (!opened) showToast({ variant: "error", title: language.t("file.imageEditor.popupBlocked") })
            }}
          >
            {language.t("file.imageEditor.open")}
          </Button>
        )}
      </Show>
      <Dynamic
        component={fileComponent}
        mode="text"
        file={{
          name: path() ?? "",
          contents: source,
          cacheKey: cacheKey(),
        }}
        enableLineSelection
        enableHoverUtility
        selectedLines={activeSelection()}
        commentedLines={commentedLines()}
        onRendered={() => {
          scrollSync.queueRestore()
        }}
        annotations={commentsUi.annotations()}
        renderAnnotation={commentsUi.renderAnnotation}
        renderHoverUtility={commentsUi.renderHoverUtility}
        onLineSelected={(range: SelectedLineRange | null) => {
          commentsUi.onLineSelected(range)
        }}
        onLineNumberSelectionEnd={commentsUi.onLineNumberSelectionEnd}
        onLineSelectionEnd={(range: SelectedLineRange | null) => {
          commentsUi.onLineSelectionEnd(range)
        }}
        search={search}
        class="select-text"
        media={{
          mode: "auto",
          path: path(),
          current: state()?.content,
          onLoad: scrollSync.queueRestore,
          onError: (args: { kind: MediaKind }) => {
            if (args.kind !== "svg") return
            showToast({
              variant: "error",
              title: language.t("toast.file.loadFailed.title"),
            })
          },
        }}
      />
    </div>
  )

  return (
    <Tabs.Content value={props.tab} class="relative h-full">
      <ScrollView class="h-full" viewportRef={scrollSync.setViewport} onScroll={scrollSync.handleScroll as any}>
        <Switch>
          <Match when={state()?.loaded}>{renderFile(contents())}</Match>
          <Match when={state()?.loading}>
            <div class="px-6 py-4 text-text-weak">{language.t("common.loading")}...</div>
          </Match>
          <Match when={state()?.error}>{(err) => <div class="px-6 py-4 text-text-weak">{err()}</div>}</Match>
        </Switch>
      </ScrollView>
    </Tabs.Content>
  )
}
