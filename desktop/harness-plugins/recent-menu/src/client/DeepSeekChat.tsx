import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type {
  ChatMessage,
  ChatSource,
  ConversationMode,
} from '../../../../src/shared/deepseek-chat'
import {
  Button,
  FishLogo,
  IconAgentPresetOutline16,
  IconBrowseOutline16,
  IconCheckOutline16,
  IconChevronDownOutline14,
  IconCopyOutline16,
  IconDislikeFill16,
  IconDislikeOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconGlobeOutline14,
  IconLikeFill16,
  IconLikeOutline16,
  IconPaperclipOutline16,
  IconRefreshOutline16,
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
import { errorMessage, type ChatControllerSnapshot, type DesktopChatController } from './chat-controller'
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
  { id: 'expert', label: '专家模式', available: false },
  { id: 'vision', label: '识图模式', available: false },
] as const satisfies readonly ConversationModeDefinition[]

const DISLIKE_REASONS = ['有害/不安全', '虚假信息', '没有帮助', '其他'] as const
type DislikeReason = typeof DISLIKE_REASONS[number]

function conversationModeDefinition(mode: ConversationMode): ConversationModeDefinition {
  return CONVERSATION_MODES.find(candidate => candidate.id === mode) ?? CONVERSATION_MODES[0]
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
  if (mode === 'expert') return <IconAgentPresetOutline16 size={size} />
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

function Sources({ sources }: { sources: ChatSource[] }) {
  return (
    <section className={css.sources} aria-label="参考来源">
      <h3>参考来源</h3>
      <div className={css.sourceList}>
        {sources.map((source, index) => {
          const href = safeSourceUrl(source)
          const content = (
            <>
              <span>{source.title}</span>
              {source.snippet !== undefined && <small>{source.snippet}</small>}
            </>
          )
          return href === undefined
            ? <div key={`${source.title}-${index}`} className={css.source}>{content}</div>
            : <a key={`${href}-${index}`} className={css.source} href={href} target="_blank" rel="noreferrer">{content}</a>
        })}
      </div>
    </section>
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

function UserMessageView({
  message,
  controller,
  actionsDisabled,
}: {
  message: ChatMessage
  controller: DesktopChatController
  actionsDisabled: boolean
}) {
  const { copied, copy } = useCopyAction()
  const [editing, setEditing] = useState(false)
  const [editValue, setEditValue] = useState(message.content)
  const [editPending, setEditPending] = useState(false)

  const submit = async (): Promise<void> => {
    const normalized = editValue.trim()
    if (normalized === '' || editPending) return
    setEditPending(true)
    try {
      await controller.editMessage(message.id, normalized)
      setEditing(false)
    } catch {
      setEditPending(false)
    }
  }

  return (
    <article className={css.userRow}>
      {editing ? (
        <div className={css.userEditor}>
          <textarea
            autoFocus
            value={editValue}
            disabled={editPending}
            aria-label="编辑消息"
            onChange={event => { setEditValue(event.target.value) }}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              void submit()
            }}
          />
          <div className={css.userEditorActions}>
            <Tooltip label="文件功能即将支持" side="bottom" delayMs={500}>
              <button
                type="button"
                className={css.userEditorAttachment}
                aria-label="添加文件"
                disabled
              >
                <IconPaperclipOutline16 size={18} />
              </button>
            </Tooltip>
            <Button
              variant="outline"
              className={css.userEditorCancel!}
              disabled={editPending}
              onClick={() => { setEditing(false); setEditValue(message.content) }}
            >
              取消
            </Button>
            <Button
              variant="primary"
              className={css.userEditorSend!}
              disabled={editPending || editValue.trim() === ''}
              onClick={() => { void submit() }}
            >
              发送
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className={css.userBubble}>{message.content}</div>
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
              onClick={() => { setEditValue(message.content); setEditing(true) }}
            >
              <IconEditOutline16 size={16} />
            </ActionButton>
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
  const [rating, setRating] = useState<'like' | 'dislike' | undefined>()
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [feedbackReason, setFeedbackReason] = useState<DislikeReason | undefined>()
  const [feedbackNote, setFeedbackNote] = useState('')
  const streaming = message.status === 'streaming'
  const content = stripDeepSeekCitationMarkers(message.content)
  const closeFeedback = (): void => { setFeedbackOpen(false) }
  const toggleDislike = (): void => {
    if (rating === 'dislike') {
      setRating(undefined)
      return
    }
    setFeedbackOpen(true)
  }
  const submitFeedback = (): void => {
    setRating('dislike')
    setFeedbackOpen(false)
  }
  return (
    <>
      <article className={css.assistantRow}>
        <Reasoning message={message} />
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
        {message.sources !== undefined && message.sources.length > 0 && <Sources sources={message.sources} />}
        {message.status === 'stopped' && <div className={css.messageStatus}>已停止生成</div>}
        {message.status === 'error' && <div className={css.messageError}>{message.error ?? '生成失败'}</div>}
        {!streaming && content !== '' && (
          <div className={`${css.messageActions} ${css.assistantMessageActions}`}>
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
              label={rating === 'like' ? '取消喜欢' : '喜欢'}
              pressed={rating === 'like'}
              disabled={actionsDisabled}
              onClick={() => { setRating(current => current === 'like' ? undefined : 'like') }}
            >
              {rating === 'like' ? <IconLikeFill16 size={16} /> : <IconLikeOutline16 size={16} />}
            </ActionButton>
            <ActionButton
              label={rating === 'dislike' ? '取消不喜欢' : '不喜欢'}
              pressed={rating === 'dislike'}
              disabled={actionsDisabled}
              onClick={toggleDislike}
            >
              {rating === 'dislike'
                ? <IconDislikeFill16 size={16} />
                : <IconDislikeOutline16 size={16} />}
            </ActionButton>
          </div>
        )}
      </article>
      <Modal
        open={feedbackOpen}
        title="反馈"
        closeLabel="关闭反馈"
        className={css.feedbackDialog!}
        headless
        onClose={closeFeedback}
      >
        <div className={css.feedbackContent}>
          <h2 className={css.feedbackTitle}>反馈</h2>
          <div className={css.feedbackReasons} role="group" aria-label="不喜欢的原因">
            {DISLIKE_REASONS.map(reason => (
              <button
                key={reason}
                type="button"
                className={css.feedbackReason}
                aria-pressed={feedbackReason === reason}
                onClick={() => {
                  setFeedbackReason(current => current === reason ? undefined : reason)
                }}
              >
                {reason}
              </button>
            ))}
          </div>
          <textarea
            autoFocus
            className={css.feedbackTextarea}
            aria-label="反馈说明"
            placeholder="我们想知道你对此回答不满意的原因，你认为更好的回答是什么？"
            value={feedbackNote}
            maxLength={2000}
            onChange={event => { setFeedbackNote(event.target.value) }}
          />
          <div className={css.feedbackFooter}>
            <Button variant="outline" onClick={closeFeedback}>取消</Button>
            <Button variant="primary" onClick={submitFeedback}>提交</Button>
          </div>
        </div>
      </Modal>
    </>
  )
}

function MessageView({
  message,
  controller,
  actionsDisabled,
}: {
  message: ChatMessage
  controller: DesktopChatController
  actionsDisabled: boolean
}) {
  return message.role === 'user'
    ? <UserMessageView message={message} controller={controller} actionsDisabled={actionsDisabled} />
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
  return (
    <div className={css.composer}>
      <textarea
        ref={textarea}
        rows={1}
        value={snapshot.draft}
        disabled={snapshot.sendPending}
        placeholder="给 DeepSeek 发送消息"
        aria-label="消息"
        onChange={event => { controller.setDraft(event.target.value) }}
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
        </div>
        <div className={css.trailingActions}>
          <button
            type="button"
            className={css.attachmentButton}
            aria-label="附件（暂不可用）"
            title="暂不支持附件"
            disabled
          >
            <IconPaperclipOutline16 size={17} />
          </button>
          {snapshot.activeRequestId === undefined ? (
            <Tooltip label="发送" side="top" delayMs={400}>
              <button
                type="button"
                className={css.sendButton}
                aria-label="发送"
                disabled={snapshot.sendPending
                  || snapshot.draft.trim() === ''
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
