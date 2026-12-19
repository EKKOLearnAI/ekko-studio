import './desktop-storage-bootstrap'
import { activateDeviceWindow, labelDeviceWindow } from './device-window-activation'
import { DeviceLogins } from './device-login'
import { prepareDeviceLogin, readDeviceLoginPipe, takeDeviceLogin } from './device-login-handoff'
import { InstallationCoordinator } from './installation-coordinator'
import { deviceWindowEndpoint, focusDeviceWindow, ownDeviceWindow } from './device-window-owner'
import { spawn } from 'node:child_process'
import { deviceInstanceLaunch, prepareDeviceInstance, DEVICE_INSTANCE_ENV } from './device-instance'
import { browserRelayDocument, revokesRemoteBrowserGrant } from './browser-remote-navigation'
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  shell,
  systemPreferences,
  Tray,
  type MessageBoxOptions,
  type OpenDialogOptions,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  getToken,
  setWebUiRestartRequestHandler,
  setDeviceQueryHandler,
  setWebUiUnexpectedExitHandler,
  startWebUiServer,
  stopWebUiServer,
} from './webui-server'
import { bundledNode, desktopIcon, desktopLinuxTrayIcon, desktopMacTrayIcon, desktopRuntimeVersion, desktopWindowsTrayIcon, runtimeStorageRoot, webuiDir, webUiHome } from './paths'
import { cancelDesktopUpdateDownload, checkForDesktopUpdates, downloadDesktopUpdate, getDesktopUpdateState, initAutoUpdater, installDesktopUpdate } from './updater'
import { DESKTOP_UPDATE_STATE_CHANNEL, type DesktopUpdateState } from './updater-types'
import { t } from './desktop-i18n'
import { resetDesktopDefaultLogin } from './desktop-login-reset'
import { installHermesStudioCliShim, installHermesStudioMcpShim } from './cli-shim'
import { parseHermesCliArgs, runBundledHermesCli } from './hermes-cli'
import { installSelectionContextMenu, registerMessageSelectionContextMenuIpc } from './selection-context-menu'
import { cancelRegionScreenshot, captureRegionScreenshot, parseScreenshotRequest, getScreenshotCapabilities } from './screenshot'
import { disposeScreenshotOverlays, warmScreenshotEditor } from './screenshot-windows'
import { ScreenshotShortcutManager, ScreenshotShortcutTargets } from './screenshot-shortcut'
import { screenshotEnvironment } from './screenshot-platform'
import { registerComputerUsePermissionsIpc } from './computer-use-permissions'
import { groupChatAgentLinkPopupResponse } from './group-chat-agent-popup'
import { isTrustedDesktopAppUrl, normalizeExternalHttpUrl } from './window-open-policy'
import { desktopPreloadArguments, remoteReadyTimeoutMs, resolveRemoteServerUrl, waitForRemoteServerReady } from './remote-server'
import { DesktopRemoteDevices } from './remote-devices'
import { NativeDeviceSwitcher } from './native-device-switcher'
import { registerStudioNetwork } from './studio-network-ipc'
import { registerRemoteDevicesIpc } from './remote-devices-ipc'
import { desktopDeviceStoragePaths, desktopWindowSession } from './desktop-device-storage'
import {
  ensureDesktopRuntime,
  isDesktopRuntimeReady,
  migratePendingRuntimeRoot,
  repairUpdatedDesktopRuntimeLaunchers,
  writeActiveRuntimeVersion,
  type RuntimeDownloadSource,
  type RuntimeProgress,
} from './runtime-manager'
import { BrowserManager } from './browser/browser-manager'
import { BrowserBroker } from './browser/browser-broker'
import type { BrowserBounds } from './browser/browser-types'
import { migratePendingLegacyWindowsData } from './legacy-windows-data-migration'
import { createDesktopAppLifecycle } from './app-lifecycle'
import { configureDesktopIdentity } from './desktop-identity'
import { migrateWindowsLoginItem } from './login-item-migration'
import { getOpenAtLogin as readOpenAtLogin, setOpenAtLogin as writeOpenAtLogin, refreshLinuxLoginItem } from './login-item-settings'
import { PROVIDER_IMPORT_SCHEME, providerImportPayload, providerImportFromArgs, providerImportTarget } from './provider-import'

configureDesktopIdentity(app)
const PORT = process.env.HERMES_DESKTOP_PORT === '0' ? 0 : Number(process.env.HERMES_DESKTOP_PORT) || 8748
const START_HIDDEN = process.argv.includes('--hidden')
const QUIT_EXISTING = process.argv.includes('--quit')
const APP_USER_MODEL_ID = 'com.hermeswebui.studio'
const PET_WINDOW_DEFAULT_WIDTH = 300
const PET_WINDOW_DEFAULT_HEIGHT = 320
const PET_WINDOW_MIN_SIZE = 72
const PET_WINDOW_MAX_SIZE = 1200
const PET_WINDOW_REFRESH_CHANNEL = 'hermes-desktop:pet-window-refresh'
const WINDOW_STATE_CHANGE_CHANNEL = 'hermes-desktop:window-state-change'
const BROWSER_STATE_CHANGE_CHANNEL = 'hermes-desktop:browser-state-change'
const BROWSER_ANNOTATION_REQUEST_CHANNEL = 'hermes-desktop:browser-annotation-request'
const DESKTOP_DISABLED_CHROMIUM_FEATURES = ['CompressionDictionaryTransport', 'CompressionDictionaryTransportBackend']
const FAILURE_RECOVERY_WINDOW_MS = 60_000
type WindowControlAction = 'minimize' | 'toggle-maximize' | 'close'
type DesktopWindowBounds = { x: number; y: number; width: number; height: number }

let mainWindow: BrowserWindow | null = null
let petWindow: BrowserWindow | null = null
let petWindowLoadPromise: Promise<void> | null = null
const chatWindows = new Map<string, BrowserWindow>()
let serverUrl: string | null = null
let pendingProviderImport: string | null = null
// Resolved once at startup so createWindow can flag remote mode into the main
// window's preload; bootstrap() re-resolves it on every (re)start attempt.
let activeRemoteServerUrl: string | null = resolveRemoteServerUrl()
let remoteDevices: DesktopRemoteDevices | null = null
const deviceLogins = new DeviceLogins(webUiHome(), app.getPath('userData'))
let launchLogin = readDeviceLoginPipe()
ipcMain.on('hermes-desktop:take-device-login', takeDeviceLogin)
let nativeDeviceSwitcher: NativeDeviceSwitcher | null = null
let serviceFailurePageUrl: string | null = null
let tray: Tray | null = null
let appShutdownPromise: Promise<void> | null = null
let isBootstrapping = false
let isResettingLogin = false
let windowFadeTimer: NodeJS.Timeout | null = null
let browserManager: BrowserManager | null = null
let browserBroker: BrowserBroker | null = null
const activeNotifications = new Set<Notification>()
let unexpectedWebUiExitCount = 0
let unexpectedWebUiExitWindowStartedAt = 0
let rendererRecoveryCount = 0
let rendererRecoveryWindowStartedAt = 0
const appLifecycle = createDesktopAppLifecycle(app)
const screenshotShortcutTargets = new ScreenshotShortcutTargets()
const screenshotShortcutOwners = new Set<number>()
const screenshotShortcut = new ScreenshotShortcutManager({
  file: join(webUiHome(), 'desktop-screenshot-shortcut.json'),
  shortcuts: globalShortcut,
  trigger: hideWindows => {
    const windows = [mainWindow, ...chatWindows.values()].filter((window): window is BrowserWindow => !!window
      && !window.isDestroyed() && !window.webContents.isDestroyed()
      && isTrustedDesktopAppUrl(window.webContents.getURL(), serverUrl))
    const target = screenshotShortcutTargets.pick(windows.map(window => window.webContents.id), BrowserWindow.getFocusedWindow()?.webContents.id)
    const window = windows.find(window => window.webContents.id === target?.owner)
    if (window && target) window.webContents.send('hermes-desktop:screenshot-shortcut-trigger', { targetId: target.targetId, hideWindows })
  },
  changed: state => {
    for (const window of [mainWindow, ...chatWindows.values()]) {
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed()
        && isTrustedDesktopAppUrl(window.webContents.getURL(), serverUrl)) window.webContents.send('hermes-desktop:screenshot-shortcut-state', state)
    }
  },
})

// Custom Session paths do not need Chromium's optional compression-dictionary
// disk cache; disabling it leaves the normal HTTP cache enabled and isolated.
const existingDisabledFeatures = app.commandLine.getSwitchValue('disable-features')
  .split(',')
  .map(value => value.trim())
  .filter(Boolean)
app.commandLine.appendSwitch('disable-features', [...new Set([...existingDisabledFeatures, ...DESKTOP_DISABLED_CHROMIUM_FEATURES])].join(','))
if (process.platform === 'linux') {
  const enabled = app.commandLine.getSwitchValue('enable-features').split(',').filter(Boolean)
  app.commandLine.appendSwitch('enable-features', [...new Set([...enabled, 'GlobalShortcutsPortal'])].join(','))
}

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID)
}

function cancelWindowFade() {
  if (windowFadeTimer) {
    clearInterval(windowFadeTimer)
    windowFadeTimer = null
  }
}

function showWindowWithFade(focus = true) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()

  cancelWindowFade()
  if (process.platform !== 'win32' || mainWindow.isVisible()) {
    mainWindow.setOpacity(1)
    mainWindow.show()
    if (focus) activateDeviceWindow(mainWindow)
    return
  }

  const durationMs = 180
  const startedAt = Date.now()
  mainWindow.setOpacity(0)
  mainWindow.show()
  if (focus) activateDeviceWindow(mainWindow)
  windowFadeTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      cancelWindowFade()
      return
    }
    const progress = Math.min(1, (Date.now() - startedAt) / durationMs)
    mainWindow.setOpacity(progress)
    if (progress >= 1) {
      mainWindow.setOpacity(1)
      cancelWindowFade()
    }
  }, 16)
}

function showMainWindow() {
  if (!mainWindow) {
    void createWindow()
  }
  if (!mainWindow) return
  showWindowWithFade(true)
  // Retry after native focus transfer from the other process.
  const requestedWindow = mainWindow
  const timer = setTimeout(() => {
    if (mainWindow === requestedWindow && !requestedWindow.isDestroyed()) activateDeviceWindow(requestedWindow)
  }, 150)
  timer.unref?.()
}

function quitApp() {
  appLifecycle.quit()
}

function scheduleAppRestart(delayMs = 100): boolean {
  return appLifecycle.scheduleRestart(delayMs)
}

function refreshDeviceTitle() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const { devices, activeDeviceId, localName } = desktopRemoteDevices().state()
  const name = activeRemoteServerUrl ? devices.find(device => device.id === activeDeviceId)?.name : localName
  if (name) labelDeviceWindow(mainWindow, name)
}

function desktopRemoteDevices(): DesktopRemoteDevices {
  return remoteDevices ??= new DesktopRemoteDevices({
    home: webUiHome(),
    activeServerUrl: activeRemoteServerUrl,
    logins: activeRemoteServerUrl ? undefined : deviceLogins,
    onNamesChanged: () => {
      refreshDeviceTitle()
      studioNetwork.refreshNames()
      nativeDeviceSwitcher?.refresh()
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('hermes-desktop:device-names-changed')
    },
    checkReady: url => waitForRemoteServerReady(url, remoteReadyTimeoutMs()),
    focusInstance: url => focusDeviceWindow(deviceWindowEndpoint(process.env.EKKO_STUDIO_DEVICE_ROOT || webUiHome(), url)),
    openInstance: async (serverUrl, devices) => {
      // A different window may have opened this device during the health check.
      if (serverUrl && await focusDeviceWindow(deviceWindowEndpoint(process.env.EKKO_STUDIO_DEVICE_ROOT || webUiHome(), serverUrl))) return
      const launch = deviceInstanceLaunch({ home: webUiHome(), userData: app.getPath('userData'),
        serverUrl, devices, env: process.env, argv: process.argv, packaged: app.isPackaged })
      // Let the child HTTP server bind port zero itself (no probe/close race).
      launch.env.HERMES_DESKTOP_PORT = '0'
      prepareDeviceInstance(launch)
      const target = devices.find(item => item.serverUrl === serverUrl)
      const token = target && !activeRemoteServerUrl ? await deviceLogins.prelogin(target) : undefined
      if (token !== undefined) launch.env.EKKO_STUDIO_DEVICE_LOGIN_PIPE = '1'
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, launch.args, {
          env: launch.env, detached: true, stdio: [token === undefined ? 'ignore' : 'pipe', 'ignore', 'ignore'],
        })
        child.once('error', reject)
        child.stdin?.once('error', () => { /* the target may already have a running instance */ })
        child.once('spawn', () => {
          child.stdin?.end(token)
          child.unref()
          resolve()
        })
      })
    },
  })
}

async function prepareAppShutdown(): Promise<void> {
  appLifecycle.prepareShutdown()
  if (!appShutdownPromise) {
    appShutdownPromise = (async () => {
      studioNetwork.stop()
      cancelWindowFade()
      screenshotShortcut.dispose()
      await showShutdownSplash()
      revokeRemoteBrowserGrant()
      await browserBroker?.stop().catch(() => undefined)
      await browserManager?.destroy().catch(() => undefined)
      browserBroker = null
      browserManager = null
      const windowSession = desktopWindowSession(webUiHome(), activeRemoteServerUrl)
      windowSession.flushStorageData()
      await windowSession.cookies.flushStore().catch(() => undefined)
      await stopWebUiServer().catch(() => undefined)
    })()
  }
  await appShutdownPromise
}

function defaultPetWindowBounds(): DesktopWindowBounds {
  const { workArea } = screen.getPrimaryDisplay()
  return {
    x: Math.round(workArea.x + workArea.width - PET_WINDOW_DEFAULT_WIDTH - 28),
    y: Math.round(workArea.y + workArea.height - PET_WINDOW_DEFAULT_HEIGHT - 28),
    width: PET_WINDOW_DEFAULT_WIDTH,
    height: PET_WINDOW_DEFAULT_HEIGHT,
  }
}

function petWindowState() {
  const target = petWindow && !petWindow.isDestroyed() ? petWindow : null
  return {
    bounds: target?.getBounds() || defaultPetWindowBounds(),
    visible: !!target?.isVisible(),
  }
}

function sanitizePetWindowBounds(input: unknown): DesktopWindowBounds | null {
  if (!input || typeof input !== 'object') return null
  const value = input as Partial<DesktopWindowBounds>
  const x = Number(value.x)
  const y = Number(value.y)
  const width = Number(value.width)
  const height = Number(value.height)
  if (![x, y, width, height].every(Number.isFinite)) return null
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(Math.min(PET_WINDOW_MAX_SIZE, Math.max(PET_WINDOW_MIN_SIZE, width))),
    height: Math.round(Math.min(PET_WINDOW_MAX_SIZE, Math.max(PET_WINDOW_MIN_SIZE, height))),
  }
}

function webUiHashUrl(hashPath: string): string | null {
  if (!serverUrl) return null
  const normalizedHash = hashPath.startsWith('/') ? hashPath : `/${hashPath}`
  return `${serverUrl.replace(/#.*$/, '').replace(/\/$/, '')}/#${normalizedHash}`
}

function mainRouteUrl(): string | null {
  return webUiHashUrl('/home')
}

async function openPendingProviderImport(bootstrapped = false): Promise<void> {
  if (!pendingProviderImport || !serverUrl || !mainWindow || mainWindow.isDestroyed()
    || (isBootstrapping && !bootstrapped)) return
  const data = pendingProviderImport
  pendingProviderImport = null
  try {
    await mainWindow.loadURL(providerImportTarget(serverUrl, data))
    showMainWindow()
  } catch {
    // loadURL errors can include their URL. Do not expose the credential fragment.
    console.warn('[desktop] provider import page could not be opened')
  }
}

function petRouteUrl(): string | null {
  return webUiHashUrl('/desktop-pet')
}

function chatRouteUrl(sessionId: string, profile?: string): string | null {
  const query = profile ? `?profile=${encodeURIComponent(profile)}` : ''
  return webUiHashUrl(`/desktop-chat/${encodeURIComponent(sessionId)}${query}`)
}

function ensurePetWindow(): BrowserWindow {
  if (petWindow && !petWindow.isDestroyed()) return petWindow

  petWindow = new BrowserWindow({
    ...defaultPetWindowBounds(),
    title: 'Hermes Pet',
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    ...(process.platform === 'darwin' ? { roundedCorners: false } : {}),
    ...(process.platform === 'win32' ? { thickFrame: false } : {}),
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    acceptFirstMouse: true,
    autoHideMenuBar: true,
    alwaysOnTop: true,
    webPreferences: {
      preload: join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: desktopPreloadArguments('pet', !!activeRemoteServerUrl),
      session: desktopWindowSession(webUiHome(), activeRemoteServerUrl),
    },
  })
  petWindow.setBackgroundColor('#00000000')
  petWindow.setHasShadow(false)
  petWindow.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'normal')
  if (process.platform === 'darwin') {
    petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false })
  }
  petWindow.on('closed', () => {
    petWindow = null
    petWindowLoadPromise = null
  })
  petWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isTrustedDesktopAppUrl(url, serverUrl)) {
      return { action: 'allow' }
    }
    shell.openExternal(url).catch(() => undefined)
    return { action: 'deny' }
  })
  return petWindow
}

async function loadPetWindowRoute(): Promise<void> {
  const url = petRouteUrl()
  if (!url) return
  const target = ensurePetWindow()
  if (target.webContents.getURL() === url) return
  if (!petWindowLoadPromise) {
    petWindowLoadPromise = target.loadURL(url)
      .catch(err => {
        console.warn('[desktop-pet] failed to load pet window:', err)
      })
      .finally(() => {
        petWindowLoadPromise = null
      })
  }
  await petWindowLoadPromise
}

function windowState(target: BrowserWindow | null = mainWindow) {
  return {
    isMaximized: !!target && !target.isDestroyed() && target.isMaximized(),
  }
}

function notifyWindowStateChanged(target: BrowserWindow | null) {
  if (!target || target.isDestroyed()) return
  target.webContents.send(WINDOW_STATE_CHANGE_CHANNEL, windowState(target))
}

function handleWindowControl(target: BrowserWindow | null, action: WindowControlAction) {
  if (!target || target.isDestroyed()) return windowState(target)
  if (action === 'minimize') {
    target.minimize()
  } else if (action === 'toggle-maximize') {
    if (target.isMaximized()) target.unmaximize()
    else target.maximize()
  } else if (action === 'close') {
    target.close()
  }
  return windowState(target)
}

function hasQuitRequest(data: unknown): boolean {
  return typeof data === 'object'
    && data !== null
    && (data as { quit?: unknown }).quit === true
}

function getOpenAtLogin(): boolean {
  try {
    return readOpenAtLogin(app)
  } catch (error) {
    console.warn('[tray] failed to read the login item:', error)
    return false
  }
}

function setOpenAtLogin(openAtLogin: boolean) {
  if (process.env[DEVICE_INSTANCE_ENV]) throw new Error('Manage startup from the primary Desktop instance')
  writeOpenAtLogin(app, openAtLogin)
}

async function clearWebLoginSession() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  await mainWindow.webContents.executeJavaScript(`
    try {
      localStorage.removeItem('hermes_api_key');
      sessionStorage.clear();
      window.location.hash = '#/login';
    } catch {
      window.location.hash = '#/login';
    }
  `).catch(() => undefined)
}

function showDesktopMessageBox(options: MessageBoxOptions) {
  if (mainWindow && !mainWindow.isDestroyed()) return dialog.showMessageBox(mainWindow, options)
  return dialog.showMessageBox(options)
}

async function handleResetDefaultLogin() {
  if (isResettingLogin || activeRemoteServerUrl || (isBootstrapping && !serverUrl)) return

  const choice = await showDesktopMessageBox({
    type: 'warning',
    buttons: [t('tray.resetLogin'), t('common.cancel')],
    defaultId: 0,
    cancelId: 1,
    title: t('loginReset.confirmTitle'),
    message: t('loginReset.confirmMessage'),
    detail: t('loginReset.confirmDetail'),
  })
  if (choice.response !== 0) return

  isResettingLogin = true
  updateTrayMenu()
  showMainWindow()

  try {
    studioNetwork.resetTerminals()
    studioNetwork.disconnect()
    await clearWebLoginSession()
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(splashHtml(t('loginReset.resetting')))
    }
    await stopWebUiServer()
    serverUrl = null
    const credentials = await resetDesktopDefaultLogin()
    const url = await startWebUiServer(PORT)
    serverUrl = url
    if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(url)
    await loadPetWindowRoute()
    await clearWebLoginSession()
    await showDesktopMessageBox({
      type: 'info',
      buttons: [t('common.ok')],
      defaultId: 0,
      title: t('loginReset.successTitle'),
      message: t('loginReset.successMessage', credentials),
    })
  } catch (err) {
    console.error('[desktop-login-reset] failed:', err)
    await showDesktopMessageBox({
      type: 'error',
      buttons: [t('common.ok')],
      defaultId: 0,
      title: t('loginReset.failedTitle'),
      message: t('loginReset.failedMessage'),
      detail: err instanceof Error ? err.message : String(err),
    })
  } finally {
    isResettingLogin = false
    updateTrayMenu()
  }
}

function updateTrayMenu() {
  if (!tray) return
  const isVisible = !!mainWindow && mainWindow.isVisible()
  const menu = Menu.buildFromTemplate([
    {
      label: isVisible ? t('tray.hide') : t('tray.show'),
      click: () => {
        if (mainWindow?.isVisible()) {
          mainWindow.hide()
        } else {
          showMainWindow()
        }
        updateTrayMenu()
      },
    },
    {
      label: t('tray.checkForUpdates'),
      enabled: !process.env[DEVICE_INSTANCE_ENV],
      click: () => {
        checkForDesktopUpdates(true).catch(err => {
          console.error('[tray] update check failed:', err)
        })
      },
    },
    {
      label: isResettingLogin ? t('loginReset.resetting') : t('tray.resetLogin'),
      enabled: !isResettingLogin && !activeRemoteServerUrl && (!isBootstrapping || !!serverUrl),
      click: () => {
        handleResetDefaultLogin().catch(err => {
          console.error('[tray] reset login failed:', err)
        })
      },
    },
    {
      label: t('desktop.openLocal'),
      visible: !!activeRemoteServerUrl,
      enabled: !isBootstrapping && !appLifecycle.isQuitting,
      click: async () => {
        try {
          await desktopRemoteDevices().openInNewInstance(null)
        } catch {
          dialog.showErrorBox('Ekko Studio', t('desktop.openDeviceFailed'))
        }
      },
    },
    {
      label: t('tray.openAtLogin'),
      type: 'checkbox',
      enabled: process.platform !== 'linux' || app.isPackaged,
      checked: getOpenAtLogin(),
      click: (item) => {
        try {
          setOpenAtLogin(item.checked)
        } catch (error) {
          console.error('[tray] failed to change the login item:', error)
          dialog.showErrorBox(t('tray.openAtLoginFailedTitle'), `${t('tray.openAtLoginFailedMessage')}\n\n${String(error instanceof Error ? error.message : error)}`)
        } finally {
          updateTrayMenu()
        }
      },
    },
    { type: 'separator' },
    {
      label: t('tray.quit'),
      click: quitApp,
    },
  ])
  tray.setContextMenu(menu)
}

function createTray() {
  if (tray) return
  const source = process.platform === 'darwin'
    ? desktopMacTrayIcon()
    : process.platform === 'win32'
      ? desktopWindowsTrayIcon()
      : desktopLinuxTrayIcon()
  const sourceIcon = nativeImage.createFromPath(source)
  const icon = process.platform === 'darwin'
    ? sourceIcon
    : sourceIcon.resize({
        width: process.platform === 'win32' ? 24 : 16,
        height: process.platform === 'win32' ? 24 : 16,
        quality: 'best',
      })
  tray = new Tray(icon)
  tray.setToolTip('Ekko Studio')
  tray.on('click', () => {
    showMainWindow()
    updateTrayMenu()
  })
  updateTrayMenu()
}

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 769,
    minHeight: 600,
    title: 'Ekko Studio',
    backgroundColor: '#1a1a1a',
    autoHideMenuBar: true,
    show: false,
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          // Keep all three native buttons above the 64px navigation rail avatar.
          trafficLightPosition: { x: 8, y: 12 },
        }
      : process.platform === 'win32'
        ? {
            frame: false,
            // Keep native resizing/shadows and Windows 11 corners. DWM removes
            // rounding for maximized/snapped windows; older Windows stays square.
            thickFrame: true,
            roundedCorners: true,
          }
        : process.platform === 'linux'
          ? { frame: false }
          : {}),
    ...(process.platform === 'linux' ? { icon: desktopIcon() } : {}),
    webPreferences: {
      preload: join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: desktopPreloadArguments('main', !!activeRemoteServerUrl),
      session: desktopWindowSession(webUiHome(), activeRemoteServerUrl),
    },
  })

  try {
    const root = process.env.EKKO_STUDIO_DEVICE_ROOT
    if (activeRemoteServerUrl && root && process.env[DEVICE_INSTANCE_ENV]) {
      mainWindow.once('closed', desktopRemoteDevices().followActiveName(root))
    }
    refreshDeviceTitle()
  } catch {
    // A damaged address book must not prevent recovery.
    if (activeRemoteServerUrl) labelDeviceWindow(mainWindow, new URL(activeRemoteServerUrl).host)
  }
  nativeDeviceSwitcher = new NativeDeviceSwitcher(mainWindow, desktopRemoteDevices, process.platform, studioNetwork.menu)

  mainWindow.once('ready-to-show', () => {
    if (!START_HIDDEN) showWindowWithFade(true)
  })

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (appLifecycle.isQuitting || !mainWindow || mainWindow.isDestroyed()) return
    console.error(`[desktop] main renderer exited reason=${details.reason} code=${details.exitCode}`)
    const now = Date.now()
    if (now - rendererRecoveryWindowStartedAt > FAILURE_RECOVERY_WINDOW_MS) {
      rendererRecoveryWindowStartedAt = now
      rendererRecoveryCount = 0
    }
    rendererRecoveryCount += 1
    if (rendererRecoveryCount > 1) {
      void loadServiceFailurePage(new Error(`Desktop renderer repeatedly exited (${details.reason})`))
      return
    }
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || appLifecycle.isQuitting) return
      mainWindow.reload()
    }, 250).unref?.()
  })

  mainWindow.on('close', (event) => {
    if (appLifecycle.isQuitting) return
    event.preventDefault()
    cancelWindowFade()
    mainWindow?.hide()
    updateTrayMenu()
  })

  mainWindow.on('show', updateTrayMenu)
  mainWindow.on('hide', updateTrayMenu)
  mainWindow.on('maximize', () => notifyWindowStateChanged(mainWindow))
  mainWindow.on('unmaximize', () => notifyWindowStateChanged(mainWindow))
  mainWindow.on('restore', () => notifyWindowStateChanged(mainWindow))

  installSelectionContextMenu(mainWindow)

  // External links → system browser
  mainWindow.webContents.setWindowOpenHandler(({ url, frameName }) => {
    const agentLinkPopup = groupChatAgentLinkPopupResponse(url, frameName)
    if (agentLinkPopup) return agentLinkPopup
    if (isTrustedDesktopAppUrl(url, serverUrl)) {
      return { action: 'allow' }
    }
    shell.openExternal(url).catch(() => undefined)
    return { action: 'deny' }
  })

  // If the Web UI server is already up (re-opening window after close on
  // macOS), go straight to it. Otherwise show a loading splash; bootstrap()
  // will swap in the real URL once the server is ready.
  if (serverUrl) {
    await mainWindow.loadURL(mainRouteUrl() || serverUrl)
    await openPendingProviderImport()
  } else {
    await mainWindow.loadURL(splashHtml(t('runtime.checking')))
  }
  updateTrayMenu()
}

function normalizeChatWindowValue(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  if (!normalized || normalized.length > maxLength || /[\u0000-\u001f\u007f]/.test(normalized)) return null
  return normalized
}

async function openChatWindow(sessionIdInput: unknown, profileInput?: unknown): Promise<void> {
  const sessionId = normalizeChatWindowValue(sessionIdInput, 512)
  if (!sessionId) throw new Error('Invalid chat session ID')
  const profile = profileInput == null ? undefined : normalizeChatWindowValue(profileInput, 200) || undefined
  const windowKey = `${profile || ''}\u0000${sessionId}`

  const existing = chatWindows.get(windowKey)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return
  }

  const url = chatRouteUrl(sessionId, profile)
  if (!url) throw new Error('Desktop Web UI is not ready')

  const chatWindow = new BrowserWindow({
    width: 620,
    height: 760,
    minWidth: 620,
    minHeight: 480,
    title: 'Ekko Studio',
    backgroundColor: '#1a1a1a',
    autoHideMenuBar: true,
    show: false,
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 20, y: 16 },
        }
      : process.platform === 'win32'
        ? {
            titleBarStyle: 'hidden' as const,
            titleBarOverlay: { height: 46 },
          }
        : {}),
    ...(process.platform === 'linux' ? { icon: desktopIcon() } : {}),
    webPreferences: {
      preload: join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: desktopPreloadArguments('chat', !!activeRemoteServerUrl),
      session: desktopWindowSession(webUiHome(), activeRemoteServerUrl),
    },
  })
  chatWindows.set(windowKey, chatWindow)

  chatWindow.once('ready-to-show', () => {
    if (chatWindow.isDestroyed()) return
    chatWindow.show()
    chatWindow.focus()
  })
  chatWindow.on('maximize', () => notifyWindowStateChanged(chatWindow))
  chatWindow.on('unmaximize', () => notifyWindowStateChanged(chatWindow))
  chatWindow.on('restore', () => notifyWindowStateChanged(chatWindow))
  chatWindow.on('closed', () => {
    if (chatWindows.get(windowKey) === chatWindow) chatWindows.delete(windowKey)
  })

  installSelectionContextMenu(chatWindow)
  chatWindow.webContents.setWindowOpenHandler(({ url: targetUrl, frameName }) => {
    const agentLinkPopup = groupChatAgentLinkPopupResponse(targetUrl, frameName)
    if (agentLinkPopup) return agentLinkPopup
    if (/^(https?:|mailto:)/i.test(targetUrl)) {
      shell.openExternal(targetUrl).catch(() => undefined)
    }
    return { action: 'deny' }
  })

  await chatWindow.loadURL(url)
}

async function initializeDesktopBrowser(): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed() || browserManager) return
  const brokerRoot = join(webUiHome(), 'desktop-browser')
  const { browserRoot } = desktopDeviceStoragePaths(webUiHome(), activeRemoteServerUrl)
  const manager = new BrowserManager(mainWindow, browserRoot, {
    selectElementLabel: t('browser.selectElement'),
    selectRegionLabel: t('browser.selectRegion'),
    onAnnotationRequest: (tabId, mode) => {
      browserBroker?.revokeTab(tabId)
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(BROWSER_ANNOTATION_REQUEST_CHANNEL, { tabId, mode })
      }
    },
  })
  const broker = new BrowserBroker(manager, brokerRoot)
  try {
    await manager.initialize()
    manager.onStateChange(state => {
      nativeDeviceSwitcher?.raise()
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(BROWSER_STATE_CHANGE_CHANNEL, state)
    })
    await broker.start()
    browserManager = manager
    browserBroker = broker
  } catch (error) {
    await broker.stop().catch(() => undefined)
    await manager.destroy()
    throw error
  }
}

function installMicrophonePermissionHandler() {
  desktopWindowSession(webUiHome(), activeRemoteServerUrl).setPermissionRequestHandler((webContents, permission, callback, details) => {
    const isMainRenderer = !!mainWindow
      && !mainWindow.isDestroyed()
      && webContents === mainWindow.webContents
    const isChatRenderer = [...chatWindows.values()].some(window => (
      !window.isDestroyed() && webContents === window.webContents
    ))
    const isTrustedRenderer = isMainRenderer || isChatRenderer
    if (permission !== 'media') {
      callback(isTrustedRenderer)
      return
    }

    const mediaTypes = ('mediaTypes' in details ? details.mediaTypes : undefined) ?? []
    const requestsAudio = mediaTypes.length ? mediaTypes.includes('audio') : true

    if (!isTrustedRenderer || !requestsAudio) {
      callback(false)
      return
    }

    if (process.platform !== 'darwin') {
      callback(true)
      return
    }

    const status = systemPreferences.getMediaAccessStatus('microphone')
    if (status === 'granted') {
      callback(true)
      return
    }
    if (status === 'denied' || status === 'restricted') {
      callback(false)
      return
    }
    void systemPreferences.askForMediaAccess('microphone')
      .then(granted => callback(granted))
      .catch(() => callback(false))
  })
}

function splashHtml(label = t('desktop.startingLocalServices')): string {
  const startingLabel = escapeHtml(label)
  const pageBackground = process.platform === 'win32' ? 'transparent' : '#1a1a1a'
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Ekko Studio</title>
<style>
  html,body{margin:0;height:100%;background:${pageBackground};color:#e5e5e5;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica,Arial,sans-serif;-webkit-app-region:drag;}
  .surface{height:100%;background:#1a1a1a}
  .wrap{display:flex;flex-direction:column;align-items:center;justify-content:center;height:100%;gap:20px}
  .dot{width:10px;height:10px;border-radius:50%;background:#888;animation:pulse 1.2s ease-in-out infinite}
  @keyframes pulse{0%,100%{opacity:.3}50%{opacity:1}}
  .row{display:flex;gap:8px}
  .row .dot:nth-child(2){animation-delay:.2s}.row .dot:nth-child(3){animation-delay:.4s}
  .label{font-size:14px;color:#b8b8b8}
  .detail{min-height:18px;font-size:12px;color:#7f7f7f}
  .progress{width:320px;height:6px;border-radius:999px;background:#2b2b2b;overflow:hidden}
  .bar{width:0;height:100%;background:#d8d8d8;transition:width .18s ease}
  .bar.indeterminate{width:40%;animation:progress 1.2s ease-in-out infinite;transition:none}
  @keyframes progress{0%{transform:translateX(-110%)}100%{transform:translateX(360%)}}
  h1{font-weight:500;margin:0;font-size:18px}
</style></head><body><main class="surface"><div class="wrap">
<h1>Ekko Studio</h1>
<div class="row"><div class="dot"></div><div class="dot"></div><div class="dot"></div></div>
<div id="label" class="label">${startingLabel}</div>
<div class="progress"><div id="bar" class="bar indeterminate"></div></div>
<div id="detail" class="detail"></div>
</div></main></body></html>`
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
}

async function showShutdownSplash() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  cancelWindowFade()
  try {
    await mainWindow.loadURL(splashHtml(t('desktop.shuttingDown')))
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.setOpacity(1)
    mainWindow.show()
    updateTrayMenu()
  } catch {
    /* best effort during app shutdown */
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char] || char))
}

function resolveRuntimeSourceLogo(): string {
  const candidates = [
    join(webuiDir(), 'dist', 'client', 'logo.png'),
    join(webuiDir(), 'packages', 'client', 'public', 'logo.png'),
    join(webuiDir(), 'logo.png'),
    desktopIcon(),
  ]
  return candidates.find(candidate => existsSync(candidate)) || desktopIcon()
}

function runtimeSourceLogoDataUri(): string {
  const logoPath = resolveRuntimeSourceLogo()
  try {
    const image = nativeImage.createFromPath(logoPath)
    if (image.isEmpty()) return ''
    return image.resize({ width: 68, height: 68, quality: 'best' }).toDataURL()
  } catch {
    return ''
  }
}

function runtimeSourceHtml(errorMessage?: string): string {
  const safeError = errorMessage ? escapeHtml(errorMessage) : ''
  const logoUrl = runtimeSourceLogoDataUri()
  const pageBackground = process.platform === 'win32' ? 'transparent' : '#191919'
  const errorBlock = safeError
    ? `<section class="error" aria-live="polite">
        <div class="error-title">${escapeHtml(t('desktop.downloadFailed'))}</div>
        <pre>${safeError}</pre>
       </section>`
    : ''
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Ekko Studio</title>
<style>
  :root{color-scheme:dark}
  *{box-sizing:border-box}
  html,body{margin:0;width:100%;height:100%;background:${pageBackground};color:#f1f1f1;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica,Arial,sans-serif;}
  body{min-height:100%;-webkit-app-region:drag;}
  .surface{width:100%;height:100%;display:grid;place-items:center;padding:32px;background:#191919}
  .wrap{width:min(720px,100%);display:flex;flex-direction:column;align-items:center;gap:22px;text-align:center}
  .brand{display:flex;align-items:center;gap:10px;color:#f6f6f6}
  .mark{width:34px;height:34px;border-radius:8px;object-fit:contain;display:block}
  h1{font-weight:560;margin:0;font-size:22px;line-height:1.25}
  .label{max-width:520px;font-size:14px;line-height:1.6;color:#b9b9b9;margin:0}
  .actions{width:100%;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
  button{min-height:86px;border:1px solid #4c4c4c;border-radius:8px;background:#242424;color:#f2f2f2;cursor:pointer;padding:16px;text-align:left;display:flex;flex-direction:column;gap:7px;transition:background .14s ease,border-color .14s ease,transform .14s ease;-webkit-app-region:no-drag}
  button:hover{background:#2d2d2d;border-color:#747474;transform:translateY(-1px)}
  button:active{transform:translateY(0)}
  button:focus-visible{outline:2px solid #dcdcdc;outline-offset:3px}
  .button-title{font-size:15px;font-weight:650;line-height:1.2}
  .button-detail{font-size:12px;line-height:1.45;color:#aaaaaa}
  .error{width:100%;text-align:left;background:#241b1b;border:1px solid #6b3939;border-radius:8px;padding:14px}
  .error-title{font-size:13px;font-weight:650;color:#ffc3c3;margin-bottom:8px}
  pre{width:100%;max-height:180px;overflow:auto;white-space:pre-wrap;margin:0;color:#ffaaaa;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;-webkit-app-region:no-drag}
  @media (max-width:560px){
    .surface{padding:24px}
    .actions{grid-template-columns:1fr}
    button{min-height:78px}
  }
</style></head><body><main class="surface"><div class="wrap">
<div class="brand">${logoUrl ? `<img class="mark" src="${logoUrl}" alt="Ekko Studio">` : ''}<h1>Ekko Studio</h1></div>
<p class="label">${escapeHtml(t('desktop.selectRuntimeSource'))}</p>
${errorBlock}
<div class="actions">
  <button id="cf">
    <span class="button-title">${escapeHtml(t('desktop.downloadCloudflareTitle'))}</span>
    <span class="button-detail">${escapeHtml(t('desktop.downloadCloudflareDetail'))}</span>
  </button>
  <button id="github">
    <span class="button-title">${escapeHtml(t('desktop.downloadGithubTitle'))}</span>
    <span class="button-detail">${escapeHtml(t('desktop.downloadGithubDetail'))}</span>
  </button>
</div>
<script>
  document.getElementById('cf')?.addEventListener('click', () => {
    window.hermesDesktop?.retryBootstrap?.('cf')
  })
  document.getElementById('github')?.addEventListener('click', () => {
    window.hermesDesktop?.retryBootstrap?.('github')
  })
</script>
</div></main></body></html>`
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
}

function envRuntimeDownloadSource(): RuntimeDownloadSource | undefined {
  const source = process.env.HERMES_DESKTOP_RUNTIME_SOURCE?.trim().toLowerCase()
  return source === 'cf' || source === 'github' ? source : undefined
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = units[0]
  for (let i = 1; i < units.length && value >= 1024; i += 1) {
    value /= 1024
    unit = units[i]
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${unit}`
}

function updateSplash(progress: RuntimeProgress) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const label = progress.message
  const percent = typeof progress.percent === 'number' ? Math.round(progress.percent) : null
  let detail = progress.detail || ''
  if (progress.receivedBytes && progress.totalBytes) {
    detail = `${formatBytes(progress.receivedBytes)} / ${formatBytes(progress.totalBytes)}`
    if (percent !== null) detail += ` (${percent}%)`
  } else if (percent !== null) {
    detail = `${percent}%`
  }

  mainWindow.webContents.executeJavaScript(`
    {
      const label = document.getElementById('label');
      const detail = document.getElementById('detail');
      const bar = document.getElementById('bar');
      if (label) label.textContent = ${JSON.stringify(label)};
      if (detail) detail.textContent = ${JSON.stringify(detail)};
      if (bar) {
        bar.classList.toggle('indeterminate', ${JSON.stringify(percent === null)});
        bar.style.width = ${JSON.stringify(percent === null ? '' : `${percent}%`)};
      }
    }
  `).catch(() => undefined)
}

async function installPackagedCommandShims(): Promise<void> {
  if (!app.isPackaged) return

  const installs = [
    installHermesStudioCliShim({
      nodePath: bundledNode(),
      runtimeVersion: desktopRuntimeVersion(),
      webUiScriptPath: join(webuiDir(), 'bin', 'hermes-web-ui.mjs'),
    }),
    installHermesStudioMcpShim({
      nodePath: bundledNode(),
      scriptPath: join(webuiDir(), 'bin', 'ekko-studio-mcp.mjs'),
      webUiUrl: `http://127.0.0.1:${PORT}`,
    }),
  ]
  const results = await Promise.allSettled(installs)
  for (const result of results) {
    if (result.status === 'rejected') {
      console.warn(
        `[cli-shim] failed to install Ekko Studio command: `
        + `${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
      )
      continue
    }
    if (result.value.status === 'skipped') {
      console.warn(`[cli-shim] ${result.value.reason}: ${result.value.shimPath}`)
    }
  }
}

async function bootstrap(source?: RuntimeDownloadSource) {
  if (isBootstrapping) return
  isBootstrapping = true

  const remoteUrl = resolveRemoteServerUrl()
  activeRemoteServerUrl = remoteUrl
  if (remoteUrl) {
    // Remote mode: the Web UI is served by an external deployment (for
    // example a Docker container). Skip all local runtime and server
    // bootstrap work and point the windows straight at it.
    console.log(`[desktop] remote Web UI mode: ${remoteUrl}`)
    try {
      updateSplash({ stage: 'resolve', message: t('desktop.connectingRemoteServices') })
      await waitForRemoteServerReady(remoteUrl, remoteReadyTimeoutMs())
      serverUrl = remoteUrl
      updateTrayMenu()
      if (mainWindow) {
        prepareDeviceLogin(mainWindow.webContents, remoteUrl, await launchLogin)
        launchLogin = Promise.resolve(undefined)
        await mainWindow.loadURL(mainRouteUrl() || remoteUrl)
      }
      if (!START_HIDDEN) showMainWindow()
      await openPendingProviderImport(true)
      await loadPetWindowRoute()
    } catch (err) {
      console.error(`[desktop] failed to connect to the remote Web UI at ${remoteUrl}:`, err)
      serverUrl = null
      await loadServiceFailurePage(err, t('desktop.failedConnectRemote'))
    } finally {
      isBootstrapping = false
      updateTrayMenu()
    }
    return
  }

  try {
    const legacyMigration = await migratePendingLegacyWindowsData()
    if (legacyMigration.completed) {
      console.log('[desktop] migrated legacy Windows Hermes data before starting local services')
    } else if (legacyMigration.retryPending) {
      console.warn(`[desktop] legacy Windows Hermes data migration will retry on the next launch: ${legacyMigration.error || 'unknown error'}`)
    }
    await migratePendingRuntimeRoot(updateSplash)
    repairUpdatedDesktopRuntimeLaunchers()
    const selectedSource = source || envRuntimeDownloadSource()
    const runtimeUrlOverride = !!process.env.HERMES_DESKTOP_RUNTIME_URL?.trim()
    const manifestOverride = !!process.env.HERMES_DESKTOP_RUNTIME_MANIFEST_URL?.trim()
    const forceUpdate = !!process.env.HERMES_DESKTOP_RUNTIME_FORCE_UPDATE
    const runtimeReady = isDesktopRuntimeReady()
    const needsRuntimeWork = !runtimeReady || forceUpdate || runtimeUrlOverride || manifestOverride
    const explicitRuntimeRequest = !!selectedSource || forceUpdate || runtimeUrlOverride || manifestOverride

    // Runtime setup is managed in Studio now. A normal desktop launch must
    // reach the Web UI first so it can detect an existing CLI before offering
    // the Runtime manager. Preserve explicit automation overrides for builds
    // and unattended installations.
    if (needsRuntimeWork && explicitRuntimeRequest) {
      await ensureDesktopRuntime(updateSplash, selectedSource)
    }
    if (isDesktopRuntimeReady()) {
      writeActiveRuntimeVersion()
      await installPackagedCommandShims()
    }
  } catch (err) {
    console.error('Failed to prepare Hermes runtime:', err)
    // Keep Studio available so Runtime recovery can happen from Agent Manager.
  }

  try {
    updateSplash({ stage: 'resolve', message: t('desktop.startingLocalServices') })
    const url = await startWebUiServer(PORT)
    serverUrl = url
    updateTrayMenu()
    if (mainWindow) await mainWindow.loadURL(mainRouteUrl() || url)
    if (!START_HIDDEN) showMainWindow()
    await openPendingProviderImport(true)
    await loadPetWindowRoute()
  } catch (err) {
    console.error('Failed to start Web UI server:', err)
    serverUrl = null
    await loadServiceFailurePage(err)
  } finally {
    isBootstrapping = false
  }
}

async function loadServiceFailurePage(error: unknown, title = t('desktop.failedStartServices')): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const msg = escapeHtml(String(error instanceof Error ? error.message : error))
  const pageBackground = process.platform === 'win32' ? 'transparent' : '#1a1a1a'
  // Electron can retain the splash screen's drag region across navigation.
  const html = `<html><head><style>
    button {
      padding: 8px 14px;
      cursor: pointer;
      -webkit-app-region: no-drag;
    }
  </style></head><body style="margin:0;font-family:system-ui;background:${pageBackground};color:#eee">
    <main style="min-height:100vh;padding:32px;background:#1a1a1a;box-sizing:border-box">
      <h2>${escapeHtml(title)}</h2>
      <pre style="white-space:pre-wrap;color:#f88">${msg}</pre>
      <button id="retry">Retry</button>
      ${activeRemoteServerUrl ? `<button id="open-local">${escapeHtml(t('desktop.openLocal'))}</button><p id="open-error"></p>` : ''}
      <script>
        document.getElementById('retry').addEventListener('click', async function () {
          this.disabled = true
          try { await window.hermesDesktop.retryBootstrap() } finally { this.disabled = false }
        })
        document.getElementById('open-local')?.addEventListener('click', async function () {
          this.disabled = true
          document.getElementById('open-error').textContent = ''
          try { await window.hermesDesktop.remoteDevices.open(null) }
          catch {
            document.getElementById('open-error').textContent = ${JSON.stringify(t('desktop.openDeviceFailed'))}
          } finally { this.disabled = false }
        })
      </script>
    </main>
  </body></html>`
  serviceFailurePageUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
  await mainWindow.loadURL(serviceFailurePageUrl).catch(loadError => {
    console.error('[desktop] failed to display Web UI failure page:', loadError)
  })
  nativeDeviceSwitcher?.setVisible(true)
}

async function recoverUnexpectedWebUiExit(details: { code: number | null; signal: NodeJS.Signals | null }): Promise<void> {
  if (appLifecycle.isQuitting) return
  studioNetwork.stop()
  serverUrl = null
  updateTrayMenu()

  const now = Date.now()
  if (now - unexpectedWebUiExitWindowStartedAt > FAILURE_RECOVERY_WINDOW_MS) {
    unexpectedWebUiExitWindowStartedAt = now
    unexpectedWebUiExitCount = 0
  }
  unexpectedWebUiExitCount += 1
  const error = new Error(`Web UI server exited unexpectedly code=${details.code} signal=${details.signal}`)
  if (unexpectedWebUiExitCount > 1 || isBootstrapping) {
    await loadServiceFailurePage(error)
    return
  }

  console.warn('[desktop] restarting Web UI once after an unexpected exit')
  await new Promise(resolveDelay => setTimeout(resolveDelay, 500))
  await bootstrap()
  if (!serverUrl) await loadServiceFailurePage(error)
}

ipcMain.handle('hermes-desktop:get-token', () => {
  // The shared token authorizes the locally spawned server only. Never hand
  // it to a remote page: it is useless there and would leak desktop state.
  return activeRemoteServerUrl ? '' : getToken()
})
ipcMain.handle('hermes-desktop:restart-app', event => {
  requireDesktopUpdaterSender(event)
  if (activeRemoteServerUrl) throw new Error('Remote service restarts must be requested from the remote server')
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('Desktop restart can only be requested from the main window')
  }
  return scheduleAppRestart()
})
const studioNetwork = registerStudioNetwork(webUiHome(), () => ({
  contents: mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null,
  localURL: activeRemoteServerUrl || isResettingLogin || appLifecycle.isQuitting ? null : serverUrl,
}), desktopRemoteDevices, deviceLogins)
setDeviceQueryHandler(studioNetwork.queryDevices, studioNetwork.resetTerminals)
registerRemoteDevicesIpc(desktopRemoteDevices, () => ({
  mainContents: mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null,
  serverUrl,
  recoveryUrl: serviceFailurePageUrl,
  onChanged: () => nativeDeviceSwitcher?.refresh(),
}))
ipcMain.handle('hermes-desktop:open-chat-window', (event, sessionId?: unknown, profile?: unknown) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('Chat windows can only be opened from the main window')
  }
  return openChatWindow(sessionId, profile)
})

function isTrustedDesktopWindowSender(sender: WebContents): boolean {
  const windows = [mainWindow, petWindow, ...chatWindows.values()]
  return windows.some(window => window && !window.isDestroyed() && window.webContents === sender)
}

function requireDesktopUpdaterSender(event: IpcMainInvokeEvent): void {
  if (!isTrustedDesktopWindowSender(event.sender)
    || event.senderFrame !== event.sender.mainFrame
    || !isTrustedDesktopAppUrl(event.senderFrame?.url || '', serverUrl)) {
    throw new Error('Desktop updates can only be controlled from a Studio window')
  }
}

function studioChatWindow(event: IpcMainInvokeEvent): BrowserWindow {
  const target = BrowserWindow.fromWebContents(event.sender)
  if (!target || (target !== mainWindow && ![...chatWindows.values()].includes(target))
    || event.senderFrame !== event.sender.mainFrame
    || !isTrustedDesktopAppUrl(event.senderFrame?.url || '', serverUrl)) {
    throw new Error('This operation requires a Studio chat window')
  }
  return target
}

registerMessageSelectionContextMenuIpc(studioChatWindow)

registerComputerUsePermissionsIpc(event => {
  studioChatWindow(event)
  if (activeRemoteServerUrl) throw new Error('Computer Use permissions belong to the remote host')
})

ipcMain.handle('hermes-desktop:screenshot-capture-region', (event, request?: unknown) => {
  const target = studioChatWindow(event)
  const parsed = parseScreenshotRequest(request)
  const windows = [mainWindow, petWindow, ...chatWindows.values()].filter((window): window is BrowserWindow => !!window)
  return captureRegionScreenshot(target, parsed, windows, () => {
    if (windowFadeTimer) {
      cancelWindowFade()
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setOpacity(1)
    }
  })
})
ipcMain.handle('hermes-desktop:screenshot-cancel', (event, requestId?: unknown) => {
  studioChatWindow(event)
  return typeof requestId === 'string' && cancelRegionScreenshot(event.sender.id, requestId)
})
ipcMain.handle('hermes-desktop:screenshot-capabilities', event => {
  studioChatWindow(event)
  return getScreenshotCapabilities()
})

function screenshotShortcutTargetId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(value)) throw new Error('Invalid screenshot shortcut target')
  return value
}

ipcMain.handle('hermes-desktop:screenshot-shortcut-get', event => {
  studioChatWindow(event)
  return screenshotShortcut.getState()
})
ipcMain.handle('hermes-desktop:screenshot-shortcut-save', (event, input: unknown) => {
  studioChatWindow(event)
  return screenshotShortcut.save(input, screenshotEnvironment().hideWindows)
})
ipcMain.handle('hermes-desktop:screenshot-shortcut-target', (event, id: unknown, active: unknown) => {
  studioChatWindow(event)
  const targetId = screenshotShortcutTargetId(id)
  if (active !== true && active !== false && active !== null) throw new Error('Invalid screenshot shortcut target state')
  const owner = event.sender.id
  if (!screenshotShortcutOwners.has(owner)) {
    screenshotShortcutOwners.add(owner)
    const clear = () => { screenshotShortcutTargets.release(owner); screenshotShortcut.releaseOwner(owner) }
    event.sender.on('render-process-gone', clear)
    event.sender.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) clear() })
    event.sender.once('destroyed', () => { clear(); screenshotShortcutOwners.delete(owner) })
  }
  if (active === null) {
    screenshotShortcutTargets.release(owner, targetId)
    screenshotShortcut.setEditing(`${owner}:${targetId}`, false)
  } else screenshotShortcutTargets.claim(owner, targetId, active)
  return true
})
ipcMain.handle('hermes-desktop:screenshot-shortcut-editing', (event, id: unknown, editing: unknown) => {
  studioChatWindow(event)
  if (typeof editing !== 'boolean') throw new Error('Invalid screenshot shortcut editor state')
  return screenshotShortcut.setEditing(`${event.sender.id}:${screenshotShortcutTargetId(id)}`, editing)
})

ipcMain.handle('hermes-desktop:update-get-state', event => {
  requireDesktopUpdaterSender(event)
  return getDesktopUpdateState()
})
ipcMain.handle('hermes-desktop:update-cancel', event => {
  requireDesktopUpdaterSender(event)
  return cancelDesktopUpdateDownload()
})
ipcMain.handle('hermes-desktop:update-download', event => {
  requireDesktopUpdaterSender(event)
  if (process.env[DEVICE_INSTANCE_ENV]) throw new Error('Update from the primary Desktop instance')
  return downloadDesktopUpdate()
})
ipcMain.handle('hermes-desktop:update-install', event => {
  requireDesktopUpdaterSender(event)
  if (process.env[DEVICE_INSTANCE_ENV]) throw new Error('Update from the primary Desktop instance')
  return installDesktopUpdate()
})

function broadcastDesktopUpdateState(state: DesktopUpdateState): void {
  for (const target of [mainWindow, ...chatWindows.values()]) {
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) continue
    try {
      target.webContents.send(DESKTOP_UPDATE_STATE_CHANNEL, state)
    } catch (err) {
      console.warn('[updater] failed to notify desktop window:', err)
    }
  }
}

ipcMain.handle('hermes-desktop:open-external-url', async (event, url?: unknown) => {
  if (!isTrustedDesktopWindowSender(event.sender)) {
    throw new Error('External URLs can only be opened from a Hermes desktop window')
  }
  const externalUrl = normalizeExternalHttpUrl(url)
  if (!externalUrl) return false

  try {
    await shell.openExternal(externalUrl)
    return true
  } catch {
    return false
  }
})

function browserForEvent(event: IpcMainInvokeEvent): BrowserManager {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) throw new Error('Desktop browser IPC is only available to the main window')
  if (!browserManager) throw new Error('Desktop browser is still starting')
  return browserManager
}

// The authenticated main renderer gets a capability in local and remote mode,
// never the local broker's secrets. Server-side user/Profile checks select it.
let remoteBrowserGrantCleanup: (() => void) | null = null
let remoteBrowserGrantGeneration = 0
let remoteBrowserGrant: { clientId: string; token: string; endpoint: string; studioUrl: string } | null = null
function revokeRemoteBrowserGrant(notify = true): void {
  remoteBrowserGrantCleanup?.(); remoteBrowserGrantCleanup = null
  remoteBrowserGrantGeneration++
  if (remoteBrowserGrant) browserBroker?.revokeClient(remoteBrowserGrant.clientId)
  remoteBrowserGrant = null
  if (notify && mainWindow && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send('hermes-desktop:browser-remote-control-state', false)
}
ipcMain.handle('hermes-desktop:browser-remote-control', async (event, enable: unknown) => {
  browserForEvent(event)
  const studioUrl = browserRelayDocument(event.senderFrame?.url || '', serverUrl, event.senderFrame === event.sender.mainFrame)
  if (enable !== true) { revokeRemoteBrowserGrant(); return false }
  if (!browserBroker || !mainWindow) throw new Error('Desktop browser is unavailable')
  revokeRemoteBrowserGrant(false)
  const generation = remoteBrowserGrantGeneration
  const owner = mainWindow.webContents
  const remoteUrl = activeRemoteServerUrl
  // The authenticated renderer owns this connection. Do not prompt twice.
  if (owner.isDestroyed()) return false
  // Hash/router changes and subframe navigation do not replace the trusted
  // Studio document. Revoke only when its top-level document is replaced.
  const navigation = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
    if (revokesRemoteBrowserGrant(inPlace, mainFrame)) revokeRemoteBrowserGrant()
  }
  owner.on('did-start-navigation', navigation)
  const gone = () => revokeRemoteBrowserGrant()
  owner.once('render-process-gone', gone)
  owner.once('destroyed', gone)
  remoteBrowserGrantCleanup = () => { owner.removeListener('did-start-navigation', navigation); owner.removeListener('render-process-gone', gone); owner.removeListener('destroyed', gone) }
  const descriptor = await browserBroker.start()
  const url = new URL(descriptor.endpoint); url.pathname = '/v1/session'
  const registration = await fetch(url, {
    method: 'POST', headers: { Authorization: `Bearer ${descriptor.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'remote-device-relay' }), signal: AbortSignal.timeout(5000),
  })
  const session = await registration.json() as { client_id: string; session_token: string }
  if (!registration.ok || !session.client_id || !session.session_token) throw new Error('Browser relay registration failed')
  if (generation !== remoteBrowserGrantGeneration || owner.isDestroyed() || mainWindow?.webContents !== owner || activeRemoteServerUrl !== remoteUrl || serverUrl !== studioUrl) { browserBroker?.revokeClient(session.client_id); return false }
  remoteBrowserGrant = { clientId: session.client_id, token: session.session_token, endpoint: descriptor.endpoint, studioUrl }
  return true
})
ipcMain.handle('hermes-desktop:browser-remote-request', async (event, input: unknown) => {
  browserForEvent(event)
  const studioUrl = browserRelayDocument(event.senderFrame?.url || '', serverUrl, event.senderFrame === event.sender.mainFrame)
  const grant = remoteBrowserGrant
  if (!grant || grant.studioUrl !== studioUrl) throw new Error('Desktop browser remote control has not been authorized')
  const response = await fetch(grant.endpoint, {
    method: 'POST', headers: { Authorization: `Bearer ${grant.token}`, 'Content-Type': 'application/json', 'X-Hermes-Browser-Client': grant.clientId },
    body: JSON.stringify(input), signal: AbortSignal.timeout(300_000),
  })
  const result = await response.json() as { error?: string }
  if (grant !== remoteBrowserGrant) throw new Error('Desktop browser permission was revoked')
  if (!response.ok) throw new Error(result.error || 'Browser request failed')
  return result
})

ipcMain.handle('hermes-desktop:browser-set-color-scheme', async (event, scheme: unknown) => {
  const manager = browserForEvent(event)
  if (scheme !== 'light' && scheme !== 'dark') throw new Error('Invalid browser color scheme')
  await manager.setColorScheme(scheme)
})
ipcMain.handle('hermes-desktop:browser-get-state', event => browserForEvent(event).state())
ipcMain.handle('hermes-desktop:browser-set-viewport', (event, bounds?: unknown, visible?: unknown) => {
  const input = bounds && typeof bounds === 'object' ? bounds as Partial<BrowserBounds> : {}
  const sanitized: BrowserBounds = {
    x: Number.isFinite(input.x) ? Number(input.x) : 0,
    y: Number.isFinite(input.y) ? Number(input.y) : 0,
    width: Number.isFinite(input.width) ? Number(input.width) : 1,
    height: Number.isFinite(input.height) ? Number(input.height) : 1,
  }
  return browserForEvent(event).setViewport(sanitized, visible === true)
})
ipcMain.handle('hermes-desktop:browser-create-tab', (event, url?: unknown, activate?: unknown) => browserForEvent(event).createTab(typeof url === 'string' ? url : 'about:blank', activate !== false))
ipcMain.handle('hermes-desktop:browser-create-html-preview-tab', (event, html?: unknown, title?: unknown, activate?: unknown) => (
  browserForEvent(event).createHtmlPreviewTab(
    typeof html === 'string' ? html : '',
    typeof title === 'string' ? title : '',
    activate !== false,
  )
))
ipcMain.handle('hermes-desktop:browser-close-tab', (event, tabId?: unknown) => browserForEvent(event).closeTab(String(tabId || '')))
ipcMain.handle('hermes-desktop:browser-activate-tab', (event, tabId?: unknown) => browserForEvent(event).activateTab(String(tabId || '')))
ipcMain.handle('hermes-desktop:browser-navigate', (event, tabId?: unknown, url?: unknown) => {
  const manager = browserForEvent(event)
  browserBroker?.revokeTab(String(tabId || ''))
  return manager.navigate(String(tabId || ''), String(url || ''))
})
ipcMain.handle('hermes-desktop:browser-navigation-action', (event, tabId?: unknown, action?: unknown) => {
  if (action !== 'back' && action !== 'forward' && action !== 'reload' && action !== 'stop') throw new Error('Invalid browser navigation action')
  const manager = browserForEvent(event)
  browserBroker?.revokeTab(String(tabId || ''))
  return manager.navigationAction(String(tabId || ''), action)
})
ipcMain.handle('hermes-desktop:browser-create-profile', (event, input?: unknown) => {
  const value = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  const proxyMode = value.proxyMode === 'direct' || value.proxyMode === 'system' || value.proxyMode === 'fixed_servers' ? value.proxyMode : 'system'
  return browserForEvent(event).createProfile({
    name: String(value.name || ''),
    rootDirectory: String(value.rootDirectory || ''),
    proxyMode,
    proxyRules: String(value.proxyRules || ''),
  })
})
ipcMain.handle('hermes-desktop:browser-choose-profile-root-directory', (event, defaultPath?: unknown) => (
  browserForEvent(event).chooseProfileRootDirectory(typeof defaultPath === 'string' ? defaultPath : undefined)
))
ipcMain.handle('hermes-desktop:browser-rename-profile', (event, profileId?: unknown, name?: unknown) => browserForEvent(event).renameProfile(String(profileId || ''), String(name || '')))
ipcMain.handle('hermes-desktop:browser-profile-switch-impact', event => browserForEvent(event).profileSwitchImpact())
ipcMain.handle('hermes-desktop:browser-switch-profile', (event, profileId?: unknown, force?: unknown) => {
  const manager = browserForEvent(event)
  browserBroker?.revokeAll()
  return manager.switchProfile(String(profileId || ''), force === true)
})
ipcMain.handle('hermes-desktop:browser-update-profile', (event, profileId?: unknown, input?: unknown) => {
  const value = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  return browserForEvent(event).updateProfile(String(profileId || ''), {
    ...(typeof value.rootDirectory === 'string' ? { rootDirectory: value.rootDirectory } : {}),
    ...(value.proxyMode === 'direct' || value.proxyMode === 'system' || value.proxyMode === 'fixed_servers'
      ? { proxyMode: value.proxyMode }
      : {}),
    ...(typeof value.proxyRules === 'string' ? { proxyRules: value.proxyRules } : {}),
    ...(typeof value.askBeforeDownload === 'boolean' ? { askBeforeDownload: value.askBeforeDownload } : {}),
    ...(value.downloadConflictPolicy === 'ask' || value.downloadConflictPolicy === 'uniquify'
      ? { downloadConflictPolicy: value.downloadConflictPolicy }
      : {}),
  })
})
ipcMain.handle('hermes-desktop:browser-delete-profile', (event, profileId?: unknown) => browserForEvent(event).deleteProfile(String(profileId || '')))
ipcMain.handle('hermes-desktop:browser-clear-profile-data', (event, profileId?: unknown, kind?: unknown) => {
  if (kind !== 'cache' && kind !== 'site-data' && kind !== 'permission-audit') throw new Error('Invalid browser data type')
  const manager = browserForEvent(event)
  browserBroker?.revokeAll()
  return manager.clearProfileData(String(profileId || ''), kind)
})
ipcMain.handle('hermes-desktop:browser-cancel-download', (event, downloadId?: unknown) => (
  browserForEvent(event).cancelDownload(String(downloadId || ''))
))
ipcMain.handle('hermes-desktop:browser-refresh-downloads', event => browserForEvent(event).refreshDownloads())
ipcMain.handle('hermes-desktop:browser-download-action', (event, downloadId: unknown, action: unknown) => {
  if (typeof downloadId !== 'string' || !['open', 'reveal', 'remove', 'trash'].includes(String(action))) throw new Error('Invalid download action')
  return browserForEvent(event).downloadAction(downloadId, action as 'open' | 'reveal' | 'remove' | 'trash')
})
ipcMain.handle('hermes-desktop:browser-take-over', (event, tabId?: unknown) => {
  browserForEvent(event)
  browserBroker?.revokeTab(String(tabId || ''))
  return true
})
ipcMain.handle('hermes-desktop:browser-annotate', (event, tabId?: unknown, mode?: unknown) => {
  if (mode !== 'element' && mode !== 'region') throw new Error('Invalid browser annotation mode')
  const manager = browserForEvent(event)
  browserBroker?.revokeTab(String(tabId || ''))
  return manager.annotate(String(tabId || ''), mode)
})
ipcMain.handle('hermes-desktop:browser-cancel-annotation', (event, tabId?: unknown) => browserForEvent(event).cancelAnnotation(String(tabId || '')))
ipcMain.handle('hermes-desktop:browser-update-annotation-note', (event, tabId?: unknown, marker?: unknown, note?: unknown) => {
  const value = Number(marker)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid browser annotation marker')
  return browserForEvent(event).updateAnnotationNote(String(tabId || ''), value, String(note || '').slice(0, 500))
})
ipcMain.handle('hermes-desktop:browser-capture-annotations', (event, tabId?: unknown) => browserForEvent(event).captureAnnotations(String(tabId || '')))
ipcMain.handle('hermes-desktop:browser-clear-annotations', (event, tabId?: unknown) => browserForEvent(event).clearAnnotations(String(tabId || '')))
ipcMain.handle('hermes-desktop:browser-remove-annotation', (event, tabId?: unknown, marker?: unknown) => browserForEvent(event).removeAnnotation(String(tabId || ''), Number(marker)))
ipcMain.handle('hermes-desktop:select-runtime-directory', async (event, defaultPath?: unknown) => {
  requireDesktopUpdaterSender(event)
  if (activeRemoteServerUrl) throw new Error('Runtime directories belong to the remote host')
  const options: OpenDialogOptions = {
    properties: ['openDirectory'],
    defaultPath: typeof defaultPath === 'string' && defaultPath.trim()
      ? defaultPath.trim()
      : runtimeStorageRoot(),
  }
  const result = mainWindow && !mainWindow.isDestroyed()
    ? await dialog.showOpenDialog(mainWindow, options)
    : await dialog.showOpenDialog(options)
  return result.canceled ? null : result.filePaths[0] || null
})
ipcMain.handle('hermes-desktop:get-window-state', event => {
  return windowState(BrowserWindow.fromWebContents(event.sender))
})
ipcMain.handle('hermes-desktop:window-control', (event, action?: unknown) => {
  const target = BrowserWindow.fromWebContents(event.sender)
  if (action !== 'minimize' && action !== 'toggle-maximize' && action !== 'close') return windowState(target)
  return handleWindowControl(target, action)
})
ipcMain.handle('hermes-desktop:get-pet-window-state', () => petWindowState())
ipcMain.handle('hermes-desktop:set-pet-window-bounds', (_event, bounds?: unknown) => {
  const nextBounds = sanitizePetWindowBounds(bounds)
  if (!nextBounds) return petWindowState()
  const target = ensurePetWindow()
  target.setBounds(nextBounds, false)
  return petWindowState()
})
ipcMain.handle('hermes-desktop:set-pet-window-visible', async (_event, visible?: unknown) => {
  if (visible === false) {
    if (!petWindow || petWindow.isDestroyed()) return petWindowState()
    petWindow.hide()
    return petWindowState()
  }
  const fromPetWindow = !!petWindow && !petWindow.isDestroyed() && _event.sender === petWindow.webContents
  await loadPetWindowRoute()
  const target = ensurePetWindow()
  if (!fromPetWindow) target.webContents.send(PET_WINDOW_REFRESH_CHANNEL)
  target.showInactive()
  return petWindowState()
})
function resolveNotificationIcon(icon: unknown): string {
  if (typeof icon !== 'string') return desktopIcon()
  const normalized = icon.trim().replace(/^\/+/, '')
  if (!normalized || normalized.includes('..')) return desktopIcon()

  const candidates = [
    join(webuiDir(), 'dist', 'client', normalized),
    join(webuiDir(), 'dist', normalized),
    join(webuiDir(), 'packages', 'client', 'public', normalized),
    join(webuiDir(), normalized),
  ]
  return candidates.find(candidate => existsSync(candidate)) || desktopIcon()
}

function safeNotificationClickUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return (value === '/person' || value.startsWith('/hermes/')) && !value.includes('..') && !value.includes('\\') ? value : null
}

ipcMain.handle('hermes-desktop:notify-completion', (_event, payload?: { title?: unknown; body?: unknown; icon?: unknown; tag?: unknown; clickUrl?: unknown }) => {
  const supported = Notification.isSupported()
  if (!supported) {
    console.warn('[desktop-notification] Electron notifications are not supported on this system')
    return false
  }

  const title = typeof payload?.title === 'string' && payload.title.trim()
    ? payload.title.trim()
    : 'Ekko Studio'
  const body = typeof payload?.body === 'string' ? payload.body.trim().slice(0, 240) : ''
  const icon = resolveNotificationIcon(payload?.icon)
  const clickUrl = safeNotificationClickUrl(payload?.clickUrl)
  const notification = new Notification({
    title,
    body,
    icon,
    silent: false,
  })
  activeNotifications.add(notification)
  const releaseNotification = () => {
    activeNotifications.delete(notification)
  }
  notification.on('click', () => {
    releaseNotification()
    if (clickUrl && mainWindow && !mainWindow.isDestroyed()) {
      const target = webUiHashUrl(clickUrl)
      if (target) {
        void mainWindow.loadURL(target)
          .catch(error => console.warn('[desktop-notification] failed to open notification target', error))
          .finally(showMainWindow)
      } else showMainWindow()
      return
    }
    showMainWindow()
  })
  notification.on('close', releaseNotification)
  notification.on('failed', (_event, error) => {
    console.warn('[desktop-notification] notification failed', error)
    releaseNotification()
  })
  notification.show()
  return true
})
ipcMain.handle('hermes-desktop:retry-bootstrap', async (_event, source?: RuntimeDownloadSource) => {
  if (serverUrl) {
    await mainWindow?.loadURL(mainRouteUrl() || serverUrl)
    return
  }
  const selectedSource = source === 'cf' || source === 'github' ? source : undefined
  await mainWindow?.loadURL(splashHtml(t('runtime.downloading')))
  await bootstrap(selectedSource)
})

let installationCoordinator: InstallationCoordinator | null = null
async function runDesktopApp() {
  if (QUIT_EXISTING) {
    // The installer waits for this control process. It must notify the
    // existing instance without joining or recovering the installation.
    app.requestSingleInstanceLock({ quit: true })
    quitApp()
    return
  }
  installationCoordinator = new InstallationCoordinator(process.execPath)
  try { installationCoordinator.register(app.getVersion()) } catch (error) {
    if (!(error instanceof Error) || error.message !== 'DESKTOP_INSTALLATION_IN_PROGRESS') throw error
    await app.whenReady()
    const choice = await dialog.showMessageBox({ type: 'warning', title: 'Ekko Studio',
      message: t('update.interrupted'), buttons: [t('common.cancel'), t('update.recoverInterrupted')], defaultId: 0, cancelId: 0 })
    if (choice.response !== 1) { app.quit(); return }
    installationCoordinator.recoverInterruptedInstall()
    installationCoordinator.register(app.getVersion())
  }
  app.once('will-quit', () => installationCoordinator?.release())
  pendingProviderImport = providerImportFromArgs(process.argv)
  app.on('open-url', (event, url) => {
    const data = providerImportPayload(url)
    if (!data) return
    event.preventDefault()
    pendingProviderImport = data
    if (app.isReady() && (!mainWindow || mainWindow.isDestroyed())) void createWindow()
    else void openPendingProviderImport()
  })
  setWebUiRestartRequestHandler(() => {
    // Leave enough time for the authenticated relay HTTP request to flush its 202 response.
    scheduleAppRestart(250)
  })
  setWebUiUnexpectedExitHandler(details => {
    void recoverUnexpectedWebUiExit(details)
  })
  const gotLock = app.requestSingleInstanceLock()
  if (!gotLock) {
    quitApp()
    return
  }

  app.on('second-instance', (_event, argv, _workingDirectory, additionalData) => {
    if (argv.includes('--quit') || hasQuitRequest(additionalData)) {
      quitApp()
      return
    }
    const data = providerImportFromArgs(argv)
    if (data) {
      pendingProviderImport = data
      void openPendingProviderImport()
    }
    showMainWindow()
  })

  // Preserve Electron's same-userData delivery of --quit and provider imports.
  // The device guard additionally deduplicates different userData directories.
  const releaseDevice = await ownDeviceWindow(
    deviceWindowEndpoint(process.env.EKKO_STUDIO_DEVICE_ROOT || webUiHome(), activeRemoteServerUrl),
    () => { if (mainWindow) showMainWindow();else app.once('browser-window-created', () => setTimeout(showMainWindow, 100)) },
  )
  if (!releaseDevice) { app.quit();return }
  app.once('will-quit', releaseDevice)

  app.whenReady().then(async () => {
    if (app.isPackaged && !process.env[DEVICE_INSTANCE_ENV]) {
      try {
        if (!app.setAsDefaultProtocolClient(PROVIDER_IMPORT_SCHEME)) {
          console.warn('[desktop] provider import protocol registration was unavailable')
        }
      } catch {
        console.warn('[desktop] provider import protocol registration failed')
      }
    }

    // Drop the default File/Edit/View/Window menu on Windows/Linux. The web
    // UI provides its own in-page controls, so the native menu bar is just
    // visual clutter. macOS keeps a menu (system requirement) but Electron's
    // default is fine there.
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
    try {
      if (!process.env[DEVICE_INSTANCE_ENV]) migrateWindowsLoginItem(app, APP_USER_MODEL_ID)
    } catch (error) {
      console.warn('[desktop] failed to migrate the Windows login item:', error)
    }
    try {
      if (!process.env[DEVICE_INSTANCE_ENV]) refreshLinuxLoginItem(app)
    } catch (error) {
      console.warn('[desktop] failed to refresh the Linux login item:', error)
    }
    installMicrophonePermissionHandler()
    createTray()
    await createWindow()
    if (!process.env[DEVICE_INSTANCE_ENV]) screenshotShortcut.restore(screenshotEnvironment().hideWindows)
    void warmScreenshotEditor().catch(error => console.warn('[screenshot] could not preload editor:', error))
    app.once('will-quit', disposeScreenshotOverlays)
    app.once('will-quit', () => screenshotShortcut.dispose())
    await initializeDesktopBrowser().catch(error => {
      console.error('[desktop-browser] failed to initialize:', error)
    })
    void bootstrap()
    if (!process.env[DEVICE_INSTANCE_ENV]) initAutoUpdater({
      acquireInstall: targetVersion => {
        if (!installationCoordinator) throw new Error('Desktop installation coordination is unavailable')
        try { return installationCoordinator.beginInstall(targetVersion) } catch (error) {
          if (error instanceof Error && error.message === 'DESKTOP_OTHER_DEVICE_WINDOWS_OPEN') throw new Error(t('update.otherDevicesOpen'))
          throw error
        }
      },
      beforeQuitAndInstall: prepareAppShutdown,
      onInstallFailure: async () => {
        await prepareAppShutdown()
        app.relaunch()
        appLifecycle.finalizeExit(0)
      },
      onStateChange: broadcastDesktopUpdateState,
      onShowProgress: showMainWindow,
    })
    app.on('activate', () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        void createWindow()
      } else if (mainWindow) {
        showMainWindow()
      }
    })
  }).catch(error => {
    console.error('[desktop] failed during Electron startup:', error)
    dialog.showErrorBox('Ekko Studio', String(error instanceof Error ? error.message : error))
    quitApp()
  })

  app.on('window-all-closed', () => {
    if (appLifecycle.isQuitting && process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', async (e) => {
    if (!appLifecycle.isQuitting && process.platform !== 'darwin') {
      e.preventDefault()
      mainWindow?.hide()
      updateTrayMenu()
      return
    }
    e.preventDefault()
    try {
      await prepareAppShutdown()
    } finally {
      appLifecycle.finalizeExit(0)
    }
  })
}

const hermesCliArgs = parseHermesCliArgs(process.argv)
if (hermesCliArgs) {
  runBundledHermesCli(hermesCliArgs)
    .then(code => app.exit(code))
    .catch(err => {
      console.error(`Failed to run bundled Hermes CLI: ${err instanceof Error ? err.message : String(err)}`)
      app.exit(1)
    })
} else {
  void runDesktopApp().catch(error => { console.error(error); app.quit() })
}
