import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import {
  IconCloseFill14, IconNewChatOutline16, IconSearchOutline16, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { DesktopChatController } from './chat-controller'
import { DeepSeekChat, type DeepSeekChatInjected } from './DeepSeekChat'
import { observePortalHost } from './portal-host'
import css from './RecentMenu.module.css'

const COLLAPSED_LIMIT = 5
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

function RecentMenu({ wide, controller }: RecentMenuProps) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [expanded, setExpanded] = useState(false)
  const [query, setQuery] = useState('')
  const [searchExpanded, setSearchExpanded] = useState(false)
  const searchRoot = useRef<HTMLDivElement | null>(null)
  const searchInput = useRef<HTMLInputElement | null>(null)
  const target = useWorkspacePortalHost(wide)
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const filteredItems = useMemo(() => normalizedQuery === ''
    ? snapshot.conversations
    : snapshot.conversations.filter(item => item.title.toLocaleLowerCase().includes(normalizedQuery)),
  [normalizedQuery, snapshot.conversations])

  useEffect(() => {
    if (searchExpanded) searchInput.current?.focus({ preventScroll: true })
  }, [searchExpanded])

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
  const remainingCount = Math.max(0, filteredItems.length - COLLAPSED_LIMIT)
  const visibleItems = expanded ? filteredItems : filteredItems.slice(0, COLLAPSED_LIMIT)
  const closeSearch = (): void => {
    setQuery('')
    setSearchExpanded(false)
  }

  return createPortal((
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
      <div className={css.list}>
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
          <button
            key={item.id}
            type="button"
            className={css.item}
            title={item.title}
            aria-current={snapshot.mode === 'chat' && snapshot.activeConversationId === item.id ? 'page' : undefined}
            onClick={() => { controller.activate(item.id) }}
          >
            {item.title}
          </button>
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
