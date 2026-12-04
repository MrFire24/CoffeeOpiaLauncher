/**
 * Core UI functions are initialized in this file. This prevents
 * unexpected errors from breaking the core features. Specifically,
 * actions in this file should not require the usage of any internal
 * modules, excluding dependencies.
 */
// Requirements
const $                              = require('jquery')
const {ipcRenderer, shell, webFrame} = require('electron')
const remote                         = require('@electron/remote')
const isDev                          = require('./assets/js/isdev')
const { LoggerUtil }                 = require('helios-core')
const Lang                           = require('./assets/js/langloader')

const loggerUICore             = LoggerUtil.getLogger('UICore')
const loggerAutoUpdater        = LoggerUtil.getLogger('AutoUpdater')

// Log deprecation and process warnings.
process.traceProcessWarnings = true
process.traceDeprecation = true

// Disable eval function.
window.eval = global.eval = function () {
    throw new Error('Sorry, this app does not support window.eval().')
}

// Display warning when devtools window is opened.
remote.getCurrentWebContents().on('devtools-opened', () => {
    console.log('%cThe console is dark and full of terrors.', 'color: white; -webkit-text-stroke: 4px #a02d2a; font-size: 60px; font-weight: bold')
    console.log('%cIf you\'ve been told to paste something here, you\'re being scammed.', 'font-size: 16px')
    console.log('%cUnless you know exactly what you\'re doing, close this window.', 'font-size: 16px')
})

// Disable zoom, needed for darwin.
webFrame.setZoomLevel(0)
webFrame.setVisualZoomLevelLimits(1, 1)

// Initialize auto updates in production environments.
let updateCheckListener
// LastShot 2026-12-04: the check now starts at page load, so it can finish BEFORE the fatal-startup overlay exists;
// uibinder.showFatalStartupError reads this to show "update & restart" / the status / re-check (see there).
let launcherUpdateState = null // null | 'checking' | 'available' | 'downloaded' | 'none' | 'error'
let launcherUpdateInfo = null
// LastShot 2026-12-04 (юзер: «не нужно скачивать обнову раньше, чем пользователь захочет, главное вовремя показать, что она
// есть, до того как он нажмёт „Начать“»): autoDownload = false (index.js). A found update lights the landing button at once;
// the click downloads it and installs+restarts as soon as it is downloaded.
let launcherUpdateInstallRequested = false

/** Landing "update" button: text, enabled, click handler (null keeps the old one). */
function setLandingUpdateButton(text, enabled, handler = null){
    const b = document.getElementById('landingUpdateNow')
    if(b == null) return
    b.style.display = ''
    b.textContent = text
    b.disabled = !enabled
    b.style.cursor = enabled ? 'pointer' : 'default'
    if(handler != null) b.onclick = handler
}

/** The player asked for the launcher update: download it (or install if already downloaded), then restart. */
function requestLauncherUpdate(){
    if(isDev || launcherUpdateInstallRequested) return // already downloading — a second click must not start another
    if(launcherUpdateState === 'downloaded'){
        ipcRenderer.send('autoUpdateAction', 'installUpdateNow')
        return
    }
    if(process.platform === 'darwin' && launcherUpdateInfo?.darwindownload){
        shell.openExternal(launcherUpdateInfo.darwindownload)
        return
    }
    launcherUpdateInstallRequested = true
    setLandingUpdateButton('⏳ Скачиваю обновление лаунчера…', false)
    settingsUpdateButtonStatus(Lang.queryJS('settings.updates.downloadingButton'), true)
    ipcRenderer.send('autoUpdateAction', 'downloadUpdate')
}
if(!isDev){
    ipcRenderer.on('autoUpdateNotification', (event, arg, info) => {
        if(arg === 'checking-for-update') launcherUpdateState = 'checking'
        else if(arg === 'update-available'){ launcherUpdateState = 'available'; launcherUpdateInfo = info }
        else if(arg === 'update-downloaded'){ launcherUpdateState = 'downloaded'; launcherUpdateInfo = info }
        else if(arg === 'update-not-available') launcherUpdateState = 'none'
        else if(arg === 'realerror' && launcherUpdateState !== 'downloaded') launcherUpdateState = 'error'
        switch(arg){
            case 'checking-for-update':
                loggerAutoUpdater.info('Checking for update..')
                if(launcherUpdateInstallRequested) break // 30-min re-check during our download — keep its status
                settingsUpdateButtonStatus(Lang.queryJS('uicore.autoUpdate.checkingForUpdateButton'), true)
                updateFatalErrorStatus(Lang.queryJS('uicore.autoUpdate.fatalCheckingStatus'))
                break
            case 'update-available':
                loggerAutoUpdater.info('New update available', info.version)

                if(process.platform === 'darwin'){
                    info.darwindownload = `https://github.com/MrFire24/CoffeeOpiaLauncher/releases/download/v${info.version}/LastShot-setup-${info.version}-${process.arch === 'arm64' ? 'arm64' : 'x64'}.dmg`
                    launcherUpdateInfo = info
                }
                showUpdateUI(info)
                if(launcherUpdateInstallRequested){
                    // the 30-min re-check while our download runs — keep the "downloading" state
                    break
                }
                populateSettingsUpdateInformation(info)
                setLandingUpdateButton(`🔄 Доступно обновление лаунчера v${info.version} — обновить`, true, requestLauncherUpdate)
                showFatalUpdateAvailable(info)
                break
            case 'update-downloaded':
                loggerAutoUpdater.info('Update ' + info.version + ' ready to be installed.')
                settingsUpdateButtonStatus(Lang.queryJS('uicore.autoUpdate.installNowButton'), false, () => {
                    if(!isDev){
                        ipcRenderer.send('autoUpdateAction', 'installUpdateNow')
                    }
                })
                showUpdateUI(info)
                if(launcherUpdateInstallRequested){
                    // the player already chose to update — install and restart right away
                    setLandingUpdateButton('⏳ Устанавливаю обновление и перезапускаю…', false)
                    ipcRenderer.send('autoUpdateAction', 'installUpdateNow')
                    break
                }
                setLandingUpdateButton(`🔄 Обновить до v${info.version} и перезапустить`, true, requestLauncherUpdate)
                showFatalUpdateReady(info)
                break
            case 'download-progress':
                loggerAutoUpdater.info(`Downloading update.. ${Math.round(info.percent)}%`)
                settingsUpdateButtonStatus(`Загрузка.. ${Math.round(info.percent)}%`, true)
                setLandingUpdateButton(`⏳ Скачиваю обновление лаунчера… ${Math.round(info.percent)}%`, false)
                updateFatalErrorStatus(Lang.queryJS('uicore.autoUpdate.fatalProgressStatus', { percent: Math.round(info.percent) }))
                break
            case 'update-not-available':
                loggerAutoUpdater.info('No new update found.')
                settingsUpdateButtonStatus(Lang.queryJS('uicore.autoUpdate.checkForUpdatesButton'))
                updateFatalErrorStatus(Lang.queryJS('uicore.autoUpdate.fatalNoUpdateStatus'))
                break
            case 'ready':
                updateCheckListener = setInterval(() => {
                    ipcRenderer.send('autoUpdateAction', 'checkForUpdate')
                }, 1800000)
                ipcRenderer.send('autoUpdateAction', 'checkForUpdate')
                break
            case 'realerror':
                if(launcherUpdateInstallRequested){
                    // our download failed — let the player retry instead of a dead "downloading" button
                    launcherUpdateInstallRequested = false
                    launcherUpdateState = 'available'
                    loggerAutoUpdater.error('Launcher update download failed', info)
                    setLandingUpdateButton('⚠ Не удалось скачать обновление лаунчера — повторить', true, requestLauncherUpdate)
                    if(launcherUpdateInfo != null) populateSettingsUpdateInformation(launcherUpdateInfo)
                    updateFatalErrorStatus(Lang.queryJS('uicore.autoUpdate.fatalUpdateErrorStatus'))
                    break
                }
                if(info != null && info.code != null){
                    if(info.code === 'ERR_UPDATER_INVALID_RELEASE_FEED'){
                        loggerAutoUpdater.info('No suitable releases found.')
                        updateFatalErrorStatus(Lang.queryJS('uicore.autoUpdate.fatalNoUpdateStatus'))
                    } else if(info.code === 'ERR_XML_MISSED_ELEMENT'){
                        loggerAutoUpdater.info('No releases found.')
                        updateFatalErrorStatus(Lang.queryJS('uicore.autoUpdate.fatalNoUpdateStatus'))
                    } else {
                        loggerAutoUpdater.error('Error during update check..', info)
                        loggerAutoUpdater.debug('Error Code:', info.code)
                        updateFatalErrorStatus(Lang.queryJS('uicore.autoUpdate.fatalUpdateErrorStatus'))
                    }
                }
                break
            default:
                loggerAutoUpdater.info('Unknown argument', arg)
                break
        }
    })
}

/**
 * Send a notification to the main process changing the value of
 * allowPrerelease. If we are running a prerelease version, then
 * this will always be set to true, regardless of the current value
 * of val.
 * 
 * @param {boolean} val The new allow prerelease value.
 */
function changeAllowPrerelease(val){
    ipcRenderer.send('autoUpdateAction', 'allowPrereleaseChange', val)
}

function showUpdateUI(info){
    //TODO Make this message a bit more informative `${info.version}`
    document.getElementById('image_seal_container').setAttribute('update', true)
    document.getElementById('image_seal_container').onclick = () => {
        /*setOverlayContent('Update Available', 'A new update for the launcher is available. Would you like to install now?', 'Install', 'Later')
        setOverlayHandler(() => {
            if(!isDev){
                ipcRenderer.send('autoUpdateAction', 'installUpdateNow')
            } else {
                console.error('Cannot install updates in development environment.')
                toggleOverlay(false)
            }
        })
        setDismissHandler(() => {
            toggleOverlay(false)
        })
        toggleOverlay(true, true)*/
        switchView(getCurrentView(), VIEWS.settings, 500, 500, () => {
            settingsNavItemListener(document.getElementById('settingsNavUpdate'), false)
        })
    }
}

/* jQuery Example
$(function(){
    loggerUICore.info('UICore Initialized');
})*/

document.addEventListener('readystatechange', function () {
    if (document.readyState === 'interactive'){
        loggerUICore.info('UICore Initializing..')

        // Bind close button.
        Array.from(document.getElementsByClassName('fCb')).map((val) => {
            val.addEventListener('click', e => {
                const window = remote.getCurrentWindow()
                window.close()
            })
        })

        // Bind restore down button.
        Array.from(document.getElementsByClassName('fRb')).map((val) => {
            val.addEventListener('click', e => {
                const window = remote.getCurrentWindow()
                if(window.isMaximized()){
                    window.unmaximize()
                } else {
                    window.maximize()
                }
                document.activeElement.blur()
            })
        })

        // Bind minimize button.
        Array.from(document.getElementsByClassName('fMb')).map((val) => {
            val.addEventListener('click', e => {
                const window = remote.getCurrentWindow()
                window.minimize()
                document.activeElement.blur()
            })
        })

        // Remove focus from social media buttons once they're clicked.
        Array.from(document.getElementsByClassName('mediaURL')).map(val => {
            val.addEventListener('click', e => {
                document.activeElement.blur()
            })
        })

    } else if(document.readyState === 'complete'){

        //266.01
        //170.8
        //53.21
        // Bind progress bar length to length of bot wrapper
        //const targetWidth = document.getElementById("launch_content").getBoundingClientRect().width
        //const targetWidth2 = document.getElementById("server_selection").getBoundingClientRect().width
        //const targetWidth3 = document.getElementById("launch_button").getBoundingClientRect().width

        document.getElementById('launch_details').style.maxWidth = 266.01
        document.getElementById('launch_progress').style.width = 170.8
        document.getElementById('launch_details_right').style.maxWidth = 170.8
        document.getElementById('launch_progress_label').style.width = 53.21
        
    }

}, false)

/**
 * Open web links in the user's default browser.
 */
$(document).on('click', 'a[href^="http"]', function(event) {
    event.preventDefault()
    shell.openExternal(this.href)
})

/**
 * Opens DevTools window if you hold (ctrl + shift + i).
 * This will crash the program if you are using multiple
 * DevTools, for example the chrome debugger in VS Code. 
 */
document.addEventListener('keydown', function (e) {
    if((e.key === 'I' || e.key === 'i') && e.ctrlKey && e.shiftKey){
        let window = remote.getCurrentWindow()
        window.toggleDevTools()
    }
})