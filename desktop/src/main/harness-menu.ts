/** Static recent-conversation examples shown by the Electron-owned sidebar injection. */
const RECENT_CONVERSATIONS = [
  { id: 'redis-dbngin-start', title: '查一下 为什么redis一直启动不了 DBngin软件' },
  { id: 'disk-space-error', title: 'Fix insufficient disk space error' },
  { id: 'dbngin-redis-failure', title: '排查 DBngin Redis 启动失败' },
  { id: 'chatgpt-plus-limit', title: 'ChatGPT Plus 限额多少' },
  { id: 'gpt-team-limit', title: 'gpt team 额度多少' },
  { id: 'codex-20x-limit', title: 'codex 20x 大概多少美刀的额度' },
  { id: 'used-computer-price', title: '查询整机闲鱼二手价格' },
  { id: 'rpm-meaning', title: '解释 50rpm 含义' },
  { id: 'computer-hardware', title: 'CPU: AMD Ryzen 5 5600 6-Core Processor 六核 主板：华硕 PRIME' },
  { id: 'git-remote', title: 'git 仓库里面如何切换仓库地址' },
  { id: 'disk-cleanup', title: '分析磁盘并清理空间' },
  { id: 'country-identification', title: '这是哪个国家' },
  { id: 'docker-build', title: 'pengboting@pengbotingdeMac-mini be_work_ai % docker build' },
] as const

/** Recent rows visible before the menu offers the native-style overflow control. */
const RECENT_COLLAPSED_LIMIT = 5

/**
 * Browser-world bootstrap mounted by Electron after the embedded Harness page
 * becomes ready. It keeps one static menu after the Workspace tree while React
 * replaces that tree, and leaves the menu absent in rail, flat, and search views.
 */
export const HARNESS_RECENT_MENU_SCRIPT = String.raw`
(() => {
  const controllerKey = '__deepseekDesktopRecentMenuController'
  const previous = window[controllerKey]
  if (previous && typeof previous.dispose === 'function') previous.dispose()

  const items = ${JSON.stringify(RECENT_CONVERSATIONS)}
  const collapsedLimit = ${RECENT_COLLAPSED_LIMIT}
  const workspaceLabels = new Set(['工作区', 'Workspaces'])
  const sessionTreeLabels = new Set(['会话', 'Sessions'])

  const menu = document.createElement('section')
  menu.id = 'deepseek-desktop-recent-menu'
  menu.setAttribute('aria-labelledby', 'deepseek-desktop-recent-title')

  const heading = document.createElement('h2')
  heading.id = 'deepseek-desktop-recent-title'
  heading.textContent = '最近'
  menu.append(heading)

  const list = document.createElement('div')
  list.id = 'deepseek-desktop-recent-list'
  list.className = 'deepseek-desktop-recent-list'
  menu.append(list)

  const recentButtons = []
  for (const item of items) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'deepseek-desktop-recent-item'
    button.dataset.recentId = item.id
    button.title = item.title
    button.textContent = item.title
    button.addEventListener('click', () => {
      for (const candidate of list.querySelectorAll('[aria-current="true"]')) {
        candidate.removeAttribute('aria-current')
      }
      button.setAttribute('aria-current', 'true')
      window.dispatchEvent(new CustomEvent('deepseek-desktop:recent-select', {
        detail: { id: item.id, title: item.title },
      }))
    })
    recentButtons.push(button)
    list.append(button)
  }

  const remainingCount = Math.max(0, items.length - collapsedLimit)
  if (remainingCount > 0) {
    let expanded = false
    const overflowButton = document.createElement('button')
    overflowButton.type = 'button'
    overflowButton.className = 'deepseek-desktop-recent-overflow'
    overflowButton.setAttribute('aria-controls', list.id)
    const renderExpansion = () => {
      recentButtons.forEach((button, index) => {
        button.hidden = !expanded && index >= collapsedLimit
      })
      overflowButton.setAttribute('aria-expanded', String(expanded))
      overflowButton.textContent = expanded ? '收起' : '展开其余 ' + remainingCount + ' 个会话'
    }
    overflowButton.addEventListener('click', () => {
      expanded = !expanded
      renderExpansion()
    })
    menu.append(overflowButton)
    renderExpansion()
  }

  const findWorkspaceTree = () => {
    const overlay = document.querySelector('[data-shell-overlay]')
    const frame = overlay && overlay.parentElement
    const sidebar = frame && frame.firstElementChild
    if (!sidebar) return null

    const workspaceLabel = Array.from(sidebar.querySelectorAll('span')).find((candidate) => (
      workspaceLabels.has((candidate.textContent || '').trim())
    ))
    const workspaceRoot = workspaceLabel && workspaceLabel.parentElement && workspaceLabel.parentElement.parentElement
    if (!workspaceRoot) return null

    return Array.from(workspaceRoot.querySelectorAll('[role="tree"]')).find((candidate) => (
      sessionTreeLabels.has(candidate.getAttribute('aria-label') || '')
    )) || null
  }

  let frameRequest = 0
  const reconcile = () => {
    frameRequest = 0
    const tree = findWorkspaceTree()
    if (!tree) {
      menu.remove()
      return
    }
    if (menu.parentElement !== tree || menu !== tree.lastElementChild) tree.append(menu)
  }
  const scheduleReconcile = () => {
    if (frameRequest !== 0) return
    frameRequest = window.requestAnimationFrame(reconcile)
  }

  const observer = new MutationObserver(scheduleReconcile)
  observer.observe(document.documentElement, { childList: true, subtree: true })
  scheduleReconcile()

  window[controllerKey] = {
    dispose() {
      observer.disconnect()
      if (frameRequest !== 0) window.cancelAnimationFrame(frameRequest)
      menu.remove()
      delete window[controllerKey]
    },
  }
})()
`
