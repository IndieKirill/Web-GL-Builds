if (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) {
    let meta = document.createElement('meta')
    meta.name = 'viewport'
    meta.content = 'width=device-width, height=device-height, initial-scale=1.0, user-scalable=no, shrink-to-fit=yes'
    document.getElementsByTagName('head')[0].appendChild(meta)
}

const CANVAS = document.getElementById('canvas')
const STORAGE_DATA_SEPARATOR = '{bridge_data_separator}'
const STORAGE_KEYS_SEPARATOR = '{bridge_keys_separator}'
const STORAGE_VALUES_SEPARATOR = '{bridge_values_separator}'

// Ключ, под которым игра хранит весь свой прогресс. Строится из Product Name
// так же, как TemplatePlatform.SavesKey в C# (Application.productName): игры
// на одном домене GitHub Pages не должны подхватывать сохранения друг друга.
function buildSaveKey(productName) {
    let slug = ''
    let separatorPending = false
    for (const ch of String(productName || '').trim()) {
        if (/[\p{L}\p{N}_-]/u.test(ch)) {
            if (separatorPending && slug.length > 0) {
                slug += '_'
            }
            separatorPending = false
            slug += ch.toLowerCase()
        } else if (slug.length > 0) {
            separatorPending = true
        }
    }
    return 'obby_saves_' + (slug || 'obby_template') + '_v1'
}
const SAVE_KEY = buildSaveKey('Obby Steal the Brainrot Egg for Speed')
// Сюда страница кладёт заранее прочитанное сохранение. Игра забирает его
// синхронно в самом начале, поэтому монеты, сила и скины видны сразу.
window.templatePlatformPrefetchedSave = null

// utils
window.unityInstance = null
const messageQueue = []
let progressBarFillingInterval = null
let progressBarCompleteFillingStarted = false

function sendMessageToUnity(name, value) {
    if (window.unityInstance !== null) {
        window.unityInstance.SendMessage('PlaygamaBridge', name, value)
    } else {
        messageQueue.push({ name, value })
    }
}

function flushMessageQueue() {
    while (messageQueue.length > 0) {
        const message = messageQueue.shift()
        if (window.unityInstance !== null) {
            window.unityInstance.SendMessage('PlaygamaBridge', message.name, message.value)
        }
    }
}

function onUnityLoadingProgressChanged(progress) {
    if (progress >= 1) {
        if (progressBarFillingInterval !== null) {
            clearInterval(progressBarFillingInterval)
            progressBarFillingInterval = null
        }
        bridge.setGameLoadingProgress(100)
        return
    }

    if (progressBarCompleteFillingStarted) {
        return
    }

    if (progress >= 0.9) {
        progressBarCompleteFillingStarted = true
        completeProgressBarFilling()
        return
    }

    bridge.setGameLoadingProgress(progress * 100)
}

function completeProgressBarFilling() {
    if (progressBarFillingInterval !== null) {
        return
    }

    let currentPercent = 90
    bridge.setGameLoadingProgress(currentPercent)
    progressBarFillingInterval = setInterval(() => {
        currentPercent++
        if (currentPercent > 99) {
            currentPercent = 99
        }

        bridge.setGameLoadingProgress(currentPercent)

        if (currentPercent >= 99) {
            clearInterval(progressBarFillingInterval)
            progressBarFillingInterval = null
            return
        }
    }, 500)
}

window.addEventListener('pointerdown', () => {
    window.focus()
    CANVAS.focus()
})

let bridgeScript = null
let bridgeTimeout = null
let bridgeLoaded = false

function addLocalBridge() {
    if (bridgeLoaded) return
    bridgeLoaded = true
    clearTimeout(bridgeTimeout)

    if (bridgeScript && bridgeScript.parentNode) {
        bridgeScript.onload = null
        bridgeScript.onerror = null
        bridgeScript.parentNode.removeChild(bridgeScript)
    }

    window.bridge = null
    window.playgamaBridge = null

    const scriptElement = document.createElement('script')
    scriptElement.src = './playgama-bridge.js'
    scriptElement.onload = function() {
        initializeBridge()
    }
    document.body.appendChild(scriptElement)
}

bridgeScript = document.createElement('script')
bridgeScript.src = 'https://bridge.playgama.com/v2/stable/playgama-bridge.js'
bridgeScript.onload = initializeBridge
bridgeScript.onerror = addLocalBridge

bridgeTimeout = setTimeout(() => {
    console.warn('CDN bridge failed to load within 2 seconds, loading local bridge')
    addLocalBridge()
}, 2000)

document.head.appendChild(bridgeScript)

// --- Ошибки загрузки идут в консоль браузера (F12), на экран ничего
// --- не рисуется. Подстраховки ниже работают молча.
let gameReadySent = false
let gameReadyFallbackStarted = false

function describeError(error) {
    if (!error) return 'неизвестная ошибка'
    if (typeof error === 'string') return error
    if (error.message) return error.message
    return String(error)
}

function showPageError(text) {
    console.error('[Bridge] ' + text)
}

window.addEventListener('error', event => showPageError('Ошибка страницы: ' + (event.message || event.type)))
window.addEventListener('unhandledrejection', event => showPageError('Ошибка страницы: ' + describeError(event.reason)))

// Сообщить площадке, что игра готова (Playgama ждёт это сообщение: у неё
// без него не закрывается экран загрузки). Обычно его шлёт сама игра.
function notifyGameReady(source) {
    if (gameReadySent) return
    if (typeof bridge === 'undefined' || !bridge || !bridge.platform) {
        showPageError('Игра готова, но мост площадки не поднялся — сообщить некуда.')
        return
    }

    gameReadySent = true
    try {
        bridge.platform.sendMessage('game_ready')
        console.log('[Bridge] Отправлено game_ready (' + source + ')')
    } catch (error) {
        showPageError('game_ready не отправился: ' + describeError(error))
    }
}

// Страховка: игра загрузилась, но сама не сообщила о готовности (например,
// упала её логика) — через 12 секунд сообщаем за неё, иначе площадка
// оставит игрока на своём экране загрузки навсегда.
function startGameReadyFallback() {
    if (gameReadyFallbackStarted) return
    gameReadyFallbackStarted = true
    setTimeout(() => {
        if (!gameReadySent) {
            console.warn('[Bridge] Игра не сообщила о готовности за 12 с — сообщаю со страницы')
            notifyGameReady('запасной путь со страницы')
        }
    }, 12000)
}

// Обе страховки включаются сразу при загрузке страницы, а не после старта игры:
// при зависшей инициализации моста площадка иначе ждала бы готовности вечно.
startGameReadyFallback()

let unityStartRequested = false

function startUnityOnce(source) {
    if (unityStartRequested) return
    unityStartRequested = true
    console.log('[Bridge] Запуск игры: ' + source)
    startUnity()
}

setTimeout(() => startUnityOnce('мост площадки не ответил за 8 с — запускаю без него'), 8000)

function subscribeBridgeEvents() {
    bridge.advertisement.on('banner_state_changed', state => sendMessageToUnity('OnBannerStateChanged', state))
    bridge.advertisement.on('interstitial_state_changed', state => sendMessageToUnity('OnInterstitialStateChanged', state))
    bridge.advertisement.on('rewarded_state_changed', state => sendMessageToUnity('OnRewardedStateChanged', state))
    bridge.advertisement.on('advanced_banners_state_changed', state => sendMessageToUnity('OnAdvancedBannersStateChanged', state))
    bridge.platform.on('audio_state_changed', isEnabled => sendMessageToUnity('OnAudioStateChanged', isEnabled.toString()))
    bridge.platform.on('pause_state_changed', isPaused => sendMessageToUnity('OnPauseStateChanged', isPaused.toString()))
}

// Запуск самой игры. Зовётся и когда мост площадки поднялся, и когда он упал:
// лучше игра без площадки, чем навсегда зависший экран загрузки.
function startUnity() {
    let unityLoader = document.createElement('script')
    unityLoader.src = 'Build/d0b6132d54a925677a4850725469f531.loader.js'
    unityLoader.onerror = () => showPageError('Не загрузился файл игры: Build/d0b6132d54a925677a4850725469f531.loader.js')
    unityLoader.onload = () => {
        let loading
        try {
            loading = createUnityInstance(
                CANVAS,
                {
                    dataUrl: 'Build/c36241fccf24515190ec917a56ace623.data',
                    frameworkUrl: 'Build/54e67840f4ccde447ef259b1ba343f26.framework.js',
                    codeUrl: 'Build/fb47128698220773913d9b5e659e39a0.wasm',
                    streamingAssetsUrl: 'StreamingAssets',
                    companyName: 'Студия Лоу-поли Геймс',
                    productName: 'Obby Steal the Brainrot Egg for Speed',
                    productVersion: '1.0.0',
                    // matchWebGLToCanvasSize: false, // Uncomment this to separately control WebGL canvas render size and DOM element size.
                    // devicePixelRatio: 1, // Uncomment this to override low DPI rendering on high DPI displays.
                },
                onUnityLoadingProgressChanged)
        } catch (error) {
            showPageError('Игра не запустилась: ' + describeError(error))
            return
        }

        loading
            .then((unityInstance) => {
                window.unityInstance = unityInstance
                CANVAS.focus()
                flushMessageQueue()
                startGameReadyFallback()
            })
            .catch((error) => {
                showPageError('Игра не загрузилась: ' + describeError(error)
                    + ' (проверьте сжатие: файлы .br должны отдаваться с заголовком Content-Encoding)')
            })
    }
    document.body.appendChild(unityLoader)
}

// Читаем сохранение страницей ещё до старта игры — параллельно с загрузкой
// её файлов. Без этого игра получает прогресс только спустя кадры после
// старта сцены, и системы монет/силы/скинов успевают прочитать нули.
function prefetchSaveData() {
    try {
        bridge.storage.get([SAVE_KEY])
            .then(data => {
                let value = data ? data[0] : null
                if (value === null || value === undefined || value === '') {
                    return
                }

                if (typeof value !== 'string') {
                    value = JSON.stringify(value)
                }

                window.templatePlatformPrefetchedSave = value
                console.log('[Bridge] Сохранение прочитано заранее, размер: ' + value.length)
            })
            .catch(error => {
                console.warn('[Bridge] Сохранение не прочиталось заранее: ' + describeError(error))
            })
    } catch (error) {
        console.warn('[Bridge] Хранилище недоступно для предзагрузки: ' + describeError(error))
    }
}

function initializeBridge() {
    clearTimeout(bridgeTimeout)
    bridge.engine = 'unity'
    bridge.gameVersion = '1.0.0'
    bridge
        .initialize()
        .then(() => {
            bridge.setGameLoadingProgress(0)
            subscribeBridgeEvents()
            prefetchSaveData()
        })
        .catch(error => {
            showPageError('Мост площадки не поднялся: ' + describeError(error) + '. Игра запустится без площадки.')
        })
        .then(() => {
            startUnityOnce('мост площадки поднялся')
        })
}

// platform
window.getPlatformId = function() {
    return bridge.platform.id
}

window.getPlatformLanguage = function() {
    return bridge.platform.language
}

window.getPlatformPayload = function() {
    let payload = bridge.platform.payload
    if (typeof payload === 'string') {
        return payload
    } else {
        return ''
    }
}

window.getPlatformTld = function() {
    let tld = bridge.platform.tld
    if (typeof tld === 'string') {
        return tld
    } else {
        return ''
    }
}

window.getIsPlatformAudioEnabled = function() {
    return bridge.platform.isAudioEnabled.toString()
}

window.getIsPlatformExternalCallsSupported = function() {
    return bridge.platform.isExternalCallsSupported.toString()
}

window.getIsPlatformExternalLinksAllowed = function() {
    return bridge.platform.isExternalLinksAllowed.toString()
}

window.sendMessageToPlatform = function(message, options) {
    if (options) {
        options = JSON.parse(options)
    }

    // Запоминаем, что игра сама сообщила о готовности: тогда запасной путь
    // со страницы (startGameReadyFallback) уже не сработает.
    if (message === 'game_ready') {
        gameReadySent = true
    }

    bridge.platform.sendMessage(message, options)
}

window.sendCustomMessageToPlatform = function(id, options) {
    if (options) {
        options = JSON.parse(options)
    }

    bridge.platform.sendCustomMessage(id, options)
}

window.getServerTime = function() {
    bridge.platform.getServerTime()
        .then(result => {
            sendMessageToUnity('OnGetServerTimeCompleted', result.toString())
        })
        .catch(error => {
            sendMessageToUnity('OnGetServerTimeCompleted', 'false')
        })
}

// cross promo
window.crossPromoGetGamesList = function() {
    bridge.crossPromo.getGames()
        .then(result => {
            sendMessageToUnity('OnCrossPromoGetGamesListCompletedSuccess', JSON.stringify(result))
        })
        .catch(error => {
            sendMessageToUnity('OnCrossPromoGetGamesListCompletedFailed')
        })
}

window.crossPromoShow = function() {
    bridge.crossPromo.show()
}

window.crossPromoHide = function() {
    bridge.crossPromo.hide()
}

window.getIsCrossPromoVisible = function() {
    return bridge.crossPromo.isVisible.toString()
}

// device
window.getDeviceType = function() {
    return bridge.device.type
}

window.getSafeArea = function() {
    return JSON.stringify(bridge.device.safeArea)
}


// player
window.getIsPlayerAuthorizationSupported = function() {
    return bridge.player.isAuthorizationSupported.toString()
}

window.getIsPlayerAuthorized = function() {
    return bridge.player.isAuthorized.toString()
}

window.getIsPlayerGuest = function() {
    return bridge.player.isGuest.toString()
}

window.getPlayerId = function() {
    if (bridge.player.id) {
        return bridge.player.id.toString()
    }

    return ''
}

window.getPlayerName = function() {
    if (bridge.player.name) {
        return bridge.player.name.toString()
    }

    return ''
}

window.getPlayerPhotos = function() {
    if (bridge.player.photos.length > 0) {
        return JSON.stringify(bridge.player.photos)
    }

    return ''
}

window.getPlayerExtra = function() {
    if (bridge.player.extra) {
        return JSON.stringify(bridge.player.extra)
    }

    return ''
}

window.authorizePlayer = function(options) {
    if (options) {
        options = JSON.parse(options)
    }

    bridge.player.authorize(options)
        .then(() => {
            sendMessageToUnity('OnAuthorizeCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnAuthorizeCompleted', 'false')
        })
}


// storage
window.getStorageData = function(key) {
    let keys = key.split(STORAGE_KEYS_SEPARATOR)

    bridge.storage.get(keys, false)
        .then(data => {
            if (keys.length > 1) {
                let values = []

                for (let i = 0; i < keys.length; i++) {
                    let value = data[i]
                    if (value) {
                        if (typeof value !== 'string') {
                            value = JSON.stringify(value)
                        }

                        values.push(value)
                    } else {
                        values.push('')
                    }
                }

                sendMessageToUnity('OnGetStorageDataSuccess', `${key}${STORAGE_DATA_SEPARATOR}${values.join(STORAGE_VALUES_SEPARATOR)}`)
            } else {
                if (data[0]) {
                    if (typeof data[0] !== 'string') {
                        data = JSON.stringify(data[0])
                    }
                } else {
                    data = ''
                }

                sendMessageToUnity('OnGetStorageDataSuccess', `${key}${STORAGE_DATA_SEPARATOR}${data}`)
            }
        })
        .catch(error => {
            sendMessageToUnity('OnGetStorageDataFailed', key)
        })
}

window.setStorageData = function(key, value) {
    let keys = key.split(STORAGE_KEYS_SEPARATOR)
    let values = value.split(STORAGE_VALUES_SEPARATOR)

    bridge.storage.set(keys, values)
        .then(() => {
            sendMessageToUnity('OnSetStorageDataSuccess', key)
        })
        .catch(error => {
            sendMessageToUnity('OnSetStorageDataFailed', key)
        })
}

window.deleteStorageData = function(key) {
    let keys = key.split(STORAGE_KEYS_SEPARATOR)

    bridge.storage.delete(keys)
        .then(() => {
            sendMessageToUnity('OnDeleteStorageDataSuccess', key)
        })
        .catch(error => {
            sendMessageToUnity('OnDeleteStorageDataFailed', key)
        })
}


// advertisement
window.getInterstitialState = function() {
    if (bridge.advertisement.interstitialState) {
        return bridge.advertisement.interstitialState
    } else {
        return ''
    }
}

window.getIsBannerSupported = function() {
    return bridge.advertisement.isBannerSupported.toString()
}

window.getIsInterstitialSupported = function() {
    return bridge.advertisement.isInterstitialSupported.toString()
}

window.getMinimumDelayBetweenInterstitial = function() {
    return bridge.advertisement.minimumDelayBetweenInterstitial.toString()
}

window.setMinimumDelayBetweenInterstitial = function(options) {
    bridge.advertisement.setMinimumDelayBetweenInterstitial(options)
}

window.getIsRewardedSupported = function() {
    return bridge.advertisement.isRewardedSupported.toString()
}

window.getRewardedPlacement = function() {
    if (bridge.advertisement.rewardedPlacement) {
        return bridge.advertisement.rewardedPlacement
    } else {
        return ''
    }
}

window.showBanner = function(position, placement) {
    bridge.advertisement.showBanner(position, placement)
}

window.hideBanner = function() {
    bridge.advertisement.hideBanner()
}

window.showInterstitial = function(placement) {
    bridge.advertisement.showInterstitial(placement)
}

window.showRewarded = function(placement) {
    bridge.advertisement.showRewarded(placement)
}

window.getIsAdvancedBannersSupported = function() {
    return bridge.advertisement.isAdvancedBannersSupported.toString()
}

window.getAdvancedBannersState = function() {
    if (bridge.advertisement.advancedBannersState) {
        return bridge.advertisement.advancedBannersState
    } else {
        return ''
    }
}

window.showAdvancedBanners = function(placement) {
    bridge.advertisement.showAdvancedBanners(placement)
}

window.hideAdvancedBanners = function() {
    bridge.advertisement.hideAdvancedBanners()
}

window.checkAdBlock = function() {
    bridge.advertisement.checkAdBlock()
        .then(result => {
            sendMessageToUnity('OnCheckAdBlockCompleted', result.toString())
        })
        .catch(error => {
            sendMessageToUnity('OnCheckAdBlockCompleted', 'false')
        })
}


// social
window.getIsShareSupported = function() {
    return bridge.social.isShareSupported.toString()
}

window.getIsInviteFriendsSupported = function() {
    return bridge.social.isInviteFriendsSupported.toString()
}

window.getIsJoinCommunitySupported = function() {
    return bridge.social.isJoinCommunitySupported.toString()
}

window.getIsCreatePostSupported = function() {
    return bridge.social.isCreatePostSupported.toString()
}

window.getIsAddToHomeScreenSupported = function() {
    return bridge.social.isAddToHomeScreenSupported.toString()
}

window.getIsAddToHomeScreenRewardSupported = function() {
    return bridge.social.isAddToHomeScreenRewardSupported.toString()
}

window.getIsAddToFavoritesSupported = function() {
    return bridge.social.isAddToFavoritesSupported.toString()
}

window.getIsAddToFavoritesRewardSupported = function() {
    return bridge.social.isAddToFavoritesRewardSupported.toString()
}

window.getIsRateSupported = function() {
    return bridge.social.isRateSupported.toString()
}

window.share = function(options) {
    if (options) {
        options = JSON.parse(options)
    }

    bridge.social.share(options)
        .then(() => {
            sendMessageToUnity('OnShareCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnShareCompleted', 'false')
        })
}

window.inviteFriends = function(options) {
    if (options) {
        options = JSON.parse(options)
    }

    bridge.social.inviteFriends(options)
        .then(() => {
            sendMessageToUnity('OnInviteFriendsCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnInviteFriendsCompleted', 'false')
        })
}

window.joinCommunity = function(options) {
    if (options) {
        options = JSON.parse(options)
    }

    bridge.social.joinCommunity(options)
        .then(() => {
            sendMessageToUnity('OnJoinCommunityCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnJoinCommunityCompleted', 'false')
        })
}

window.createPost = function(options) {
    if (options) {
        options = JSON.parse(options)
    }

    bridge.social.createPost(options)
        .then(() => {
            sendMessageToUnity('OnCreatePostCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnCreatePostCompleted', 'false')
        })
}

window.addToHomeScreen = function() {
    bridge.social.addToHomeScreen()
        .then(() => {
            sendMessageToUnity('OnAddToHomeScreenCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnAddToHomeScreenCompleted', 'false')
        })
}

window.addToFavorites = function() {
    bridge.social.addToFavorites()
        .then(() => {
            sendMessageToUnity('OnAddToFavoritesCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnAddToFavoritesCompleted', 'false')
        })
}

window.rate = function() {
    bridge.social.rate()
        .then(() => {
            sendMessageToUnity('OnRateCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnRateCompleted', 'false')
        })
}

window.getAddToHomeScreenReward = function() {
    bridge.social.getAddToHomeScreenReward()
        .then(() => {
            sendMessageToUnity('OnGetAddToHomeScreenRewardCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnGetAddToHomeScreenRewardCompleted', 'false')
        })
}

window.getAddToFavoritesReward = function() {
    bridge.social.getAddToFavoritesReward()
        .then(() => {
            sendMessageToUnity('OnGetAddToFavoritesRewardCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnGetAddToFavoritesRewardCompleted', 'false')
        })
}


// leaderboards
window.getLeaderboardsType = function() {
    return bridge.leaderboards.type
}

window.leaderboardsSetScore = function(id, score) {
    score = parseInt(score)
    bridge.leaderboards.setScore(id, score)
        .then(() => {
            sendMessageToUnity('OnLeaderboardsSetScoreCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnLeaderboardsSetScoreCompleted', 'false')
        })
}

window.leaderboardsGetEntries = function(id) {
    bridge.leaderboards.getEntries(id)
        .then(data => {
            if (data) {
                sendMessageToUnity('OnLeaderboardsGetEntriesCompletedSuccess', JSON.stringify(data))
            } else {
                sendMessageToUnity('OnLeaderboardsGetEntriesCompletedSuccess', '')
            }
        })
        .catch(error => {
            sendMessageToUnity('OnLeaderboardsGetEntriesCompletedFailed', 'false')
        })
}

window.leaderboardsShowNativePopup = function(id) {
    bridge.leaderboards.showNativePopup(id)
        .then(() => {
            sendMessageToUnity('OnLeaderboardsShowNativePopupCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnLeaderboardsShowNativePopupCompleted', 'false')
        })
}

window.getIsPaymentsSupported = function() {
    return bridge.payments.isSupported.toString()
}

window.paymentsPurchase = function(id, options) {
    if (options) {
        options = JSON.parse(options)
    }

    bridge.payments.purchase(id, options)
        .then(data => {
            if (data) {
                if (typeof data !== 'string') {
                    data = JSON.stringify(data)
                }

                sendMessageToUnity('OnPaymentsPurchaseCompleted', data)
            } else {
                sendMessageToUnity('OnPaymentsPurchaseCompleted', '')
            }
        })
        .catch(error => {
            sendMessageToUnity('OnPaymentsPurchaseFailed', '')
        })
}

window.paymentsConsumePurchase = function(id) {
    bridge.payments.consumePurchase(id)
        .then(data => {
            if (data) {
                if (typeof data !== 'string') {
                    data = JSON.stringify(data)
                }

                sendMessageToUnity('OnPaymentsConsumePurchaseCompleted', data)
            } else {
                sendMessageToUnity('OnPaymentsConsumePurchaseCompleted', '')
            }
        })
        .catch(error => {
            sendMessageToUnity('OnPaymentsConsumePurchaseFailed', '')
        })
}

window.paymentsGetCatalog = function() {
    bridge.payments.getCatalog()
        .then(data => {
            if (data) {
                if (typeof data !== 'string') {
                    data = JSON.stringify(data)
                }

                sendMessageToUnity('OnPaymentsGetCatalogCompletedSuccess', data)
            } else {
                sendMessageToUnity('OnPaymentsGetCatalogCompletedSuccess', '')
            }
        })
        .catch(error => {
            sendMessageToUnity('OnPaymentsGetCatalogCompletedFailed', '')
        })
}

window.paymentsGetPurchases = function() {
    bridge.payments.getPurchases()
        .then(data => {
            if (data) {
                if (typeof data !== 'string') {
                    data = JSON.stringify(data)
                }

                sendMessageToUnity('OnPaymentsGetPurchasesCompletedSuccess', data)
            } else {
                sendMessageToUnity('OnPaymentsGetPurchasesCompletedSuccess', '')
            }
        })
        .catch(error => {
            sendMessageToUnity('OnPaymentsGetPurchasesCompletedFailed', '')
        })
}

window.getIsRemoteConfigSupported = function() {
    return bridge.remoteConfig.isSupported.toString()
}

window.remoteConfigSetContext = function(parameters) {
    if (parameters) {
        parameters = JSON.parse(parameters)
    }

    bridge.remoteConfig.setContext(parameters)
}

window.remoteConfigGet = function() {
    bridge.remoteConfig.get()
        .then(data => {
            if (typeof data !== 'string') {
                data = JSON.stringify(data)
            }

            sendMessageToUnity('OnRemoteConfigGetSuccess', data)
        })
        .catch(error => {
            sendMessageToUnity('OnRemoteConfigGetFailed', '')
        })
}

window.achievementsUnlock = function(id) {
    bridge.achievements.unlock(id)
        .then(() => {
            sendMessageToUnity('OnAchievementsUnlockCompleted', 'true')
        })
        .catch(error => {
            sendMessageToUnity('OnAchievementsUnlockCompleted', 'false')
        })
}

window.achievementsGetAchievements = function() {
    bridge.achievements.getAchievements()
        .then(data => {
            if (data) {
                sendMessageToUnity('OnAchievementsGetAchievementsCompletedSuccess', JSON.stringify(data))
            } else {
                sendMessageToUnity('OnAchievementsGetAchievementsCompletedSuccess', '')
            }
        })
        .catch(error => {
            sendMessageToUnity('OnAchievementsGetAchievementsCompletedFailed', 'false')
        })
}

// tasks
window.tasksGetTasks = function() {
    bridge.tasks.getTasks()
        .then(data => {
            sendMessageToUnity('OnTasksGetTasksCompletedSuccess', data ? JSON.stringify(data) : '[]')
        })
        .catch(error => {
            sendMessageToUnity('OnTasksGetTasksCompletedFailed', 'false')
        })
}

window.tasksAddProgress = function(options) {
    options = JSON.parse(options)

    bridge.tasks.addProgress(options.metric, options.amount)
        .then(() => {
            sendMessageToUnity('OnTasksAddProgressCompletedSuccess', '')
        })
        .catch(error => {
            sendMessageToUnity('OnTasksAddProgressCompletedFailed', 'false')
        })
}

window.tasksClaimReward = function(options) {
    options = JSON.parse(options)

    bridge.tasks.claimReward(options.id)
        .then(claimed => {
            sendMessageToUnity('OnTasksClaimRewardCompletedSuccess', claimed ? 'true' : 'false')
        })
        .catch(error => {
            sendMessageToUnity('OnTasksClaimRewardCompletedFailed', 'false')
        })
}

// daily rewards
window.dailyRewardsGetRewards = function() {
    bridge.dailyRewards.getRewards()
        .then(data => {
            sendMessageToUnity('OnDailyRewardsGetRewardsCompletedSuccess', data ? JSON.stringify(data) : '[]')
        })
        .catch(error => {
            sendMessageToUnity('OnDailyRewardsGetRewardsCompletedFailed', 'false')
        })
}

window.dailyRewardsGetCurrentDay = function() {
    bridge.dailyRewards.getCurrentDay()
        .then(day => {
            sendMessageToUnity('OnDailyRewardsGetCurrentDayCompletedSuccess', day.toString())
        })
        .catch(error => {
            sendMessageToUnity('OnDailyRewardsGetCurrentDayCompletedFailed', 'false')
        })
}

window.dailyRewardsGetCurrentReward = function() {
    bridge.dailyRewards.getCurrentReward()
        .then(reward => {
            sendMessageToUnity('OnDailyRewardsGetCurrentRewardCompletedSuccess', reward ? reward.toString() : '')
        })
        .catch(error => {
            sendMessageToUnity('OnDailyRewardsGetCurrentRewardCompletedFailed', 'false')
        })
}

window.dailyRewardsClaimCurrentReward = function() {
    bridge.dailyRewards.claimCurrentReward()
        .then(claimed => {
            sendMessageToUnity('OnDailyRewardsClaimCurrentRewardCompletedSuccess', claimed ? 'true' : 'false')
        })
        .catch(error => {
            sendMessageToUnity('OnDailyRewardsClaimCurrentRewardCompletedFailed', 'false')
        })
}

// notifications
window.getIsNotificationsSupported = function() {
    return bridge.notifications.isSupported.toString()
}

window.notificationsSchedule = function(options) {
    options = JSON.parse(options)

    bridge.notifications.schedule(options)
        .then(() => {
            sendMessageToUnity('OnNotificationsScheduleCompletedSuccess', '')
        })
        .catch(error => {
            sendMessageToUnity('OnNotificationsScheduleCompletedFailed', 'false')
        })
}

window.notificationsCancel = function(id) {
    bridge.notifications.cancel(id)
        .then(() => {
            sendMessageToUnity('OnNotificationsCancelCompletedSuccess', '')
        })
        .catch(error => {
            sendMessageToUnity('OnNotificationsCancelCompletedFailed', 'false')
        })
}

window.notificationsCancelAll = function() {
    bridge.notifications.cancelAll()
        .then(() => {
            sendMessageToUnity('OnNotificationsCancelAllCompletedSuccess', '')
        })
        .catch(error => {
            sendMessageToUnity('OnNotificationsCancelAllCompletedFailed', 'false')
        })
}
