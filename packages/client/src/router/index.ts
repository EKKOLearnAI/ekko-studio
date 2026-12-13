import { createMemoryHistory, createRouter, createWebHashHistory } from 'vue-router'
import { hasApiKey, isStoredSuperAdmin } from '@/api/client'
import { hasDesktopBrowserBridge } from '@/utils/desktop-bridge'
import { resolveLoginRedirect } from '@/utils/login-redirect'
import { captureProviderImport } from '@/utils/provider-import'

const router = createRouter({
  // Shared request helpers import this module even without mounting the main
  // router. Never rewrite the isolated renderer's trusted entry URL.
  history: typeof window !== 'undefined' && 'cloudChat' in window ? createMemoryHistory() : createWebHashHistory(),
  routes: [
    { path: '/home', name: 'studio.start', component: { render: () => null } },
    { path: '/studio/plugins', name: 'studio.plugins', component: () => import('@/views/StudioPluginsView.vue') },
    { path: '/studio/plugin-settings/:pluginId/:viewId', name: 'studio.pluginSettings', component: () => import('@/views/PluginPageView.vue') },
    { path: '/studio/plugin-agent-settings/:pluginId/:viewId?', name: 'studio.pluginAgentSettings', component: () => import('@/views/PluginPageView.vue') },
    { path: '/studio/plugins/:pluginId/:viewId?', name: 'studio.pluginPage', component: () => import('@/views/PluginPageView.vue') },
    { path: '/person', name: 'hermes.person', component: () => import('@/views/hermes/PersonView.vue') },
    {
      path: '/hermes/tasks',
      name: 'hermes.tasks',
      redirect: to => ({ name: 'hermes.chat', query: {
        tasks: '1', taskSearch: to.query.search, taskStatus: to.query.status,
        taskOrder: to.query.order, taskPage: to.query.page,
      } }),
    },
    {
      path: '/desktop-pet',
      name: 'desktop.pet',
      component: () => import('@/views/hermes/DesktopPetView.vue'),
      meta: { public: true },
    },
    {
      path: '/',
      name: 'login',
      component: () => import('@/views/LoginView.vue'),
      meta: { public: true },
    },
    {
      path: '/share/group-chat/:inviteCode?',
      name: 'share.groupChat',
      component: () => import('@/views/hermes/SharedGroupChatView.vue'),
      meta: { public: true, standaloneChat: true, inviteOnly: true },
    },
    {
      path: '/group-chat-link',
      name: 'groupChat.link',
      component: () => import('@/views/hermes/GroupChatLinkView.vue'),
      meta: { standaloneChat: true },
    },
    {
      path: '/hermes/chat',
      name: 'hermes.chat',
      component: () => import('@/views/hermes/ChatView.vue'),
    },
    {
      path: '/hermes/session/:sessionId',
      name: 'hermes.session',
      component: () => import('@/views/hermes/ChatView.vue'),
    },
    {
      path: '/desktop-chat/:sessionId',
      name: 'desktop.chat',
      component: () => import('@/views/hermes/ChatView.vue'),
      meta: { standaloneChat: true },
    },
    {
      path: '/hermes/history',
      name: 'hermes.history',
      component: () => import('@/views/hermes/HistoryView.vue'),
    },
    {
      path: '/hermes/history/session/:sessionId',
      name: 'hermes.historySession',
      component: () => import('@/views/hermes/HistoryView.vue'),
    },
    {
      path: '/hermes/global-agent',
      name: 'hermes.globalAgent',
      component: () => import('@/views/hermes/GlobalAgentView.vue'),
    },
    {
      path: '/hermes/global-agent/session/:sessionId',
      name: 'hermes.globalAgentSession',
      component: () => import('@/views/hermes/GlobalAgentView.vue'),
    },
    {
      path: '/hermes/jobs',
      name: 'hermes.jobs',
      component: () => import('@/views/hermes/JobsView.vue'),
      meta: { hermesConfig: true },
    },
    {
      path: '/hermes/kanban',
      name: 'hermes.kanban',
      component: () => import('@/views/hermes/KanbanView.vue'),
      meta: { hermesConfig: true },
    },
    {
      path: '/hermes/workflow',
      name: 'hermes.workflow',
      component: () => import('@/views/hermes/WorkflowView.vue'),
    },
    {
      path: '/hermes/models',
      name: 'hermes.models',
      component: () => import('@/views/hermes/ChatView.vue'),
    },
    {
      path: '/hermes/api-relay',
      name: 'hermes.apiRelay',
      component: () => import('@/views/hermes/ApiRelayView.vue'),
    },
    {
      path: '/hermes/profiles',
      name: 'hermes.profiles',
      component: () => import('@/views/hermes/ProfilesView.vue'),
      meta: { requiresSuperAdmin: true },
    },
    {
      path: '/hermes/logs',
      name: 'hermes.logs',
      component: () => import('@/views/hermes/LogsView.vue'),
    },
    {
      path: '/hermes/usage',
      name: 'hermes.usage',
      component: () => import('@/views/hermes/UsageView.vue'),
    },
    {
      path: '/hermes/performance',
      name: 'hermes.performance',
      component: () => import('@/views/hermes/PerformanceView.vue'),
      meta: { requiresSuperAdmin: true },
    },
    {
      path: '/hermes/journey',
      name: 'hermes.journey',
      component: () => import('@/views/hermes/JourneyView.vue'),
      meta: { hermesConfig: true },
    },
    {
      path: '/hermes/skills-usage',
      name: 'hermes.skillsUsage',
      component: () => import('@/views/hermes/SkillsUsageView.vue'),
    },
    {
      path: '/hermes/skills',
      name: 'hermes.skills',
      component: () => import('@/views/hermes/SkillsView.vue'),
      meta: { hermesConfig: true },
    },
    {
      path: '/hermes/plugins',
      name: 'hermes.plugins',
      component: () => import('@/views/hermes/PluginsView.vue'),
      meta: { hermesConfig: true },
    },
    {
      path: '/hermes/petdex',
      name: 'hermes.petdex',
      component: () => import('@/views/hermes/PetdexView.vue'),
    },
    {
      path: '/hermes/memory',
      name: 'hermes.memory',
      component: () => import('@/views/hermes/MemoryView.vue'),
      meta: { hermesConfig: true },
    },
    {
      path: '/hermes/config/settings',
      name: 'hermes.configSettings',
      component: () => import('@/views/hermes/HermesSettingsView.vue'),
      meta: { hermesConfig: true },
    },
    {
      path: '/hermes/settings',
      name: 'hermes.settings',
      component: () => import('@/views/hermes/SettingsView.vue'),
    },
    {
      path: '/hermes/theme',
      name: 'hermes.theme',
      component: () => import('@/views/hermes/ThemeView.vue'),
    },
    {
      path: '/hermes/channels',
      name: 'hermes.channels',
      component: () => import('@/views/hermes/ChannelsView.vue'),
      meta: { hermesConfig: true },
    },
    {
      path: '/social-messages',
      redirect: {
        name: 'hermes.connections',
        query: { view: 'messages' },
      },
    },
    {
      path: '/hermes/terminal',
      name: 'hermes.terminal',
      component: () => import('@/views/hermes/TerminalView.vue'),
      meta: { requiresSuperAdmin: true },
    },
    {
      path: '/hermes/connections',
      name: 'hermes.connections',
      component: () => import('@/views/hermes/ChatView.vue'),
    },
    {
      path: '/studio/agents',
      name: 'hermes.agentManager',
      component: () => import('@/views/hermes/ChatView.vue'),
    },
    {
      path: '/studio/agents/:agentId/:section(skills|mcp|settings|plugins|presets)',
      name: 'codingAgent.config',
      component: () => import('@/views/hermes/CodingAgentConfigView.vue'),
      meta: { codingAgentConfig: true, requiresSuperAdmin: true },
    },
    {
      path: '/ekko/memory',
      name: 'ekko.memory',
      component: () => import('@/views/ekko/MemoryView.vue'),
      meta: { ekkoConfig: true, requiresSuperAdmin: true },
    },
    {
      path: '/ekko/skills',
      name: 'ekko.skills',
      component: () => import('@/views/ekko/SkillsView.vue'),
      meta: { ekkoConfig: true, requiresSuperAdmin: true },
    },
    {
      path: '/ekko/mcp',
      name: 'ekko.mcp',
      component: () => import('@/views/ekko/McpView.vue'),
      meta: { ekkoConfig: true, requiresSuperAdmin: true },
    },
    {
      path: '/ekko/settings',
      name: 'ekko.settings',
      component: () => import('@/views/ekko/SettingsView.vue'),
      meta: { ekkoConfig: true, requiresSuperAdmin: true },
    },
    {
      path: '/hermes/agents',
      redirect: { name: 'hermes.agentManager' },
    },
    {
      path: '/hermes/group-chat',
      name: 'hermes.groupChat',
      component: () => import('@/views/hermes/GroupChatView.vue'),
    },
    {
      path: '/hermes/group-chat/room/:roomId',
      name: 'hermes.groupChatRoom',
      component: () => import('@/views/hermes/GroupChatView.vue'),
    },
    {
      path: '/hermes/history/group-chat/:roomId',
      redirect: to => ({
        name: 'hermes.groupChatRoom',
        params: { roomId: to.params.roomId },
      }),
    },
    {
      path: '/hermes/group-chat/history/:roomId',
      redirect: to => ({
        name: 'hermes.groupChatRoom',
        params: { roomId: to.params.roomId },
      }),
    },
    {
      path: '/hermes/files',
      name: 'hermes.files',
      component: () => import('@/views/hermes/FilesView.vue'),
    },
    {
      path: '/hermes/coding-agents',
      redirect: { name: 'hermes.agentManager' },
    },
    {
      path: '/hermes/version-preview',
      redirect: { name: 'studio.plugins' },
    },
    {
      path: '/hermes/mcp',
      name: 'hermes.mcp',
      component: () => import('@/views/hermes/McpManagerView.vue'),
      meta: { hermesConfig: true },
    },
  ],
})

// Desktop exposes a dedicated settings page. Actual browsing stays inside the
// chat tool panel so this route never creates or positions a WebContentsView.
if (hasDesktopBrowserBridge()) {
  router.addRoute({
    path: '/hermes/browser/downloads',
    name: 'hermes.browserDownloads',
    component: () => import('@/views/hermes/BrowserDownloadsView.vue'),
  })
  router.addRoute({
    path: '/hermes/browser',
    name: 'hermes.browser',
    component: () => import('@/views/hermes/DesktopBrowserView.vue'),
  })
}

async function ensureDesktopAuth(): Promise<void> {
  if (hasApiKey()) return
  const bridge = (window as typeof window & {
    hermesDesktop?: { isDesktop?: boolean; ensureAuth?: () => Promise<boolean> }
  }).hermesDesktop
  if (bridge?.isDesktop === true && bridge.ensureAuth) {
    await bridge.ensureAuth().catch(() => false)
  }
}

function isDesktopShell(): boolean {
  return (window as typeof window & {
    hermesDesktop?: { isDesktop?: boolean }
  }).hermesDesktop?.isDesktop === true
}

router.beforeEach(async (to, _from, next) => {
  if (to.path === '/hermes/models' && Object.prototype.hasOwnProperty.call(to.query, 'importProvider')) {
    captureProviderImport(to.query.importProvider)
    const query = { ...to.query }
    delete query.importProvider
    // Replace before auth redirects; the credential-bearing fragment never
    // becomes a persisted login redirect or a server request query.
    next({ path: to.path, query, replace: true })
    return
  }
  await ensureDesktopAuth()

  if (to.name === 'codingAgent.config' && ['plugins', 'presets'].includes(String(to.params.section)) && to.params.agentId !== 'dsh') {
    next({ name: 'codingAgent.config', params: { ...to.params, section: 'settings' }, replace: true })
    return
  }

  // Public pages don't need auth
  if (to.meta.public) {
    // Already has key, skip login
    if (to.name === 'login' && hasApiKey() && !isDesktopShell()) {
      next(resolveLoginRedirect(to.query.redirect))
      return
    }
    next()
    return
  }

  // All other pages require token
  if (!hasApiKey()) {
    next({ name: 'login', query: { redirect: to.fullPath } })
    return
  }

  if (to.name === 'studio.start') {
    const { resolveNavigationStartup } = await import('@/utils/navigation-startup')
    const target = await resolveNavigationStartup()
    if (!hasApiKey()) { next({ name: 'login' }); return }
    next(typeof target === 'string' ? { path: target, replace: true } : { ...target, replace: true })
    return
  }

  if (to.meta.requiresSuperAdmin && !isStoredSuperAdmin()) {
    next({ name: 'hermes.chat' })
    return
  }

  next()
})

export default router
