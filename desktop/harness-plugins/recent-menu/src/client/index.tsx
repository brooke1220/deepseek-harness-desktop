import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConversationSummary } from '../../../../src/shared/deepseek-chat'
import {
  Button,
  IconCloseFill14,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconNewChatOutline16,
  IconSearchOutline16,
  IconSettingsOutline16,
  IconTrashOutline16,
  Menu,
  Modal,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { DesktopChatController, errorMessage } from './chat-controller'
import { DeepSeekChat, type DeepSeekChatInjected } from './DeepSeekChat'
import { observePortalHost } from './portal-host'
import { formatConversationTime } from './recent-menu-time'
import css from './RecentMenu.module.css'

const COLLAPSED_LIMIT = 5
const CONVERSATION_CARD_DELAY_MS = 450
const CONVERSATION_CARD_WIDTH = 244
const CONVERSATION_CARD_GAP = 8
const CONVERSATION_CARD_EDGE = 12
const WORKSPACE_LABELS = new Set(['工作区', 'Workspaces'])
const SESSION_TREE_LABELS = new Set(['会话', 'Sessions'])

interface RecentMenuInjected {
  controller: DesktopChatController
}

type RecentMenuProps = PropsRuntime<'sidebar.footer.action'> & RecentMenuInjected

function findWorkspaceTree(): HTMLElement | null {
  const overlay = document.querySelector<HTMLElement>('[data-shell-overlay]')
  const sidebar = overlay?.parentElement?.firstElementChild
  if (!(sidebar instanceof HTMLElement)) return null

  const workspaceLabel = Array.from(sidebar.querySelectorAll('span')).find(candidate => (
    WORKSPACE_LABELS.has(candidate.textContent?.trim() ?? '')
  ))
  const workspaceRoot = workspaceLabel?.parentElement?.parentElement
  if (!(workspaceRoot instanceof HTMLElement)) return null

  return Array.from(workspaceRoot.querySelectorAll<HTMLElement>('[role="tree"]')).find(candidate => (
    SESSION_TREE_LABELS.has(candidate.getAttribute('aria-label') ?? '')
  )) ?? null
}

function useWorkspacePortalHost(enabled: boolean): HTMLElement | null {
  const [host] = useState(() => {
    const element = document.createElement('div')
    if (css.portalHost !== undefined) element.className = css.portalHost
    element.dataset.desktopRecentMenuHost = ''
    return element
  })
  const [target, setTarget] = useState<HTMLElement | null>(null)

  useEffect(() => {
    if (!enabled) {
      host.remove()
      setTarget(null)
      return
    }

    return observePortalHost({
      document,
      host,
      findTarget: findWorkspaceTree,
      onTargetChange: setTarget,
    })
  }, [enabled, host])

  return enabled ? target : null
}

function RecentConversationRow({
  active,
  item,
  now,
  pending,
  onDelete,
  onOpen,
  onRename,
}: {
  active: boolean
  item: ConversationSummary
  now: number
  pending: boolean
  onDelete: (item: ConversationSummary) => void
  onOpen: (id: string) => void
  onRename: (item: ConversationSummary) => void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [hoverCardPosition, setHoverCardPosition] = useState<{ left: number; top: number } | null>(null)
  const row = useRef<HTMLDivElement | null>(null)
  const hoverCard = useRef<HTMLDivElement | null>(null)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const relativeTime = formatConversationTime(item.updatedAt, now)
  const hoverTime = relativeTime === '刚刚' ? relativeTime : `${relativeTime}前`

  const cancelHoverTimer = (): void => {
    if (hoverTimer.current === null) return
    clearTimeout(hoverTimer.current)
    hoverTimer.current = null
  }
  const hideHoverCard = (): void => {
    cancelHoverTimer()
    setHoverCardPosition(null)
  }
  const showHoverCard = (delayMs: number): void => {
    cancelHoverTimer()
    const show = (): void => {
      hoverTimer.current = null
      const bounds = row.current?.getBoundingClientRect()
      if (bounds === undefined || menuOpen) return
      const fitsRight = bounds.right + CONVERSATION_CARD_GAP + CONVERSATION_CARD_WIDTH
        <= window.innerWidth - CONVERSATION_CARD_EDGE
      const left = fitsRight
        ? bounds.right + CONVERSATION_CARD_GAP
        : Math.max(
            CONVERSATION_CARD_EDGE,
            bounds.left - CONVERSATION_CARD_GAP - CONVERSATION_CARD_WIDTH,
          )
      setHoverCardPosition({ left, top: Math.max(CONVERSATION_CARD_EDGE, bounds.top - 1) })
    }
    if (delayMs === 0) show()
    else hoverTimer.current = setTimeout(show, delayMs)
  }

  useEffect(() => () => { cancelHoverTimer() }, [])
  useEffect(() => {
    if (!menuOpen) return
    cancelHoverTimer()
    setHoverCardPosition(null)
  }, [menuOpen])
  useLayoutEffect(() => {
    const card = hoverCard.current
    if (card === null || hoverCardPosition === null) return
    const bounds = card.getBoundingClientRect()
    const overflow = bounds.bottom - (window.innerHeight - CONVERSATION_CARD_EDGE)
    if (overflow <= 0) return
    setHoverCardPosition(position => position === null
      ? null
      : { ...position, top: Math.max(CONVERSATION_CARD_EDGE, position.top - overflow) })
  }, [hoverCardPosition])

  return (
    <>
      <div
        ref={row}
        className={`${css.item} ${menuOpen ? css.itemMenuOpen : ''}`}
        data-conversation-id={item.id}
        onMouseEnter={() => { showHoverCard(CONVERSATION_CARD_DELAY_MS) }}
        onMouseLeave={hideHoverCard}
        onFocusCapture={() => { showHoverCard(0) }}
        onBlurCapture={event => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
          hideHoverCard()
        }}
      >
        <button
          type="button"
          className={css.itemOpen}
          aria-current={active ? 'page' : undefined}
          onClick={() => { hideHoverCard(); onOpen(item.id) }}
        >
          <span className={css.itemTitle}>{item.title}</span>
          <span className={css.itemTime}>
            {relativeTime}
          </span>
        </button>
        <span className={css.itemActions}>
          <Menu
            open={menuOpen}
            portal
            closeOnPointerLeave
            items={[
              { id: 'rename', label: '重命名', icon: <IconEditOutline16 size={16} />, disabled: pending },
              { id: 'delete', label: '删除对话', icon: <IconTrashOutline16 size={16} />, disabled: pending },
            ]}
            onClose={() => { setMenuOpen(false) }}
            onSelect={id => {
              setMenuOpen(false)
              if (id === 'rename') onRename(item)
              if (id === 'delete') onDelete(item)
            }}
            anchor={(
              <button
                type="button"
                className={css.itemActionButton}
                aria-label={`对话“${item.title}”的操作`}
                aria-expanded={menuOpen}
                onClick={event => {
                  event.stopPropagation()
                  hideHoverCard()
                  setMenuOpen(value => !value)
                }}
              >
                <IconEllipsisOutline16 size={16} />
              </button>
            )}
          />
        </span>
      </div>
      {hoverCardPosition !== null && !menuOpen && createPortal((
        <div
          ref={hoverCard}
          className={css.conversationHoverCard}
          style={hoverCardPosition}
          role="tooltip"
        >
          <div className={css.conversationHoverTitle}>{item.title}</div>
          <div className={css.conversationHoverTime}>{hoverTime}</div>
        </div>
      ), document.body)}
    </>
  )
}

function RecentMenu({ wide, controller }: RecentMenuProps) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [expanded, setExpanded] = useState(false)
  const [query, setQuery] = useState('')
  const [searchExpanded, setSearchExpanded] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [renameTarget, setRenameTarget] = useState<ConversationSummary | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renamePending, setRenamePending] = useState(false)
  const [renameError, setRenameError] = useState<string | undefined>()
  const [deleteTarget, setDeleteTarget] = useState<ConversationSummary | null>(null)
  const [deletePending, setDeletePending] = useState(false)
  const [deleteError, setDeleteError] = useState<string | undefined>()
  const list = useRef<HTMLDivElement | null>(null)
  const rowPositions = useRef(new Map<string, number>())
  const previousFirstConversation = useRef<string | undefined>()
  const searchRoot = useRef<HTMLDivElement | null>(null)
  const searchInput = useRef<HTMLInputElement | null>(null)
  const target = useWorkspacePortalHost(wide)
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const filteredItems = useMemo(() => normalizedQuery === ''
    ? snapshot.conversations
    : snapshot.conversations.filter(item => item.title.toLocaleLowerCase().includes(normalizedQuery)),
  [normalizedQuery, snapshot.conversations])
  const remainingCount = Math.max(0, filteredItems.length - COLLAPSED_LIMIT)
  const visibleItems = useMemo(() => (
    expanded ? filteredItems : filteredItems.slice(0, COLLAPSED_LIMIT)
  ), [expanded, filteredItems])
  const firstVisibleConversation = visibleItems[0]

  useEffect(() => {
    if (searchExpanded) searchInput.current?.focus({ preventScroll: true })
  }, [searchExpanded])

  useEffect(() => {
    const timer = window.setInterval(() => { setNow(Date.now()) }, 60_000)
    return () => { window.clearInterval(timer) }
  }, [])

  useLayoutEffect(() => {
    const root = list.current
    if (root === null) return
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-conversation-id]'))
    for (const row of rows) row.getAnimations().forEach(animation => { animation.cancel() })
    const nextPositions = new Map<string, number>()
    const rootTop = root.getBoundingClientRect().top
    for (const row of rows) {
      const conversationId = row.dataset.conversationId
      if (conversationId !== undefined) {
        nextPositions.set(conversationId, row.getBoundingClientRect().top - rootTop)
      }
    }
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const key = firstVisibleConversation === undefined
      ? undefined
      : `${firstVisibleConversation.id}:${firstVisibleConversation.updatedAt}:${firstVisibleConversation.title}`
    const previousKey = previousFirstConversation.current
    previousFirstConversation.current = key
    const firstConversationChanged = key !== undefined && previousKey !== undefined && previousKey !== key
    if (firstConversationChanged) {
      root.firstElementChild?.scrollIntoView({
        behavior: reduceMotion ? 'auto' : 'smooth',
        block: 'nearest',
      })
    }

    const previousPositions = rowPositions.current
    if (!reduceMotion && previousPositions.size > 0) {
      const previousBottom = Math.max(...previousPositions.values())
      const removedVisibleRow = Array.from(previousPositions.keys()).some(id => !nextPositions.has(id))
      for (const row of rows) {
        const conversationId = row.dataset.conversationId
        const previousTop = conversationId === undefined
          ? undefined
          : previousPositions.get(conversationId)
        const currentTop = conversationId === undefined
          ? undefined
          : nextPositions.get(conversationId)
        if (currentTop === undefined) continue
        const entersAtTop = previousTop === undefined
          && currentTop < 0.5
          && firstConversationChanged
          && removedVisibleRow
        if (previousTop === undefined && !entersAtTop) continue
        const offset = entersAtTop
          ? previousBottom + row.getBoundingClientRect().height - currentTop
          : (previousTop as number) - currentTop
        if (Math.abs(offset) < 0.5) continue
        row.animate(
          [{ transform: `translateY(${offset}px)` }, { transform: 'translateY(0)' }],
          { duration: 260, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
        )
      }
    }
    rowPositions.current = nextPositions
  }, [firstVisibleConversation, target, visibleItems])

  useEffect(() => {
    if (!searchExpanded) return
    const collapseEmptySearch = (event: MouseEvent): void => {
      if (!(event.target instanceof Node) || searchRoot.current?.contains(event.target) === true) return
      if (normalizedQuery === '') setSearchExpanded(false)
    }
    document.addEventListener('click', collapseEmptySearch)
    return () => { document.removeEventListener('click', collapseEmptySearch) }
  }, [normalizedQuery, searchExpanded])

  if (target === null) return null
  const closeSearch = (): void => {
    setQuery('')
    setSearchExpanded(false)
  }
  const openRename = (item: ConversationSummary): void => {
    setRenameTarget(item)
    setRenameValue(item.title)
    setRenameError(undefined)
  }
  const closeRename = (): void => {
    if (renamePending) return
    setRenameTarget(null)
    setRenameError(undefined)
  }
  const confirmRename = async (): Promise<void> => {
    const targetItem = renameTarget
    const normalized = renameValue.trim()
    if (targetItem === null || normalized === '' || renamePending) return
    setRenamePending(true)
    setRenameError(undefined)
    try {
      await controller.renameConversation(targetItem.id, normalized)
      setRenameTarget(null)
    } catch (error) {
      setRenameError(errorMessage(error))
    } finally {
      setRenamePending(false)
    }
  }
  const openDelete = (item: ConversationSummary): void => {
    setDeleteTarget(item)
    setDeleteError(undefined)
  }
  const closeDelete = (): void => {
    if (deletePending) return
    setDeleteTarget(null)
    setDeleteError(undefined)
  }
  const confirmDelete = async (): Promise<void> => {
    const targetItem = deleteTarget
    if (targetItem === null || deletePending) return
    setDeletePending(true)
    setDeleteError(undefined)
    try {
      await controller.deleteConversation(targetItem.id)
      setDeleteTarget(null)
    } catch (error) {
      setDeleteError(errorMessage(error))
    } finally {
      setDeletePending(false)
    }
  }

  return createPortal((
    <>
      <section className={css.menu} aria-labelledby="deepseek-desktop-recent-title">
      <div className={css.sectionHeader}>
        <h2
          id="deepseek-desktop-recent-title"
          className={`${css.title} ${searchExpanded ? css.titleHidden : ''}`}
        >
          最近
        </h2>
        <div className={`${css.searchSlot} ${searchExpanded ? css.searchSlotExpanded : ''}`}>
          <div
            ref={searchRoot}
            className={`${css.search} ${searchExpanded ? css.searchExpanded : ''}`}
            onClick={() => {
              setSearchExpanded(true)
              searchInput.current?.focus()
            }}
          >
            <Tooltip label="搜索最近对话" side="bottom" delayMs={500} disabled={searchExpanded}>
              <button
                type="button"
                className={css.searchButton}
                aria-label="搜索最近对话"
                aria-expanded={searchExpanded}
                onClick={() => { setSearchExpanded(true) }}
              >
                <IconSearchOutline16 size={searchExpanded ? 11 : 14} />
              </button>
            </Tooltip>
            <input
              ref={searchInput}
              className={css.searchInput}
              type="search"
              placeholder="搜索最近对话…"
              value={query}
              tabIndex={searchExpanded ? 0 : -1}
              onChange={event => { setQuery(event.target.value) }}
              onKeyDown={event => { if (event.key === 'Escape') closeSearch() }}
            />
            {searchExpanded && (
              <button
                type="button"
                className={css.clearButton}
                aria-label="清除搜索"
                onClick={event => {
                  event.stopPropagation()
                  closeSearch()
                }}
              >
                <IconCloseFill14 />
              </button>
            )}
          </div>
        </div>
        <div className={`${css.headerActions} ${searchExpanded ? css.headerActionsHidden : ''}`}>
          <Tooltip label="本地 API 设置" side="bottom" delayMs={500}>
            <button
              type="button"
              className={css.iconButton}
              aria-label="打开本地 API 设置"
              onClick={() => { void window.desktop.gateway.openSettings() }}
            >
              <IconSettingsOutline16 size={16} />
            </button>
          </Tooltip>
          <Tooltip label="新建纯对话" side="bottom" delayMs={500}>
            <button
              type="button"
              className={css.iconButton}
              aria-label="新建纯对话"
              onClick={() => { controller.startDraft() }}
            >
              <IconNewChatOutline16 size={16} />
            </button>
          </Tooltip>
        </div>
      </div>
      <div ref={list} className={css.list}>
        {snapshot.auth.state === 'checking' && <div className={css.empty}>正在同步…</div>}
        {snapshot.auth.state === 'signed-out' && (
          <button type="button" className={css.accountAction} onClick={() => { void controller.openLogin() }}>
            登录 DeepSeek
          </button>
        )}
        {snapshot.auth.state === 'incompatible' && <div className={css.empty}>需要更新应用</div>}
        {snapshot.auth.state === 'signed-in' && snapshot.listPhase === 'pending' && <div className={css.empty}>正在同步…</div>}
        {snapshot.auth.state === 'signed-in' && snapshot.listPhase === 'error' && (
          <button type="button" className={css.accountAction} onClick={() => { void controller.refreshConversations() }}>
            重新加载
          </button>
        )}
        {snapshot.auth.state === 'signed-in' && snapshot.listPhase === 'ready' && visibleItems.map(item => (
          <RecentConversationRow
            key={item.id}
            active={snapshot.mode === 'chat' && snapshot.activeConversationId === item.id}
            item={item}
            now={now}
            pending={snapshot.activeConversationId === item.id && snapshot.sendPending}
            onDelete={openDelete}
            onOpen={id => { controller.activate(id) }}
            onRename={openRename}
          />
        ))}
        {snapshot.auth.state === 'signed-in'
          && snapshot.listPhase === 'ready'
          && normalizedQuery !== ''
          && visibleItems.length === 0
          && <div className={css.empty}>没有匹配的最近对话</div>}
        {snapshot.auth.state === 'signed-in'
          && snapshot.listPhase === 'ready'
          && normalizedQuery === ''
          && snapshot.conversations.length === 0
          && <div className={css.empty}>暂无对话</div>}
      </div>
      {remainingCount > 0 && (
        <button
          type="button"
          className={css.overflow}
          aria-expanded={expanded}
          onClick={() => { setExpanded(value => !value) }}
        >
          {expanded ? '收起' : `展开其余 ${remainingCount} 个对话`}
        </button>
      )}
      {expanded && snapshot.nextCursor !== undefined && (
        <button type="button" className={css.overflow} onClick={() => { void controller.refreshConversations(false) }}>
          加载更多
        </button>
      )}
      </section>
      <Modal
        open={renameTarget !== null}
        title="重命名对话"
        closeLabel="关闭"
        onClose={closeRename}
        footer={(
          <>
            <Button variant="outline" disabled={renamePending} onClick={closeRename}>取消</Button>
            <Button
              variant="primary"
              disabled={renamePending || renameValue.trim() === ''}
              onClick={() => { void confirmRename() }}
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
              void confirmRename()
            }
          }}
        />
        {renameError !== undefined && <div className={css.mutationError} role="alert">{renameError}</div>}
      </Modal>
      <Modal
        open={deleteTarget !== null}
        title="删除对话"
        closeLabel="关闭"
        {...deleteTarget === null
          ? {}
          : { description: `确定删除“${deleteTarget.title}”吗？该对话也会从 DeepSeek 网页账号中删除，且无法撤销。` }}
        onClose={closeDelete}
        footer={(
          <>
            <Button variant="outline" disabled={deletePending} onClick={closeDelete}>取消</Button>
            <Button
              variant="outline"
              disabled={deletePending}
              onClick={() => { void confirmDelete() }}
            >
              删除对话
            </Button>
          </>
        )}
      >
        {deleteError !== undefined && <div className={css.mutationError} role="alert">{deleteError}</div>}
      </Modal>
    </>
  ), target)
}

export const inject = ['slots', 'sessions']

export function apply(ctx: ClientContext): void {
  const controller = new DesktopChatController(window.desktop.chat, () => { ctx.sessions.clear() })
  controller.initialize()
  ctx.effect(() => () => { controller.dispose() }, 'desktop chat controller')

  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'desktop-recent-menu',
    order: -100,
    inject: (): RecentMenuInjected => ({ controller }),
  }, RecentMenu))

  ctx.slots.inject('conversation', () => {
    let disposeConversation: (() => void) | undefined
    const reconcile = (): void => {
      const active = controller.getSnapshot().mode === 'chat'
      if (active && disposeConversation === undefined) {
        disposeConversation = ctx.slots.register({
          name: 'conversation',
          priority: -100,
          inject: (): DeepSeekChatInjected => ({ controller }),
        }, DeepSeekChat)
      } else if (!active && disposeConversation !== undefined) {
        disposeConversation()
        disposeConversation = undefined
      }
    }
    const unsubscribe = controller.subscribe(reconcile)
    reconcile()
    return () => {
      unsubscribe()
      disposeConversation?.()
    }
  })

  ctx.effect(() => ctx.sessions.list.subscribe(() => {
    if (controller.getSnapshot().mode === 'chat'
      && ctx.sessions.list.getSnapshot().current !== undefined) {
      controller.deactivate()
    }
  }), 'desktop chat project navigation')
}
