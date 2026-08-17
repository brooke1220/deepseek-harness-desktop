import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { ChatMessage, ChatSource } from '../../../../src/shared/deepseek-chat'
import {
  Button,
  FishLogo,
  IconAgentPresetOutline16,
  IconBrowseOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconGlobeOutline14,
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
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ChatControllerSnapshot, DesktopChatController } from './chat-controller'
import css from './DeepSeekChat.module.css'

export interface DeepSeekChatInjected {
  controller: DesktopChatController
}

export type DeepSeekChatProps = PropsRuntime<'conversation'> & DeepSeekChatInjected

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
        {running ? '思考中' : '思考过程'}
      </summary>
      <div className={css.reasoningBody}>{message.reasoning}</div>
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

function MessageView({ message }: { message: ChatMessage }) {
  if (message.role === 'user') {
    return (
      <article className={css.userRow}>
        <div className={css.userBubble}>{message.content}</div>
      </article>
    )
  }
  const streaming = message.status === 'streaming'
  return (
    <article className={css.assistantRow}>
      <Reasoning message={message} />
      {message.content !== '' && (
        <MarkdownText
          text={message.content}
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
    </article>
  )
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
  hero?: boolean | undefined
  snapshot: ChatControllerSnapshot
  textarea: RefObject<HTMLTextAreaElement>
}

function Composer({ controller, hero = false, snapshot, textarea }: ComposerProps) {
  return (
    <div className={`${css.composer} ${hero ? css.heroComposer : ''}`}>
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
          {hero && (
            <button
              type="button"
              className={css.attachmentButton}
              aria-label="附件（暂不可用）"
              title="暂不支持附件"
              disabled
            >
              <IconPaperclipOutline16 size={17} />
            </button>
          )}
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
}: Omit<ComposerProps, 'hero'>) {
  return (
    <div className={css.newConversation}>
      <section className={css.newConversationPanel} aria-labelledby="new-conversation-title">
        <h1 id="new-conversation-title" className={css.newConversationTitle}>
          <FishLogo size={31} />
          <span>使用快速模式开始对话</span>
        </h1>
        <div className={css.conversationModes} role="group" aria-label="对话模式">
          <button type="button" className={css.conversationMode} aria-pressed="true">
            <span className={css.quickModeIcon} aria-hidden="true" />
            快速模式
          </button>
          <button
            type="button"
            className={css.conversationMode}
            aria-label="专家模式（暂不可用）"
            title="暂不支持专家模式"
            disabled
          >
            <IconAgentPresetOutline16 size={15} />
            专家模式
          </button>
          <button
            type="button"
            className={css.conversationMode}
            aria-label="识图模式（暂不可用）"
            title="暂不支持识图模式"
            disabled
          >
            <IconBrowseOutline16 size={15} />
            识图模式
          </button>
        </div>
        {snapshot.conversationError !== undefined && (
          <div className={css.heroError} role="alert">{snapshot.conversationError}</div>
        )}
        <Composer controller={controller} snapshot={snapshot} textarea={textarea} hero />
      </section>
    </div>
  )
}

export function DeepSeekChat({ controller }: DeepSeekChatProps) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const scrollRoot = useRef<HTMLDivElement | null>(null)
  const textarea = useRef<HTMLTextAreaElement | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  const conversation = snapshot.conversation

  useEffect(() => {
    setRenaming(false)
    setRenameValue(conversation?.title ?? '')
  }, [snapshot.activeConversationId, conversation?.title])

  useLayoutEffect(() => {
    const input = textarea.current
    if (input === null) return
    input.style.height = '0px'
    input.style.height = `${Math.min(input.scrollHeight, 180)}px`
  }, [snapshot.draft])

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
  const hasRemoteConversation = snapshot.activeConversationId !== undefined
  const isNewConversation = snapshot.conversationPhase === 'ready'
    && (conversation?.messages.length ?? 0) === 0
  const submitRename = (): void => {
    const normalized = renameValue.trim()
    if (normalized === '') return
    void controller.rename(normalized)
    setRenaming(false)
  }

  return (
    <main className={css.root}>
      {!isNewConversation && <header className={css.header}>
        <div className={css.titleArea}>
          {renaming ? (
            <input
              className={css.titleInput}
              value={renameValue}
              autoFocus
              maxLength={200}
              aria-label="对话标题"
              onChange={event => { setRenameValue(event.target.value) }}
              onBlur={submitRename}
              onKeyDown={event => {
                if (event.key === 'Enter') submitRename()
                if (event.key === 'Escape') setRenaming(false)
              }}
            />
          ) : <h1 title={title}>{title}</h1>}
          <div className={css.currentConversationMode}>
            <span className={css.quickModeIcon} aria-hidden="true" />
            <span>快速模式</span>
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
            if (id === 'rename') setRenaming(true)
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
            {conversation.messages.map(message => <MessageView key={message.id} message={message} />)}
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
      </div>}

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
