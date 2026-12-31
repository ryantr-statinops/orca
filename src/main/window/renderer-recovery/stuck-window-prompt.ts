import { app, dialog, type BrowserWindow } from 'electron'
import { QUIT_RENDERER_ACK_TIMEOUT_MS } from '#shared/app-lifecycle/shutdown/quit-teardown-deadline'
import { translateMain } from '../../i18n/main-i18n'
import { mainProcessState } from '../../startup/main-process-state'
import {
  installedBundleRestart,
  isQuittingOrUpdating
} from '../../startup/quit/installed-bundle-restart'
import { isWindowShownAndVisible } from '../visibility/main-window-visibility'

const stuckWindows = new WeakSet<BrowserWindow>()
// A restart covers every window, so one question at a time is enough.
let openPrompt: { window: BrowserWindow; controller: AbortController } | null = null

/** Remembers whether `window` answers; the caller decides when to ask. */
export function trackStuckWindow(window: BrowserWindow): void {
  const contents = window.webContents
  const clear = (): void => clearStuckWindow(window)
  window.on('unresponsive', () => stuckWindows.add(window))
  window.on('responsive', clear)
  window.on('closed', clear)
  contents.on('render-process-gone', clear)
  contents.on('did-start-navigation', (details) => {
    if (details?.isMainFrame && !details.isSameDocument) {
      clear()
    }
  })
}

export function clearStuckWindow(window: BrowserWindow): void {
  stuckWindows.delete(window)
  if (openPrompt?.window === window) {
    openPrompt.controller.abort()
  }
}

/** Asks about a window that did not answer a close in time. */
export function askAboutUnansweredClose(window: BrowserWindow): void {
  stuckWindows.add(window)
  void askAboutStuckWindow(window)
}

/** For a close with no acknowledgement of its own: any script answer shows the page is alive. */
export function askUnlessWindowAnswers(window: BrowserWindow): void {
  const timer = setTimeout(() => askAboutUnansweredClose(window), QUIT_RENDERER_ACK_TIMEOUT_MS)
  const answered = (): void => {
    clearTimeout(timer)
    clearStuckWindow(window)
  }
  void window.webContents.mainFrame.executeJavaScript('1').then(answered, answered)
}

/** True when the window is known to be stuck and the question took the place of the close. */
export function askInsteadOfClosing(window: BrowserWindow): boolean {
  if (!stuckWindows.has(window)) {
    return false
  }
  if (window.isMinimized()) {
    window.restore()
  }
  void askAboutStuckWindow(window)
  return openPrompt !== null
}

/** Keep Waiting asks again only on the next `unresponsive`, which Chromium sends after new input. */
export async function askAboutStuckWindow(window: BrowserWindow): Promise<void> {
  if (
    openPrompt ||
    !stuckWindows.has(window) ||
    !isWindowShownAndVisible(window) ||
    window.webContents.isDevToolsOpened() ||
    mainProcessState.isServeMode ||
    isQuittingOrUpdating()
  ) {
    return
  }
  const controller = new AbortController()
  const dismiss = (): void => controller.abort()
  openPrompt = { window, controller }
  app.once('before-quit', dismiss)
  try {
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning',
      buttons: [
        translateMain('rendererRecovery.restart', 'Restart Orca'),
        translateMain('stuckWindow.keepWaiting', 'Keep Waiting')
      ],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: 'Orca',
      message: translateMain('stuckWindow.message', "Orca isn't responding"),
      detail: translateMain(
        'stuckWindow.detail',
        'Restarting keeps terminals running, but may interrupt chats and lose unsaved changes.'
      ),
      signal: controller.signal
    })
    if (response === 0 && !isQuittingOrUpdating()) {
      await installedBundleRestart.requestRestart('window-unresponsive')
    }
  } catch (error) {
    console.warn('[window] Could not ask about a stuck window:', error)
  } finally {
    app.removeListener('before-quit', dismiss)
    openPrompt = null
  }
}
