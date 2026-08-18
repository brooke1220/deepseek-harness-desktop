import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import type {
  ChatAttachment,
  ChatMessage,
  ChatSource,
  ConversationMode,
} from '../../../../src/shared/deepseek-chat'
import {
  Button,
  FishLogo,
  IconBrowseOutline16,
  IconCheckOutline16,
  IconChevronDownOutline14,
  IconChevronLeftOutline14,
  IconChevronRightOutline14,
  IconCloseOutline16,
  IconCopyOutline16,
  IconDislikeFill16,
  IconDislikeOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconGlobeOutline14,
  IconLikeFill16,
  IconLikeOutline16,
  IconLoadingOutline16,
  IconLinkOutline14,
  IconPaperclipOutline16,
  IconRefreshOutline16,
  IconSearchOutline16,
  IconSendOutline16,
  IconStopFill16,
  IconThinkOutline14,
  IconTrashOutline16,
  MarkdownText,
  Menu,
  Modal,
  Tooltip,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import {
  errorMessage,
  type ChatControllerSnapshot,
  type DesktopChatController,
  type DraftAttachment,
} from './chat-controller'
import { stripDeepSeekCitationMarkers } from './citation-markers'
import css from './DeepSeekChat.module.css'

export interface DeepSeekChatInjected {
  controller: DesktopChatController
}

export type DeepSeekChatProps = PropsRuntime<'conversation'> & DeepSeekChatInjected

interface ConversationModeDefinition {
  id: ConversationMode
  label: string
  available: boolean
}

const CONVERSATION_MODES = [
  { id: 'quick', label: '快速模式', available: true },
  { id: 'expert', label: '专家模式', available: true },
  { id: 'vision', label: '识图模式', available: true },
] as const satisfies readonly ConversationModeDefinition[]

const FEEDBACK_REASONS = [
  { id: 'unsafe', label: '有害/不安全', tag: 'harmful' },
  { id: 'false-information', label: '虚假信息', tag: 'fake' },
  { id: 'not-helpful', label: '没有帮助', tag: 'nonsense' },
  { id: 'other', label: '其他', tag: 'other' },
] as const

type FeedbackReasonId = typeof FEEDBACK_REASONS[number]['id']

const USER_EDITOR_LINE_HEIGHT = 24
const USER_EDITOR_MAX_LINES = 8
const USER_EDITOR_MAX_HEIGHT = USER_EDITOR_LINE_HEIGHT * USER_EDITOR_MAX_LINES
const TEXT_PREVIEW_LIMIT = 2 * 1024 * 1024
const TEXT_PREVIEW_EXTENSIONS = new Set([
  'c', 'cc', 'conf', 'cpp', 'css', 'csv', 'go', 'h', 'hpp', 'html', 'ini', 'java', 'js', 'json',
  'jsx', 'log', 'md', 'mjs', 'properties', 'py', 'rb', 'rs', 'sh', 'sql', 'svg', 'toml', 'ts',
  'tsx', 'txt', 'vue', 'xml', 'yaml', 'yml',
])
type AttachmentPreviewKind = 'audio' | 'browser' | 'image' | 'pdf' | 'text' | 'video'

function conversationModeDefinition(mode: ConversationMode): ConversationModeDefinition {
  return CONVERSATION_MODES.find(candidate => candidate.id === mode) ?? CONVERSATION_MODES[0]
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
}

function attachmentPreviewKind(attachment: ChatAttachment): AttachmentPreviewKind {
  const mimeType = attachment.mimeType.toLowerCase()
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType.startsWith('video/')) return 'video'
  if (mimeType.startsWith('audio/')) return 'audio'
  if (mimeType === 'application/pdf' || attachment.name.toLowerCase().endsWith('.pdf')) return 'pdf'
  const extension = attachment.name.toLowerCase().split('.').at(-1) ?? ''
  if (mimeType.startsWith('text/')
    || mimeType.includes('json')
    || mimeType.includes('xml')
    || TEXT_PREVIEW_EXTENSIONS.has(extension)) return 'text'
  return 'browser'
}

function AttachmentPreview({
  attachment,
  onClose,
}: {
  attachment: ChatAttachment
  onClose: () => void
}) {
  const kind = attachmentPreviewKind(attachment)
  const [textPreview, setTextPreview] = useState<string | undefined>()
  const [textPreviewError, setTextPreviewError] = useState(false)
  const [textPreviewTruncated, setTextPreviewTruncated] = useState(false)

  useEffect(() => {
    if (kind !== 'text' || attachment.previewUrl === undefined) return
    const abort = new AbortController()
    setTextPreview(undefined)
    setTextPreviewError(false)
    setTextPreviewTruncated(false)
    void fetch(attachment.previewUrl, { signal: abort.signal })
      .then(async response => {
        if (!response.ok) throw new Error('preview unavailable')
        const source = await response.blob()
        const truncated = source.size > TEXT_PREVIEW_LIMIT
        const text = await source.slice(0, TEXT_PREVIEW_LIMIT).text()
        if (abort.signal.aborted) return
        setTextPreview(text)
        setTextPreviewTruncated(truncated)
      })
      .catch(() => {
        if (!abort.signal.aborted) setTextPreviewError(true)
      })
    return () => { abort.abort() }
  }, [attachment.id, attachment.previewUrl, kind])

  const previewUrl = attachment.previewUrl
  return (
    <Modal
      open
      title={attachment.name}
      closeLabel="关闭预览"
      className={css.attachmentPreviewDialog!}
      headless
      onClose={onClose}
    >
      <div className={css.attachmentPreviewHeader}>
        <div>
          <h2>{attachment.name}</h2>
          <span>{formatFileSize(attachment.size)}</span>
        </div>
        <button type="button" aria-label="关闭预览" onClick={onClose}>
          <IconCloseOutline16 size={18} />
        </button>
      </div>
      <div className={css.attachmentPreviewBody} data-kind={kind}>
        {kind === 'image' && <img src={previewUrl} alt={attachment.name} />}
        {kind === 'video' && <video src={previewUrl} controls aria-label={attachment.name} />}
        {kind === 'audio' && <audio src={previewUrl} controls aria-label={attachment.name} />}
        {kind === 'pdf' && (
          <iframe src={previewUrl} title={attachment.name} />
        )}
        {kind === 'browser' && (
          <iframe src={previewUrl} title={attachment.name} sandbox="" />
        )}
        {kind === 'text' && textPreview === undefined && !textPreviewError && (
          <div className={css.attachmentPreviewState}>正在加载预览</div>
        )}
        {kind === 'text' && textPreviewError && (
          <div className={css.attachmentPreviewState}>无法预览此文件</div>
        )}
        {kind === 'text' && textPreview !== undefined && (
          <div className={css.attachmentTextPreview}>
            {textPreviewTruncated && <div className={css.attachmentPreviewNotice}>仅显示前 2 MB</div>}
            <pre>{textPreview}</pre>
          </div>
        )}
      </div>
    </Modal>
  )
}

function attachmentTypeLabel(attachment: ChatAttachment): string {
  const extension = attachment.name.split('.').at(-1)?.toUpperCase()
  const type = extension === undefined || extension === attachment.name.toUpperCase()
    ? attachment.kind === 'image' ? '图片' : '文件'
    : extension
  return attachment.size > 0 ? `${type} ${formatFileSize(attachment.size)}` : type
}

function editableAttachments(attachments: readonly ChatAttachment[]): DraftAttachment[] {
  return attachments.map(attachment => ({ ...attachment, status: 'ready' }))
}

function attachmentDraftStatus(attachment: ChatAttachment): DraftAttachment['status'] | undefined {
  const status = (attachment as Partial<DraftAttachment>).status
  return status === 'uploading' || status === 'ready' || status === 'error' ? status : undefined
}

function attachmentDraftError(attachment: ChatAttachment): string | undefined {
  return (attachment as Partial<DraftAttachment>).error
}

function clipboardFiles(data: DataTransfer): File[] {
  const itemFiles = Array.from(data.items)
    .filter(item => item.kind === 'file')
    .flatMap(item => {
      const file = item.getAsFile()
      return file === null ? [] : [file]
    })
  return itemFiles.length > 0 ? itemFiles : Array.from(data.files)
}

function MessageAttachments({
  attachments,
  placement = 'message',
  processingLabel = '正在处理',
  onRemove,
}: {
  attachments: readonly ChatAttachment[]
  placement?: 'message' | 'editor' | undefined
  processingLabel?: string | undefined
  onRemove?: ((attachment: ChatAttachment) => void) | undefined
}) {
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | undefined>()
  const previewAttachment = attachments.find(attachment => attachment.id === previewAttachmentId)
  return (
    <>
      <div
        className={css.messageAttachmentList}
        data-placement={placement}
        aria-label="消息附件"
      >
        {attachments.map(attachment => {
          const status = attachmentDraftStatus(attachment)
          const error = attachmentDraftError(attachment)
          return (
            <div
              key={attachment.id}
              className={css.messageAttachmentCard}
              data-kind={attachment.kind}
              data-status={status}
              data-previewable={attachment.previewUrl !== undefined}
              role={attachment.previewUrl === undefined ? undefined : 'button'}
              tabIndex={attachment.previewUrl === undefined ? undefined : 0}
              aria-label={attachment.previewUrl === undefined ? attachment.name : `预览 ${attachment.name}`}
              onClick={() => {
                if (attachment.previewUrl !== undefined) setPreviewAttachmentId(attachment.id)
              }}
              onKeyDown={event => {
                if (attachment.previewUrl === undefined) return
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                setPreviewAttachmentId(attachment.id)
              }}
            >
              {attachment.kind === 'image' && attachment.previewUrl !== undefined ? (
                <img src={attachment.previewUrl} alt="" />
              ) : (
                <>
                  <span className={css.messageFileIcon} aria-hidden="true"><i /><i /><i /></span>
                  <span className={css.messageAttachmentInfo}>
                    <strong>{attachment.name}</strong>
                    <small>{status === 'uploading'
                      ? processingLabel
                      : status === 'error'
                        ? error ?? '上传失败'
                        : attachmentTypeLabel(attachment)}</small>
                  </span>
                </>
              )}
              {placement === 'editor' && attachment.kind === 'image' && status === 'uploading' && (
                <span className={css.messageAttachmentProgress} aria-label={processingLabel}>
                  <IconLoadingOutline16 size={15} />
                </span>
              )}
              {placement === 'editor' && attachment.kind === 'image' && status === 'error' && (
                <span className={css.messageAttachmentImageError}>{error ?? '上传失败'}</span>
              )}
              {onRemove !== undefined && (
                <button
                  type="button"
                  className={css.messageAttachmentRemove}
                  aria-label={`移除 ${attachment.name}`}
                  onClick={event => {
                    event.stopPropagation()
                    onRemove(attachment)
                  }}
                >
                  <IconCloseOutline16 size={13} />
                </button>
              )}
            </div>
          )
        })}
      </div>
      {previewAttachment !== undefined && previewAttachment.previewUrl !== undefined && (
        <AttachmentPreview
          attachment={previewAttachment}
          onClose={() => { setPreviewAttachmentId(undefined) }}
        />
      )}
    </>
  )
}

function ConversationModeIcon({ mode, size = 15 }: { mode: ConversationMode; size?: number | undefined }) {
  if (mode === 'quick') {
    return (
      <span
        className={css.quickModeIcon}
        style={{ width: size * 0.6, height: size * 0.87 }}
        aria-hidden="true"
      />
    )
  }
  if (mode === 'expert') {
    return (
      <span
        className={css.expertModeIcon}
        style={{ width: size, height: size * 0.8 }}
        aria-hidden="true"
      />
    )
  }
  return <IconBrowseOutline16 size={size} />
}

function safeSourceUrl(source: ChatSource): string | undefined {
  try {
    const url = new URL(source.url)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
  } catch {
    return undefined
  }
}

function sourceSiteName(source: ChatSource): string {
  const href = safeSourceUrl(source)
  if (href === undefined) return '网页来源'
  return new URL(href).hostname.replace(/^www\./, '') || '网页来源'
}

function sourceFaviconUrl(source: ChatSource): string | undefined {
  const href = safeSourceUrl(source)
  if (href === undefined) return undefined
  return new URL('/favicon.ico', new URL(href).origin).href
}

function Reasoning({ message }: { message: ChatMessage }) {
  const running = message.status === 'streaming'
  const [open, setOpen] = useState(running)
  useEffect(() => {
    if (running) setOpen(true)
  }, [running])
  if (message.reasoning === undefined || message.reasoning === '') return null
  return (
    <details
      className={css.reasoning}
      open={open}
      onToggle={(event) => { setOpen(event.currentTarget.open) }}
    >
      <summary>
        <IconThinkOutline14 size={14} />
        <span>
          {running
            ? '思考中'
            : `已思考${message.reasoningDurationSeconds === undefined
              ? ''
              : `（用时 ${Math.round(message.reasoningDurationSeconds)} 秒）`}`}
        </span>
        <IconChevronDownOutline14 className={css.reasoningChevron} size={14} />
      </summary>
      <div className={css.reasoningBody}>
        <MarkdownText
          text={message.reasoning}
          streaming={running}
          codeLabels={{ copyLabel: '复制', copiedLabel: '已复制' }}
        />
      </div>
    </details>
  )
}

function SourceFavicon({ source }: { source: ChatSource }) {
  const faviconUrl = sourceFaviconUrl(source)
  const [failed, setFailed] = useState(false)
  useEffect(() => { setFailed(false) }, [faviconUrl])
  return (
    <span className={css.sourceFavicon} aria-hidden="true">
      <IconGlobeOutline14 size={11} />
      {faviconUrl !== undefined && !failed && (
        <img
          src={faviconUrl}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => { setFailed(true) }}
        />
      )}
    </span>
  )
}

function SourceFaviconStack({ sources }: { sources: readonly ChatSource[] }) {
  return (
    <span className={css.sourceFaviconStack} aria-hidden="true">
      {sources.slice(0, 3).map((source, index) => (
        <SourceFavicon key={`${source.url}-${index}`} source={source} />
      ))}
    </span>
  )
}

function SourcePanel({ sources, onClose }: { sources: ChatSource[]; onClose: () => void }) {
  const panel = useRef<HTMLElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key !== 'Tab') return
      const focusable = Array.from(
        panel.current?.querySelectorAll<HTMLElement>('a[href], button:not(:disabled)') ?? [],
      )
      const first = focusable[0]
      const last = focusable.at(-1)
      if (first === undefined || last === undefined) return
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    closeButton.current?.focus({ preventScroll: true })
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [onClose])

  return createPortal(
    <div
      className={css.sourcePanelLayer}
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <aside
        ref={panel}
        className={css.sourcePanel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="deepseek-search-results-title"
      >
        <header className={css.sourcePanelHeader}>
          <h2 id="deepseek-search-results-title">搜索结果</h2>
          <button ref={closeButton} type="button" aria-label="关闭搜索结果" onClick={onClose}>
            <IconCloseOutline16 size={18} />
          </button>
        </header>
        <ol className={css.sourcePanelList}>
          {sources.map((source, index) => {
            const href = safeSourceUrl(source)
            const content = (
              <>
                <div className={css.sourcePanelMeta}>
                  <SourceFavicon source={source} />
                  <span title={sourceSiteName(source)}>{sourceSiteName(source)}</span>
                  <span className={css.sourcePanelIndex}>{index + 1}</span>
                </div>
                <strong>{source.title}</strong>
                {source.snippet !== undefined && <p>{source.snippet}</p>}
              </>
            )
            return (
              <li key={`${source.url}-${index}`}>
                {href === undefined
                  ? <div className={css.sourcePanelResult}>{content}</div>
                  : (
                    <a
                      className={css.sourcePanelResult}
                      href={href}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {content}
                    </a>
                  )}
              </li>
            )
          })}
        </ol>
      </aside>
    </div>,
    document.body,
  )
}

function Sources({
  sources,
  streaming,
  children,
}: {
  sources: ChatSource[]
  streaming: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const openPanel = (button: HTMLButtonElement): void => {
    trigger.current = button
    setOpen(true)
  }
  const closePanel = useCallback((): void => {
    setOpen(false)
    requestAnimationFrame(() => { trigger.current?.focus({ preventScroll: true }) })
  }, [])
  return (
    <>
      <button
        type="button"
        className={css.searchReadStatus}
        aria-label={`打开搜索结果，已阅读 ${sources.length} 个网页`}
        onClick={event => { openPanel(event.currentTarget) }}
      >
        <IconSearchOutline16 size={15} />
        <span>已阅读 {sources.length} 个网页</span>
        <SourceFaviconStack sources={sources} />
      </button>
      {children}
      {!streaming && (
        <button
          type="button"
          className={css.sourceTrigger}
          aria-label={`打开 ${sources.length} 个网页搜索结果`}
          onClick={event => { openPanel(event.currentTarget) }}
        >
          <SourceFaviconStack sources={sources} />
          <IconLinkOutline14 size={13} />
          <span>{sources.length} 个网页</span>
        </button>
      )}
      {open && <SourcePanel sources={sources} onClose={closePanel} />}
    </>
  )
}

function useCopyAction(): { copied: boolean; copy: (content: string) => Promise<void> } {
  const [copied, setCopied] = useState(false)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>()
  useEffect(() => () => {
    if (resetTimer.current !== undefined) clearTimeout(resetTimer.current)
  }, [])
  return {
    copied,
    copy: async content => {
      if (!await writeClipboard(content)) return
      setCopied(true)
      if (resetTimer.current !== undefined) clearTimeout(resetTimer.current)
      resetTimer.current = setTimeout(() => { setCopied(false) }, 1600)
    },
  }
}

function ActionButton({
  label,
  pressed,
  disabled = false,
  onClick,
  children,
}: {
  label: string
  pressed?: boolean | undefined
  disabled?: boolean | undefined
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Tooltip label={label} side="bottom" delayMs={400}>
      <button
        type="button"
        className={css.messageActionButton}
        aria-label={label}
        aria-pressed={pressed}
        aria-disabled={disabled || undefined}
        onClick={disabled ? undefined : onClick}
      >
        {children}
      </button>
    </Tooltip>
  )
}

function BranchNavigator({
  message,
  controller,
  disabled,
}: {
  message: ChatMessage
  controller: DesktopChatController
  disabled: boolean
}) {
  const index = message.branchIndex ?? 1
  const count = message.branchCount ?? 1
  if (count <= 1) return null
  return (
    <div className={css.branchNavigator} aria-label={`消息分支 ${index} / ${count}`}>
      <button
        type="button"
        className={css.branchButton}
        aria-label="上一个消息分支"
        disabled={disabled || index <= 1}
        onClick={() => { controller.selectMessageBranch(message.id, -1) }}
      >
        <IconChevronLeftOutline14 size={14} />
      </button>
      <span className={css.branchCounter}>{index} / {count}</span>
      <button
        type="button"
        className={css.branchButton}
        aria-label="下一个消息分支"
        disabled={disabled || index >= count}
        onClick={() => { controller.selectMessageBranch(message.id, 1) }}
      >
        <IconChevronRightOutline14 size={14} />
      </button>
    </div>
  )
}

function UserMessageView({
  message,
  controller,
  actionsDisabled,
  conversationMode,
}: {
  message: ChatMessage
  controller: DesktopChatController
  actionsDisabled: boolean
  conversationMode: ConversationMode
}) {
  const { copied, copy } = useCopyAction()
  const [editing, setEditing] = useState(false)
  const [editValue, setEditValue] = useState(message.content)
  const [editPending, setEditPending] = useState(false)
  const [editUploadCount, setEditUploadCount] = useState(0)
  const [editError, setEditError] = useState<string | undefined>()
  const [editAttachments, setEditAttachments] = useState<DraftAttachment[]>(
    editableAttachments(message.attachments ?? []),
  )
  const editTextarea = useRef<HTMLTextAreaElement>(null)
  const editFileInput = useRef<HTMLInputElement>(null)
  const addedEditAttachments = useRef(new Map<string, DraftAttachment>())
  const removedEditAttachmentIds = useRef(new Set<string>())
  const editAttachmentsBlocked = editAttachments.some(attachment => attachment.status !== 'ready')

  useEffect(() => () => {
    for (const attachment of addedEditAttachments.current.values()) {
      if (attachment.status === 'uploading') controller.cancelEditAttachmentUpload(attachment.id)
    }
    controller.releaseAttachmentPreviews([...addedEditAttachments.current.values()])
  }, [controller])

  useLayoutEffect(() => {
    if (!editing) return
    const input = editTextarea.current
    if (input === null) return
    input.style.height = '0px'
    const contentHeight = input.scrollHeight
    input.style.height = `${Math.min(contentHeight, USER_EDITOR_MAX_HEIGHT)}px`
    input.style.overflowY = contentHeight > USER_EDITOR_MAX_HEIGHT ? 'auto' : 'hidden'
  }, [editing, editValue])

  useLayoutEffect(() => {
    if (!editing) return
    const input = editTextarea.current
    if (input === null) return
    input.focus({ preventScroll: true })
    input.setSelectionRange(input.value.length, input.value.length)
  }, [editing])

  const submit = async (): Promise<void> => {
    const normalized = editValue.trim()
    if (normalized === '' || editPending || editUploadCount > 0 || editAttachmentsBlocked) return
    setEditPending(true)
    setEditError(undefined)
    try {
      await controller.editMessage(message.id, normalized, editAttachments)
      controller.retainAttachmentPreviews([...addedEditAttachments.current.values()])
      addedEditAttachments.current.clear()
      removedEditAttachmentIds.current.clear()
      setEditing(false)
    } catch (error) {
      setEditError(errorMessage(error))
      setEditPending(false)
    }
  }

  const closeEditor = (): void => {
    if (editPending || editUploadCount > 0) return
    controller.releaseAttachmentPreviews([...addedEditAttachments.current.values()])
    addedEditAttachments.current.clear()
    removedEditAttachmentIds.current.clear()
    setEditing(false)
    setEditValue(message.content)
    setEditAttachments(editableAttachments(message.attachments ?? []))
    setEditError(undefined)
  }

  const addEditFiles = async (files: readonly File[]): Promise<void> => {
    if (files.length === 0 || editPending) return
    setEditUploadCount(count => count + 1)
    setEditError(undefined)
    try {
      await controller.uploadEditAttachments(files, editAttachments, batch => {
        const batchIds = new Set(batch.map(attachment => attachment.id))
        const visible = batch.filter(attachment => !removedEditAttachmentIds.current.has(attachment.id))
        for (const attachment of visible) addedEditAttachments.current.set(attachment.id, attachment)
        setEditAttachments(current => [
          ...current.filter(attachment => !batchIds.has(attachment.id)),
          ...visible,
        ])
      })
    } catch (error) {
      setEditError(errorMessage(error))
    } finally {
      setEditUploadCount(count => Math.max(0, count - 1))
      if (editFileInput.current !== null) editFileInput.current.value = ''
    }
  }

  return (
    <article className={css.userRow}>
      {!editing && message.attachments !== undefined && message.attachments.length > 0 && (
        <MessageAttachments attachments={message.attachments} />
      )}
      {editing ? (
        <div className={css.userEditor}>
          {editAttachments.length > 0 && (
            <MessageAttachments
              attachments={editAttachments}
              placement="editor"
              processingLabel={conversationMode === 'quick' ? '正在提取文字' : '正在解析'}
              onRemove={attachment => {
                const added = addedEditAttachments.current.get(attachment.id)
                if (added !== undefined) {
                  if (added.status === 'uploading') controller.cancelEditAttachmentUpload(attachment.id)
                  controller.releaseAttachmentPreviews([attachment])
                  addedEditAttachments.current.delete(attachment.id)
                  removedEditAttachmentIds.current.add(attachment.id)
                }
                setEditAttachments(current => current.filter(candidate => candidate.id !== attachment.id))
              }}
            />
          )}
          <textarea
            ref={editTextarea}
            autoFocus
            rows={1}
            value={editValue}
            disabled={editPending}
            aria-label="编辑消息"
            onChange={event => { setEditValue(event.target.value) }}
            onPaste={event => {
              if (conversationMode === 'expert') return
              const files = clipboardFiles(event.clipboardData)
              if (files.length === 0) return
              event.preventDefault()
              void addEditFiles(files)
            }}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              void submit()
            }}
          />
          {editError !== undefined && <div className={css.userEditorError} role="alert">{editError}</div>}
          <div className={css.userEditorActions}>
            {conversationMode !== 'expert' && (
              <>
                <input
                  ref={editFileInput}
                  className={css.fileInput}
                  type="file"
                  multiple
                  tabIndex={-1}
                  aria-hidden="true"
                  onChange={event => { void addEditFiles(Array.from(event.target.files ?? [])) }}
                />
                <Tooltip label="上传文件" side="bottom" delayMs={500}>
                  <button
                    type="button"
                    className={css.userEditorAttachment}
                    aria-label="添加文件"
                    disabled={editPending}
                    onClick={() => { editFileInput.current?.click() }}
                  >
                    <IconPaperclipOutline16 size={18} />
                  </button>
                </Tooltip>
              </>
            )}
            <Button
              variant="outline"
              className={css.userEditorCancel!}
              disabled={editPending || editUploadCount > 0}
              onClick={closeEditor}
            >
              取消
            </Button>
            <Button
              variant="primary"
              className={css.userEditorSend!}
              disabled={editPending
                || editUploadCount > 0
                || editAttachmentsBlocked
                || editValue.trim() === ''}
              onClick={() => { void submit() }}
            >
              发送
            </Button>
          </div>
        </div>
      ) : (
        <>
          {message.content !== '' && <div className={css.userBubble}>{message.content}</div>}
          <div className={`${css.messageActions} ${css.userMessageActions}`}>
            <ActionButton
              label={copied ? '已复制' : '复制'}
              disabled={actionsDisabled}
              onClick={() => { void copy(message.content) }}
            >
              {copied ? <IconCheckOutline16 size={16} /> : <IconCopyOutline16 size={16} />}
            </ActionButton>
            <ActionButton
              label="编辑"
              disabled={actionsDisabled}
              onClick={() => {
                controller.releaseAttachmentPreviews([...addedEditAttachments.current.values()])
                addedEditAttachments.current.clear()
                removedEditAttachmentIds.current.clear()
                setEditValue(message.content)
                setEditAttachments(editableAttachments(message.attachments ?? []))
                setEditError(undefined)
                setEditing(true)
              }}
            >
              <IconEditOutline16 size={16} />
            </ActionButton>
            <BranchNavigator message={message} controller={controller} disabled={actionsDisabled} />
          </div>
        </>
      )}
    </article>
  )
}

function AssistantMessageView({
  message,
  controller,
  actionsDisabled,
}: {
  message: ChatMessage
  controller: DesktopChatController
  actionsDisabled: boolean
}) {
  const { copied, copy } = useCopyAction()
  const [feedbackPending, setFeedbackPending] = useState(false)
  const [dislikeOpen, setDislikeOpen] = useState(false)
  const [feedbackReason, setFeedbackReason] = useState<FeedbackReasonId | undefined>()
  const [feedbackDescription, setFeedbackDescription] = useState('')
  const [feedbackError, setFeedbackError] = useState<string | undefined>()
  const feedbackTextarea = useRef<HTMLTextAreaElement>(null)
  const streaming = message.status === 'streaming'
  const content = stripDeepSeekCitationMarkers(message.content)
  const answer = (
    <>
      {message.content !== '' && (
        <MarkdownText
          text={content}
          streaming={streaming}
          codeLabels={{ copyLabel: '复制', copiedLabel: '已复制' }}
        />
      )}
      {streaming && message.content === '' && message.reasoning === undefined && (
        <div className={css.typing} aria-label="正在生成"><i /><i /><i /></div>
      )}
    </>
  )

  useEffect(() => {
    if (!dislikeOpen) return
    const frame = requestAnimationFrame(() => {
      feedbackTextarea.current?.focus({ preventScroll: true })
    })
    return () => { cancelAnimationFrame(frame) }
  }, [dislikeOpen])

  const submitFeedback = async (
    feedbackType: 'GOOD' | 'BAD' | null,
    feedbackTag?: string,
    description?: string,
  ): Promise<void> => {
    if (feedbackPending) return
    setFeedbackPending(true)
    setFeedbackError(undefined)
    try {
      await controller.setMessageFeedback(
        message.id,
        feedbackType,
        feedbackType === 'BAD' ? feedbackTag : undefined,
        feedbackType === 'BAD' ? description : undefined,
      )
      if (feedbackType === 'BAD') {
        setDislikeOpen(false)
        setFeedbackReason(undefined)
        setFeedbackDescription('')
      }
    } catch (error) {
      setFeedbackError(errorMessage(error))
    } finally {
      setFeedbackPending(false)
    }
  }

  return (
    <article className={css.assistantRow}>
      <Reasoning message={message} />
      {message.sources !== undefined && message.sources.length > 0
        ? <Sources sources={message.sources} streaming={streaming}>{answer}</Sources>
        : answer}
      {message.status === 'stopped' && <div className={css.messageStatus}>已停止生成</div>}
      {message.status === 'error' && <div className={css.messageError}>{message.error ?? '生成失败'}</div>}
      {!streaming && content !== '' && (
        <div className={`${css.messageActions} ${css.assistantMessageActions}`}>
          <BranchNavigator message={message} controller={controller} disabled={actionsDisabled} />
          <ActionButton
            label={copied ? '已复制' : '复制'}
            disabled={actionsDisabled}
            onClick={() => { void copy(content) }}
          >
            {copied ? <IconCheckOutline16 size={16} /> : <IconCopyOutline16 size={16} />}
          </ActionButton>
          <ActionButton
            label="重新生成"
            disabled={actionsDisabled}
            onClick={() => { void controller.regenerateMessage(message.id).catch(() => {}) }}
          >
            <IconRefreshOutline16 size={16} />
          </ActionButton>
          <ActionButton
            label={message.feedback === 'GOOD' ? '取消喜欢' : '喜欢'}
            pressed={message.feedback === 'GOOD'}
            disabled={actionsDisabled || feedbackPending}
            onClick={() => {
              void submitFeedback(message.feedback === 'GOOD' ? null : 'GOOD')
            }}
          >
            {message.feedback === 'GOOD'
              ? <IconLikeFill16 size={16} />
              : <IconLikeOutline16 size={16} />}
          </ActionButton>
          <ActionButton
            label={message.feedback === 'BAD' ? '取消不喜欢' : '不喜欢'}
            pressed={message.feedback === 'BAD'}
            disabled={actionsDisabled || feedbackPending}
            onClick={() => {
              if (message.feedback === 'BAD') {
                void submitFeedback(null)
              } else {
                setFeedbackReason(undefined)
                setFeedbackDescription('')
                setFeedbackError(undefined)
                setDislikeOpen(true)
              }
            }}
          >
            {message.feedback === 'BAD'
              ? <IconDislikeFill16 size={16} />
              : <IconDislikeOutline16 size={16} />}
          </ActionButton>
        </div>
      )}
      <Modal
        open={dislikeOpen}
        title="反馈"
        closeLabel="关闭"
        contentClassName={css.feedbackContent!}
        onClose={() => {
          if (!feedbackPending) {
            setDislikeOpen(false)
            setFeedbackReason(undefined)
            setFeedbackDescription('')
            setFeedbackError(undefined)
          }
        }}
        footer={(
          <>
            <Button
              variant="outline"
              disabled={feedbackPending}
              onClick={() => {
                setDislikeOpen(false)
                setFeedbackReason(undefined)
                setFeedbackDescription('')
                setFeedbackError(undefined)
              }}
            >
              取消
            </Button>
            <Button
              variant="primary"
              disabled={feedbackPending}
              onClick={() => {
                const reason = FEEDBACK_REASONS.find(item => item.id === feedbackReason)
                const detail = feedbackDescription.trim()
                void submitFeedback(
                  'BAD',
                  reason?.tag,
                  detail || undefined,
                )
              }}
            >
              提交
            </Button>
          </>
        )}
      >
        <div className={css.feedbackReasons} aria-label="反馈原因">
          {FEEDBACK_REASONS.map(reason => (
            <button
              key={reason.id}
              type="button"
              className={css.feedbackReason}
              aria-pressed={feedbackReason === reason.id}
              disabled={feedbackPending}
              onClick={() => {
                setFeedbackReason(current => current === reason.id ? undefined : reason.id)
                setFeedbackError(undefined)
              }}
            >
              {reason.label}
            </button>
          ))}
        </div>
        <textarea
          ref={feedbackTextarea}
          className={css.feedbackDescription}
          value={feedbackDescription}
          maxLength={2000}
          rows={4}
          aria-label="问题描述"
          placeholder="我们想知道你对此回答不满意的原因，你认为更好的回答是什么？"
          disabled={feedbackPending}
          onChange={event => {
            setFeedbackDescription(event.target.value)
            setFeedbackError(undefined)
          }}
        />
        {feedbackError !== undefined && (
          <div className={css.feedbackError} role="alert">{feedbackError}</div>
        )}
      </Modal>
    </article>
  )
}

function MessageView({
  message,
  controller,
  actionsDisabled,
  conversationMode,
}: {
  message: ChatMessage
  controller: DesktopChatController
  actionsDisabled: boolean
  conversationMode: ConversationMode
}) {
  return message.role === 'user'
    ? <UserMessageView
        message={message}
        controller={controller}
        actionsDisabled={actionsDisabled}
        conversationMode={conversationMode}
      />
    : <AssistantMessageView message={message} controller={controller} actionsDisabled={actionsDisabled} />
}

function SignedOut({ controller, message }: { controller: DesktopChatController; message?: string | undefined }) {
  return (
    <div className={css.centerState}>
      <h1>DeepSeek</h1>
      <p>{message ?? '登录后开始纯对话'}</p>
      <Button variant="primary" onClick={() => { void controller.openLogin() }}>登录 DeepSeek</Button>
    </div>
  )
}

interface ComposerProps {
  controller: DesktopChatController
  snapshot: ChatControllerSnapshot
  textarea: RefObject<HTMLTextAreaElement>
}

function Composer({ controller, snapshot, textarea }: ComposerProps) {
  const fileInput = useRef<HTMLInputElement>(null)
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | undefined>()
  const previewAttachment = snapshot.attachments.find(attachment => attachment.id === previewAttachmentId)
  const attachmentUnavailable = snapshot.sendPending
    || snapshot.activeRequestId !== undefined
    || snapshot.conversationPhase === 'loading'
    || snapshot.attachments.some(attachment => attachment.status === 'uploading')
  const addFiles = (files: FileList | readonly File[]): void => {
    void controller.addAttachments(Array.from(files))
  }
  return (
    <div className={css.composer}>
      {snapshot.attachments.length > 0 && (
        <div className={css.attachmentList} aria-label="待发送附件">
          {snapshot.attachments.map(attachment => (
            <div
              key={attachment.id}
              className={css.attachmentCard}
              data-kind={attachment.kind}
              data-status={attachment.status}
              data-previewable={attachment.previewUrl !== undefined}
              title={attachment.error ?? attachment.name}
              role={attachment.previewUrl === undefined ? undefined : 'button'}
              tabIndex={attachment.previewUrl === undefined ? undefined : 0}
              aria-label={attachment.previewUrl === undefined ? undefined : `预览 ${attachment.name}`}
              onClick={() => {
                if (attachment.previewUrl !== undefined) setPreviewAttachmentId(attachment.id)
              }}
              onKeyDown={event => {
                if (event.target !== event.currentTarget || attachment.previewUrl === undefined) return
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                setPreviewAttachmentId(attachment.id)
              }}
            >
              {attachment.kind === 'image' && attachment.previewUrl !== undefined ? (
                <img className={css.attachmentPreview} src={attachment.previewUrl} alt={attachment.name} />
              ) : (
                <span className={css.attachmentFileIcon} aria-hidden="true">
                  <IconPaperclipOutline16 size={18} />
                </span>
              )}
              <span className={css.attachmentInfo}>
                <span className={css.attachmentName}>{attachment.name}</span>
                <span className={css.attachmentStatus}>
                  {attachment.status === 'uploading'
                    ? snapshot.conversationMode === 'quick' ? '正在提取文字' : '正在解析'
                    : attachment.status === 'error'
                      ? attachment.error ?? '上传失败'
                      : formatFileSize(attachment.size)}
                </span>
              </span>
              {attachment.kind === 'image' && attachment.status === 'error' && (
                <span className={css.attachmentImageError}>{attachment.error ?? '上传失败'}</span>
              )}
              {attachment.status === 'uploading' && (
                <IconLoadingOutline16 className={css.attachmentSpinner} size={15} />
              )}
              {attachment.status === 'error' && attachment.error !== '未提取到文字' && (
                <button
                  type="button"
                  className={css.attachmentRetry}
                  aria-label={`重试上传 ${attachment.name}`}
                  onClick={event => { event.stopPropagation(); void controller.retryAttachment(attachment.id) }}
                >
                  <IconRefreshOutline16 size={15} />
                </button>
              )}
              <button
                type="button"
                className={css.attachmentRemove}
                aria-label={`移除 ${attachment.name}`}
                onClick={event => {
                  event.stopPropagation()
                  setPreviewAttachmentId(current => current === attachment.id ? undefined : current)
                  controller.removeAttachment(attachment.id)
                }}
              >
                <IconCloseOutline16 size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
      <textarea
        ref={textarea}
        rows={1}
        value={snapshot.draft}
        disabled={snapshot.sendPending}
        placeholder="给 DeepSeek 发送消息"
        aria-label="消息"
        onChange={event => { controller.setDraft(event.target.value) }}
        onPaste={event => {
          if (snapshot.conversationMode === 'expert') return
          const files = clipboardFiles(event.clipboardData)
          if (files.length === 0) return
          event.preventDefault()
          addFiles(files)
        }}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
          event.preventDefault()
          void controller.send()
        }}
      />
      <div className={css.composerActions}>
        <div className={css.modeToggles}>
          <Tooltip label="先思考后回答，解决推理问题" side="top" delayMs={400}>
            <button
              type="button"
              className={css.toggle}
              aria-pressed={snapshot.options.thinkingEnabled}
              onClick={() => { controller.setOptions({
                ...snapshot.options,
                thinkingEnabled: !snapshot.options.thinkingEnabled,
              }) }}
            >
              <IconThinkOutline14 size={14} />
              深度思考
            </button>
          </Tooltip>
          {snapshot.conversationMode === 'quick' && (
            <Tooltip label="按需搜索网页" side="top" delayMs={400}>
              <button
                type="button"
                className={css.toggle}
                aria-pressed={snapshot.options.searchEnabled}
                onClick={() => { controller.setOptions({
                  ...snapshot.options,
                  searchEnabled: !snapshot.options.searchEnabled,
                }) }}
              >
                <IconGlobeOutline14 size={14} />
                智能搜索
              </button>
            </Tooltip>
          )}
        </div>
        <div className={css.trailingActions}>
          {snapshot.conversationMode !== 'expert' && (
            <>
              <input
                ref={fileInput}
                className={css.fileInput}
                type="file"
                multiple
                tabIndex={-1}
                onChange={event => {
                  if (event.target.files !== null) addFiles(event.target.files)
                  event.target.value = ''
                }}
              />
              <Tooltip
                label={snapshot.conversationMode === 'quick'
                  ? '快速模式下，仅识别图片与文件中的文字\n最多 50 个，每个 100 MB，总计 500 MB'
                  : '识图模式下，可识别图片内容与文件中的文字\n最多 50 个，每个 100 MB，总计 500 MB'}
                side="top"
                delayMs={400}
                maxWidth={280}
              >
                <button
                  type="button"
                  className={css.attachmentButton}
                  aria-label="上传文件"
                  disabled={attachmentUnavailable}
                  onClick={() => { fileInput.current?.click() }}
                >
                  <IconPaperclipOutline16 size={17} />
                </button>
              </Tooltip>
            </>
          )}
          {snapshot.activeRequestId === undefined ? (
            <Tooltip label="发送" side="top" delayMs={400}>
              <button
                type="button"
                className={css.sendButton}
                aria-label="发送"
                disabled={snapshot.sendPending
                  || snapshot.draft.trim() === ''
                  || snapshot.attachments.some(attachment => attachment.status !== 'ready')
                  || snapshot.conversationPhase === 'loading'}
                onClick={() => { void controller.send() }}
              >
                <IconSendOutline16 size={17} />
              </button>
            </Tooltip>
          ) : (
            <Tooltip label="停止生成" side="top" delayMs={400}>
              <button
                type="button"
                className={css.stopButton}
                aria-label="停止生成"
                onClick={() => { void controller.stop() }}
              >
                <IconStopFill16 size={15} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>
      {previewAttachment !== undefined && previewAttachment.previewUrl !== undefined && (
        <AttachmentPreview
          attachment={previewAttachment}
          onClose={() => { setPreviewAttachmentId(undefined) }}
        />
      )}
    </div>
  )
}

function NewConversation({
  controller,
  snapshot,
  textarea,
}: ComposerProps) {
  const currentConversationMode = conversationModeDefinition(snapshot.conversationMode)
  return (
    <div className={css.newConversation}>
      <section className={css.newConversationPanel} aria-labelledby="new-conversation-title">
        <h1 id="new-conversation-title" className={css.newConversationTitle}>
          <FishLogo size={31} />
          <span>使用{currentConversationMode.label}开始对话</span>
        </h1>
        {snapshot.attachments.length === 0 && (
          <div className={css.conversationModes} role="group" aria-label="对话模式">
            {CONVERSATION_MODES.map(mode => (
              <button
                key={mode.id}
                type="button"
                className={css.conversationMode}
                aria-pressed={snapshot.conversationMode === mode.id}
                aria-label={mode.available ? mode.label : `${mode.label}（暂不可用）`}
                title={mode.available ? undefined : `暂不支持${mode.label}`}
                disabled={!mode.available}
                onClick={() => { controller.setConversationMode(mode.id) }}
              >
                <ConversationModeIcon mode={mode.id} />
                {mode.label}
              </button>
            ))}
          </div>
        )}
        {snapshot.conversationError !== undefined && (
          <div className={css.heroError} role="alert">{snapshot.conversationError}</div>
        )}
        <Composer controller={controller} snapshot={snapshot} textarea={textarea} />
      </section>
    </div>
  )
}

export function DeepSeekChat({ controller }: DeepSeekChatProps) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const scrollRoot = useRef<HTMLDivElement | null>(null)
  const textarea = useRef<HTMLTextAreaElement | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [renamePending, setRenamePending] = useState(false)
  const [renameError, setRenameError] = useState<string | undefined>()
  const [deleteOpen, setDeleteOpen] = useState(false)
  const conversation = snapshot.conversation

  useEffect(() => {
    setRenameOpen(false)
    setRenameError(undefined)
    setRenameValue(conversation?.title ?? '')
  }, [snapshot.activeConversationId, conversation?.title])

  useLayoutEffect(() => {
    const input = textarea.current
    if (input === null) return
    input.style.height = '0px'
    input.style.height = `${Math.min(input.scrollHeight, 180)}px`
  }, [snapshot.draft])

  useEffect(() => {
    const input = textarea.current
    if (snapshot.auth.state !== 'signed-in' || input === null || input.disabled) return
    input.focus({ preventScroll: true })
  }, [
    snapshot.activeConversationId,
    snapshot.auth.state,
    snapshot.conversationPhase,
    snapshot.sendPending,
  ])

  useEffect(() => {
    const root = scrollRoot.current
    if (root === null) return
    root.scrollTo({ top: root.scrollHeight, behavior: snapshot.activeRequestId === undefined ? 'auto' : 'smooth' })
  }, [conversation?.messages, snapshot.activeRequestId])

  if (snapshot.auth.state === 'checking') {
    return <div className={css.centerState}><div className={css.spinner} /><p>正在连接 DeepSeek</p></div>
  }
  if (snapshot.auth.state === 'signed-out') {
    return <SignedOut controller={controller} message={snapshot.auth.message} />
  }
  if (snapshot.auth.state === 'incompatible') {
    return (
      <div className={css.centerState} role="alert">
        <h1>需要更新应用</h1>
        <p>{snapshot.auth.message}</p>
      </div>
    )
  }

  const title = conversation?.title ?? '新对话'
  const currentConversationMode = conversationModeDefinition(snapshot.conversationMode)
  const hasRemoteConversation = snapshot.activeConversationId !== undefined
  const isNewConversation = snapshot.conversationPhase === 'ready'
    && (conversation?.messages.length ?? 0) === 0
  const closeRename = (): void => {
    if (renamePending) return
    setRenameOpen(false)
    setRenameError(undefined)
  }
  const submitRename = async (): Promise<void> => {
    const conversationId = snapshot.activeConversationId
    const normalized = renameValue.trim()
    if (conversationId === undefined || normalized === '' || renamePending) return
    setRenamePending(true)
    setRenameError(undefined)
    try {
      await controller.renameConversation(conversationId, normalized)
      setRenameOpen(false)
    } catch (error) {
      setRenameError(errorMessage(error))
    } finally {
      setRenamePending(false)
    }
  }

  return (
    <main className={css.root}>
      {!isNewConversation && <header className={css.header}>
        <div className={css.titleArea}>
          <h1 title={title}>{title}</h1>
          <div className={css.currentConversationMode}>
            <ConversationModeIcon mode={currentConversationMode.id} size={14} />
            <span>{currentConversationMode.label}</span>
          </div>
        </div>
        <Menu
          open={menuOpen}
          portal
          align="end"
          items={[
            ...(hasRemoteConversation ? [
              {
                id: 'rename',
                label: '重命名',
                icon: <IconEditOutline16 size={15} />,
                disabled: snapshot.sendPending,
              },
              {
                id: 'delete',
                label: '删除对话',
                icon: <IconTrashOutline16 size={15} />,
                danger: true,
                disabled: snapshot.sendPending,
              },
              { type: 'separator' as const, id: 'separator' },
            ] : []),
            { id: 'logout', label: '退出 DeepSeek' },
          ]}
          onClose={() => { setMenuOpen(false) }}
          onSelect={id => {
            setMenuOpen(false)
            if (id === 'rename') {
              setRenameValue(title)
              setRenameError(undefined)
              setRenameOpen(true)
            }
            if (id === 'delete') setDeleteOpen(true)
            if (id === 'logout') void controller.logout()
          }}
          anchor={(
            <Tooltip label="更多操作" side="bottom" delayMs={500}>
              <button
                type="button"
                className={css.headerButton}
                aria-label="更多操作"
                aria-expanded={menuOpen}
                onClick={() => { setMenuOpen(value => !value) }}
              >
                <IconEllipsisOutline16 size={18} />
              </button>
            </Tooltip>
          )}
        />
      </header>}

      {isNewConversation ? (
        <NewConversation controller={controller} snapshot={snapshot} textarea={textarea} />
      ) : <div ref={scrollRoot} className={css.scrollBody}>
        {snapshot.conversationPhase === 'loading' && (
          <div className={css.centerState}><div className={css.spinner} /></div>
        )}
        {snapshot.conversationPhase === 'error' && (
          <div className={css.centerState} role="alert">
            <p>{snapshot.conversationError}</p>
            {snapshot.activeConversationId !== undefined && (
              <Button
                variant="outline"
                icon={<IconRefreshOutline16 size={15} />}
                onClick={() => { controller.activate(snapshot.activeConversationId) }}
              >
                重试
              </Button>
            )}
          </div>
        )}
        {conversation !== undefined && conversation.messages.length > 0 && (
          <div className={css.messages}>
            {conversation.messages.map(message => (
              <MessageView
                key={message.id}
                message={message}
                controller={controller}
                actionsDisabled={snapshot.sendPending || snapshot.activeRequestId !== undefined}
                conversationMode={snapshot.conversationMode}
              />
            ))}
            {snapshot.failedRequestId !== undefined && (
              <div className={css.retryRow}>
                <Button
                  size="sm"
                  variant="outline"
                  icon={<IconRefreshOutline16 size={14} />}
                  onClick={() => { void controller.retry() }}
                >
                  重试
                </Button>
              </div>
            )}
          </div>
        )}
      </div>}

      {!isNewConversation && <div className={css.composerBand}>
        {snapshot.conversationError !== undefined && snapshot.conversationPhase !== 'error' && (
          <div className={css.inlineError} role="alert">{snapshot.conversationError}</div>
        )}
        <Composer controller={controller} snapshot={snapshot} textarea={textarea} />
        <p className={css.composerDisclaimer}>内容由 AI 生成，请仔细鉴别</p>
      </div>}

      <Modal
        open={renameOpen}
        title="重命名对话"
        closeLabel="关闭"
        onClose={closeRename}
        footer={(
          <>
            <Button variant="outline" disabled={renamePending} onClick={closeRename}>取消</Button>
            <Button
              variant="primary"
              disabled={renamePending || renameValue.trim() === ''}
              onClick={() => { void submitRename() }}
            >
              重命名
            </Button>
          </>
        )}
      >
        <input
          className={css.renameInput}
          value={renameValue}
          maxLength={200}
          aria-label="对话名称"
          autoFocus
          disabled={renamePending}
          onFocus={event => { event.currentTarget.select() }}
          onChange={event => { setRenameValue(event.target.value); setRenameError(undefined) }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void submitRename()
            }
          }}
        />
        {renameError !== undefined && <div className={css.renameError} role="alert">{renameError}</div>}
      </Modal>

      <Modal
        open={deleteOpen}
        title="删除对话"
        closeLabel="关闭"
        description="这会同时从 DeepSeek 网页账号中删除该对话，且无法撤销。"
        onClose={() => { setDeleteOpen(false) }}
        footer={(
          <>
            <Button variant="ghost" onClick={() => { setDeleteOpen(false) }}>取消</Button>
            <Button
              variant="primary"
              disabled={snapshot.sendPending}
              onClick={() => {
                setDeleteOpen(false)
                void controller.deleteActive()
              }}
            >
              删除
            </Button>
          </>
        )}
      />
    </main>
  )
}
