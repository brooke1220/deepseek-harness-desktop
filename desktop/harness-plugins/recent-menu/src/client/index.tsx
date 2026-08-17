import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ClientContext, SessionId, SessionSummary } from '@deepseek-ai/dsh-client-runtime/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Pull the sidebar SlotMap declarations into this external plugin's type graph.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './RecentMenu.module.css'

const COLLAPSED_LIMIT = 5
const WORKSPACE_LABELS = new Set(['工作区', 'Workspaces'])
const SESSION_TREE_LABELS = new Set(['会话', 'Sessions'])

interface RecentMenuInjected {
  open: (sessionId: SessionId) => void
}

type RecentMenuProps = PropsRuntime<'sidebar.footer.action'> & RecentMenuInjected

/** Find the grouped Workspace tree without depending on Harness CSS-module names. */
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

/** Follow the React-owned tree as grouped/search/rail views replace it. */
function useWorkspaceTree(enabled: boolean): HTMLElement | null {
  const [target, setTarget] = useState<HTMLElement | null>(() => enabled ? findWorkspaceTree() : null)

  useEffect(() => {
    if (!enabled) {
      setTarget(null)
      return
    }

    let frameRequest = 0
    const reconcile = (): void => {
      frameRequest = 0
      setTarget(findWorkspaceTree())
    }
    const schedule = (): void => {
      if (frameRequest !== 0) return
      frameRequest = window.requestAnimationFrame(reconcile)
    }
    const observer = new MutationObserver(schedule)
    observer.observe(document.documentElement, { childList: true, subtree: true })
    schedule()

    return () => {
      observer.disconnect()
      if (frameRequest !== 0) window.cancelAnimationFrame(frameRequest)
    }
  }, [enabled])

  return enabled ? target : null
}

/** Desktop recent-session surface rendered through a portal into the grouped tree. */
function RecentMenu({ wide, useSessions, useWorkspaces, open }: RecentMenuProps) {
  const sessions = useSessions(state => state)
  const archivedSessionIds = useWorkspaces(state => state.archivedSessionIds)
  const archived = useMemo(() => new Set(archivedSessionIds), [archivedSessionIds])
  const items = useMemo(() => sessions.ids
    .map(id => sessions.byId[id])
    .filter((item): item is SessionSummary => (
      item !== undefined && !item.blank && item.origin !== 'subagent' && !archived.has(item.id)
    ))
    .sort((left, right) => right.updatedAt - left.updatedAt), [archived, sessions])
  const [expanded, setExpanded] = useState(false)
  const target = useWorkspaceTree(wide)

  if (target === null || items.length === 0) return null
  const remainingCount = Math.max(0, items.length - COLLAPSED_LIMIT)
  const visibleItems = expanded ? items : items.slice(0, COLLAPSED_LIMIT)

  return createPortal((
    <section className={css.menu} aria-labelledby="deepseek-desktop-recent-title">
      <h2 id="deepseek-desktop-recent-title" className={css.title}>最近</h2>
      <div className={css.list}>
        {visibleItems.map(item => (
          <button
            key={item.id}
            type="button"
            className={css.item}
            title={item.displayTitle}
            aria-current={sessions.current === item.id ? 'page' : undefined}
            onClick={() => { open(item.id) }}
          >
            {item.displayTitle}
          </button>
        ))}
      </div>
      {remainingCount > 0 && (
        <button
          type="button"
          className={css.overflow}
          aria-expanded={expanded}
          onClick={() => { setExpanded(value => !value) }}
        >
          {expanded ? '收起' : `展开其余 ${remainingCount} 个会话`}
        </button>
      )}
    </section>
  ), target)
}

/** Required client services. */
export const inject = ['slots', 'sessions']

/** Register a renderless footer contribution whose React output portals into the Workspace tree. */
export function apply(ctx: ClientContext): void {
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'desktop-recent-menu',
    order: -100,
    inject: (): RecentMenuInjected => ({
      open: sessionId => { ctx.sessions.open(sessionId) },
    }),
  }, RecentMenu))
}
