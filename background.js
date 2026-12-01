import { webUrl, validFrameResource, validPointer } from './protocol.js'
import { roomLink, signalLine, readSignals, uuid } from './room-protocol.js'
import { avitoEditor } from './avito-editor.js'
import { captureFrameId, clickBinding, detachFrames, mainFrame, readStructure, rootContext } from './player-frame.js'
import {
  attachStreamingTab, bindStreamingTab, clearStreamingTab, getStreamingTab, replayRemotePointer,
} from './remote-site.js'
import { newName, newSessionName } from './identity.js'
import { castViewerPath } from './media-preview.js'

const identity = chrome.storage.session.get('displayName').then(async ({ displayName }) => {
  if (displayName) return displayName
  const name = newName()
  await chrome.storage.session.set({ displayName: name })
  return name
})
let creating
let ticking = false

async function rtc(message) {
  if (!(await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length) {
    creating ??= chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['WEB_RTC', 'USER_MEDIA', 'DISPLAY_MEDIA', 'AUDIO_PLAYBACK'],
        justification: 'Keep WebRTC, the call and screen sharing active outside the popup',
      })
      .finally(() => {
        creating = null
      })
    await creating
  }
  const result = await chrome.runtime.sendMessage({ ...message, target: 'offscreen' })
  if (!result?.ok) throw new Error(result?.error || 'WebRTC недоступен')
  return result
}
const getRoom = async () => (await chrome.storage.session.get('room')).room
const getCastTab = async () => (await chrome.storage.session.get('castTab')).castTab
const castViewerUrl = id => chrome.runtime.getURL(castViewerPath(id))
const mediaPermissionUrl = chrome.runtime.getURL('media-permission.html')
let siteOperations = Promise.resolve()

function runSiteOperation(operation) {
  const pending = siteOperations.then(operation)
  siteOperations = pending.catch(() => {})
  return pending
}

async function openMediaPermissions(intent = null) {
  const { mediaPermission } = await chrome.storage.session.get('mediaPermission')
  if (mediaPermission) {
    const existing = await chrome.windows.get(mediaPermission.windowId).catch(() => null)
    if (existing) {
      if (intent) await chrome.storage.session.set({ mediaPermission: { windowId: existing.id, intent } })
      await chrome.windows.update(existing.id, { focused: true })
      return
    }
  }
  const window = await chrome.windows.create({
    url: mediaPermissionUrl, type: 'popup', focused: true, width: 560, height: 620,
  })
  await chrome.storage.session.set({ mediaPermission: { windowId: window.id, intent } })
}

async function finishMediaPermissions(m, sender) {
  const { mediaPermission } = await chrome.storage.session.get('mediaPermission')
  if (sender.frameId !== 0 || sender.url !== mediaPermissionUrl || mediaPermission?.windowId !== sender.tab.windowId) {
    throw new Error('Окно разрешений больше не активно')
  }
  const { intent } = mediaPermission
  if (!m.skip && intent) {
    if (!Array.isArray(m.granted) || !m.granted.includes(intent.kind)) {
      throw new Error('Доступ к выбранному устройству ещё не выдан')
    }
    const { state } = await rtc({ type: 'state' })
    if (state.session === intent.session && (state.phase === 'stable' || state.phase === 'streaming')) {
      await rtc({ type: 'toggleDevice', ...intent, granted: true })
    }
  }
  await chrome.storage.session.remove('mediaPermission')
  await chrome.windows.remove(mediaPermission.windowId)
}

async function stopStreaming({ pageId, session }, warning, closeReceiver = false) {
  if (warning) await chrome.storage.session.set({ warning })
  try {
    await rtc({ type: 'stopStreaming', pageId, session, closeReceiver })
  } finally {
    await clearStreamingTab(pageId, closeReceiver)
  }
}

async function clearCastTab(view, closeTab = true) {
  if (!view) return
  await chrome.storage.session.remove('castTab')
  if (!closeTab) return
  const tab = await chrome.tabs.get(view.tabId).catch(() => null)
  if ((tab?.pendingUrl || tab?.url) === castViewerUrl(view.id)) {
    await chrome.tabs.remove(view.tabId).catch(console.warn)
  }
}

async function syncCastTab() {
  const [{ state }, view] = await Promise.all([rtc({ type: 'state' }), getCastTab()])
  const cast = state.cast
  if (cast && !cast.local && view?.id === cast.id && view.session === state.session) return
  await clearCastTab(view)
  if (!cast) return
  await chrome.storage.session.remove('warning')
  if (cast.local) return
  try {
    const tab = await chrome.tabs.create({ url: castViewerUrl(cast.id) })
    await chrome.storage.session.set({ castTab: { id: cast.id, session: state.session, tabId: tab.id } })
  } catch (error) {
    await rtc({ type: 'stopCast', session: state.session, castId: cast.id })
    await chrome.storage.session.set({ warning: 'Не удалось открыть Web-cast: ' + error.message })
  }
}

async function stopCastForTab(view) {
  await clearCastTab(view, false)
  await rtc({ type: 'stopCast', session: view.session, castId: view.id })
}

async function disconnectRoom() {
  const room = await getRoom()
  await chrome.storage.session.remove(['room', 'roomNote'])
  try {
    const { state } = await rtc({ type: 'state' })
    if (room?.role === 'host' || ['stable', 'streaming', 'reconnecting'].includes(state.phase) ||
        (state.phase === 'error' && state.session && state.session === room?.session)) {
      await recordHostLeft(room)
    }
    await rtc({ type: 'disconnect' })
  } finally {
    await clearStreamingTab()
    await clearCastTab(await getCastTab())
  }
}

async function resetStreamingTab(site, changes) {
  const next = { ...site, ...changes, attached: false }
  await chrome.storage.session.set({ streamingTab: next })
  await detachFrames(site.tabId)
  return next
}

async function suspendStreamingTab(site, tabId = site.tabId) {
  await resetStreamingTab(site, { tabId })
  await rtc({ type: 'siteUnavailable', pageId: site.pageId, navigationId: site.navigationId, session: site.session })
}

async function publishNavigation(site, url, reload) {
  try {
    url = webUrl(url)
    if (roomLink(url)) throw new Error('Адрес комнаты нельзя открыть для просмотра')
  } catch (error) {
    await stopStreaming(site, error.message)
    return null
  }
  const nextNavigationId = crypto.randomUUID()
  const { pageId, navigationId, session } = site
  const { state } = await rtc({ type: 'navigateSite', pageId, navigationId, session, nextNavigationId, url, reload })
  if (state.stream?.navigationId !== nextNavigationId) return null
  await chrome.storage.session.remove('warning')
  return resetStreamingTab(site, { url, navigationId: nextNavigationId, redirectedUrl: null, reloadFrom: null })
}

async function updateStreamingTab(tabId, completedUrl) {
  let site = await getStreamingTab()
  if (site?.tabId !== tabId) return
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab) return
  if (tab.discarded) {
    if (site.attached) await suspendStreamingTab(site)
    return
  }
  if (!tab.url || tab.pendingUrl || tab.url === site.redirectedUrl) return
  if (site.following && tab.url !== site.url) {
    if (tab.status === 'complete' && tab.url === completedUrl) {
      // A redirect during a mirrored load belongs to that load, not a new shared navigation.
      await chrome.storage.session.set({
        streamingTab: { ...site, following: false, redirectedUrl: tab.url },
        warning: 'Сайт перенаправил вкладку. Перейдите на нужную страницу, чтобы продолжить просмотр.',
      })
    }
    return
  }
  try {
    if (tab.url !== site.url) {
      site = await publishNavigation(site, tab.url, false)
    } else if (site.attached) {
      if (tab.status !== 'complete' || completedUrl !== tab.url) return
      const { loaderId } = await mainFrame(tabId)
      if (loaderId === site.loaderId) return
      site = await publishNavigation(site, tab.url, true)
    }
    if (!site) return
    // The main URL is committed even if a subframe is still loading.
    const frames = await attachStreamingTab(site)
    if (!frames) return
    await chrome.storage.session.remove('warning')
    await rtc({ type: 'siteReady', pageId: site.pageId, navigationId: site.navigationId, session: site.session, frames })
  } catch (error) {
    const current = await chrome.tabs.get(tabId).catch(() => null)
    if (!current || current.url !== tab.url || current.discarded || current.pendingUrl || current.status !== 'complete') return
    await stopStreaming(site, 'Не удалось подключить вкладку: ' + error.message)
  }
}

async function followStreamingPage(site, { url, navigationId }, reload) {
  const tab = await chrome.tabs.get(site.tabId)
  const alreadyThere = tab.url === url && !tab.pendingUrl && !tab.discarded
  await resetStreamingTab(site, {
    url, navigationId, following: true, redirectedUrl: null,
    reloadFrom: reload && alreadyThere ? site.loaderId : null,
  })
  if (tab.pendingUrl !== url) {
    if (!alreadyThere) await chrome.tabs.update(site.tabId, { url })
    else if (reload) await chrome.tabs.reload(site.tabId)
  }
  await updateStreamingTab(site.tabId)
}

async function editor(tabId, operation, text = '') {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: avitoEditor,
    args: [operation, text],
  })
  if (!result?.result) throw new Error('Не удалось прочитать редактор Avito')
  return result.result
}
async function shareActivePage() {
  const { state } = await rtc({ type: 'state' })
  if (state.phase !== 'stable' || state.castPending)
    throw new Error('Синхронизация страниц сейчас недоступна')
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  const url = webUrl(tab?.url)
  if (roomLink(url)) throw new Error('Выберите вкладку страницы, которую хотите отправить')
  await runSiteOperation(async () => {
    const connection = (await rtc({ type: 'state' })).state
    if (connection.session !== state.session || connection.phase !== 'stable' || connection.castPending)
      throw new Error('Состояние совместного просмотра изменилось')
    if ((await chrome.tabs.get(tab.id)).url !== url)
      throw new Error('Вкладка изменилась во время запуска Capture')
    const pageId = crypto.randomUUID()
    const site = await bindStreamingTab({ pageId, url, session: state.session }, tab.id)
    try {
      const frames = await attachStreamingTab(site)
      if (!frames) throw new Error('Вкладка изменилась во время запуска Capture')
      await rtc({ type: 'shareSite', pageId, url, frames, session: state.session })
    } catch (error) {
      await clearStreamingTab(pageId)
      throw error
    }
  })
}

async function applyRemoteClick(message) {
  // A click on a player tab can start a new iframe navigation on the receiver.
  let attachment
  for (let attempt = 0; attempt < 21; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 250))
    const result = await runSiteOperation(async () => {
      const site = await getStreamingTab()
      if (!site?.attached || site.pageId !== message.pageId || site.session !== message.session ||
          site.navigationId !== message.navigationId ||
          (attachment && site.attachment !== attachment)) return
      attachment = site.attachment
      try {
        return await replayRemotePointer(site, message)
      } catch (error) {
        const tab = await chrome.tabs.get(site.tabId).catch(() => null)
        if (tab?.url === site.url && !tab.pendingUrl && !tab.discarded) {
          await stopStreaming(site, 'Воспроизведение остановлено: ' + error.message)
        }
      }
    })
    if (result !== false) return
  }
}
async function openRoom(role, input) {
  const value = typeof input === 'string' ? input.trim() : ''
  const existingRoom = roomLink(value)
  if (!existingRoom && (value || role === 'participant')) {
    throw new Error('Введите ссылку вида https://code.avito.ru/r/…')
  }
  if (await getRoom() || (await rtc({ type: 'state' })).state.phase !== 'idle') {
    throw new Error('Сначала отключитесь от текущей комнаты')
  }

  const link = existingRoom ?? await createAvitoRoom()
  const [active] = existingRoom ? await chrome.tabs.query({ active: true, currentWindow: true }) : []
  const tab = roomLink(active?.url)?.url === link.url ? active : await chrome.tabs.create({ url: link.url })
  const room = {
    tabId: tab.id,
    url: link.url,
    role,
    name: await identity,
    id: crypto.randomUUID(),
  }
  if (role === 'host') {
    room.sessionName = newSessionName()
    room.reuse = Boolean(existingRoom)
  }

  await chrome.storage.session.set({ room, roomNote: 'Открываем комнату Avito…' })
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['room.js'] }).catch(() => {})
  void tick({ frameId: 0, tab })
}

async function createAvitoRoom() {
  // Only Avito can allocate the UUID that its room route will accept.
  const response = await fetch('https://code.avito.ru/web/1/code/room', {
    method: 'POST',
    credentials: 'omit',
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw new Error('Avito не создал комнату (HTTP ' + response.status + ')')

  const { room } = await response.json()
  if (!uuid(room?.id)) throw new Error('Avito не вернул UUID комнаты')
  return roomLink('https://code.avito.ru/r/' + room.id)
}

async function beginConnection(room, host) {
  if ((await getRoom())?.id !== room.id) return
  if (room.role !== 'host' && room.name === host.from) room.name = newName(host.from)
  delete room.departedHostId
  room.session = host.session
  room.hostId = host.id
  await chrome.storage.session.set({ room, roomNote: '' })
  const { turn } = await chrome.storage.session.get('turn')
  await rtc({
    type: 'start',
    session: host.session,
    hostId: host.id,
    name: room.name,
    host: host.from,
    cast: host.cast,
    turn,
  })
}

async function recordHostLeft(room) {
  const hostId = room?.hostId ?? (room?.role === 'host' ? room.id : null)
  const session = room?.session ?? room?.sessionName
  if (!hostId || !session) return
  try {
    const tab = await chrome.tabs.get(room.tabId)
    if (roomLink(tab.url)?.url !== room.url) return
    const snapshot = await editor(room.tabId, 'read')
    if (snapshot.waiting) return
    const messages = readSignals(snapshot.text, session)
    if (messages.some(message => message.type === 'hostLeft' && message.hostId === hostId)) return
    if (!messages.some(message => message.type === 'host' && message.id === hostId)) return
    await editor(room.tabId, 'append', '\n' + signalLine({
      type: 'hostLeft', id: crypto.randomUUID(), from: room.name, session, hostId,
    }))
  } catch (error) {
    console.warn(error)
  }
}

let roomCheck

function checkRoomAt(room, time) {
  if (roomCheck?.id === room.id && roomCheck.time <= time) return
  clearTimeout(roomCheck?.timer)
  const timer = setTimeout(async () => {
    roomCheck = null
    const current = await getRoom()
    if (current?.id !== room.id || current.error) return
    if (ticking) checkRoomAt(room, Date.now() + 50)
    else void tick({ frameId: 0, tab: { id: current.tabId } })
  }, Math.max(0, time - Date.now()))
  roomCheck = { id: room.id, timer, time }
}

async function enrollHost(room, messages) {
  const host = messages.find(message => message.type === 'host' && message.id === room.id)
  if (!host) {
    if (room.hostWriteRequested) return
    if (messages.some(message => message.type === 'host' && message.session === room.sessionName)) {
      room.sessionName = room.sessionName.slice(0, 63) + '-' + room.id
    }
    room.hostWriteRequested = true
    await chrome.storage.session.set({ room, roomNote: 'Ожидаем запись Host в комнате…' })
    const previous = room.reuse ? activeHost(messages) : null
    const close = previous ? signalLine({
      type: 'hostLeft', id: crypto.randomUUID(), from: room.name,
      session: previous.session, hostId: previous.id,
    }) : ''
    const line = signalLine({ type: 'host', id: room.id, from: room.name, session: room.sessionName, cast: true })
    const append = room.reuse || room.election
    const result = await editor(room.tabId, append ? 'append' : 'replace', (append ? '\n' : '') + close + line)
    if (result.waiting && (await getRoom())?.id === room.id) {
      delete room.hostWriteRequested
      await chrome.storage.session.set({ room, roomNote: result.message })
    }
    return
  }

  const active = activeHost(messages)
  if (active?.id === host.id) return beginConnection(room, host)
  room.role = 'participant'
  await enrollParticipant(room, messages)
}

function activeHost(messages) {
  let host
  for (const message of messages) {
    if (!host && message.type === 'host') host = message
    else if (message.type === 'hostLeft' && message.hostId === host?.id && message.session === host.session) {
      host = undefined
    }
  }
  return host
}

async function waitForHost(room, messages) {
  const lastElection = messages.findLast(message => ['host', 'hostLeft', 'nominated_host'].includes(message.type))
  room.election = { after: lastElection?.id, waitUntil: Date.now() + 1000 }
  await chrome.storage.session.set({ room, roomNote: 'Ожидаем хоста…' })
  checkRoomAt(room, room.election.waitUntil)
}

async function enrollParticipant(room, messages) {
  const host = activeHost(messages)
  if (host) {
    if (host.id === room.departedHostId) {
      return recordHostLeft({ ...room, hostId: host.id, session: host.session })
    }
    return beginConnection(room, host)
  }

  const round = room.election
  if (!round) return waitForHost(room, messages)
  if (Date.now() < round.waitUntil) return
  if (!round.nominationId) {
    const nominationId = crypto.randomUUID()
    const result = await editor(room.tabId, 'append', '\n' + signalLine({
      type: 'nominated_host', id: nominationId, from: room.name,
    }))
    if ((await getRoom())?.id !== room.id) return
    if (result.waiting) {
      await chrome.storage.session.set({ roomNote: result.message })
      return
    }
    round.nominationId = nominationId
    round.waitUntil = Date.now() + 500
    await chrome.storage.session.set({ room, roomNote: 'Выбираем хоста…' })
    checkRoomAt(room, round.waitUntil)
    return
  }

  const after = round.after ? messages.findLastIndex(message => message.id === round.after) : -1
  const first = messages.slice(after + 1).find(message => message.type === 'nominated_host')
  if (first?.id === round.nominationId) {
    room.role = 'host'
    room.sessionName = newSessionName()
    await chrome.storage.session.set({ room, roomNote: 'Начинаем новую сессию как хост…' })
    await enrollHost(room, messages)
  } else if (Date.now() >= round.waitUntil + 5000) {
    // The winner may have closed the tab before publishing Host. Start after its nomination.
    await waitForHost(room, messages)
  }
}

async function exchangeSignals(room, text) {
  const { outbox } = await rtc({ type: 'roomText', text })
  if (!outbox.length) return
  const existing = new Set(readSignals(text, room.session).map(message => message.id))
  const ids = []
  let lines = ''
  for (const message of outbox) {
    const line = existing.has(message.id) ? '' : signalLine(message)
    if (lines.length + line.length > 119999) break
    lines += line
    ids.push(message.id)
  }
  if (lines && (await editor(room.tabId, 'append', '\n' + lines)).waiting) return
  if (ids.length) await rtc({ type: 'ack', ids })
}

async function tick(sender) {
  if (sender.frameId !== 0 || ticking) return
  ticking = true
  let room
  try {
    room = await getRoom()
    if (!room || room.tabId !== sender.tab.id || room.error) return

    const tab = await chrome.tabs.get(room.tabId)
    if (tab.discarded || roomLink(tab.url)?.url !== room.url) return
    const snapshot = await editor(room.tabId, 'read')
    if (snapshot.waiting) {
      await chrome.storage.session.set({ roomNote: snapshot.message })
      return
    }
    if (!room.session) {
      const messages = readSignals(snapshot.text)
      if (room.role === 'host') await enrollHost(room, messages)
      else await enrollParticipant(room, messages)
    } else await exchangeSignals(room, snapshot.text)
  } catch (error) {
    if (!room || (await getRoom())?.id !== room.id) return
    if (room.session && (await rtc({ type: 'state' })).state.phase !== 'error') {
      // A temporary failure to append SDP or ICE can be retried on the next tick.
      await chrome.storage.session.set({ roomNote: error.message })
      return
    }
    await chrome.storage.session.set({ room: { ...room, error: error.message }, roomNote: '' })
  } finally {
    ticking = false
    if (room?.tabId === sender.tab.id && !room.error) {
      // The room tab may be backgrounded and its content timer throttled.
      checkRoomAt(room, Date.now() + 400)
    }
  }
}

async function roomStatus(sender) {
  const room = await getRoom()
  if (sender.frameId !== 0 || !room || room.error || room.tabId !== sender.tab.id ||
      roomLink(sender.url)?.url !== room.url) return {}

  const { state } = await rtc({ type: 'state' })
  const connected = state.session && state.session === room.session &&
    (state.phase === 'stable' || state.phase === 'streaming')
  const diagnosis = state.diagnosis?.running ? null : state.diagnosis?.status
  return { connection: connected ? state.phase : null, diagnosis }
}

async function handle(m, sender) {
  if (sender.tab) {
    if (m.type === 'roomTick') {
      void tick(sender).catch(console.warn)
      return roomStatus(sender)
    }
    if (m.type === 'finishMediaPermissions') await runSiteOperation(() => finishMediaPermissions(m, sender))
    return {}
  }
  if (sender.url === chrome.runtime.getURL('offscreen.html')) {
    if (m.type === 'diagnosisPopup') {
      const { state } = await rtc({ type: 'state' })
      if (state.diagnosis?.session === m.session && await getRoom()) {
        // Chrome may decline to open the toolbar popup. The room still shows the diagnostic.
        await chrome.action.openPopup?.().catch(() => {})
      }
      return {}
    }
    if (m.type === 'remotePointer' && validPointer(m.event)) {
      await applyRemoteClick(m)
      return {}
    }
    if (m.type === 'closed') {
      await runSiteOperation(async () => {
        const current = (await rtc({ type: 'state' })).state
        if (current.session && current.session !== m.session) return
        const room = await getRoom()
        if (current.phase === 'signaling' && !current.session && room?.session && room.session === m.session) {
          const waiting = {
            tabId: room.tabId, url: room.url, name: room.name, role: 'participant',
            id: crypto.randomUUID(), departedHostId: room.hostId,
          }
          await chrome.storage.session.set({ room: waiting, roomNote: 'Ожидаем участника…' })
          checkRoomAt(waiting, Date.now())
        } else if (current.phase === 'error' && room?.session && room.session === m.session &&
            (room.role === 'host' || m.hadAnswer)) {
          await recordHostLeft(room)
        }
        await chrome.storage.session.remove('warning')
        await clearStreamingTab()
        await clearCastTab(await getCastTab())
      })
      return {}
    }
    if (m.type === 'streamStopped' && uuid(m.pageId)) {
      await runSiteOperation(() => clearStreamingTab(m.pageId, m.closeReceiver === true))
      return {}
    }
    if (m.type === 'castChanged') {
      await runSiteOperation(syncCastTab)
      return {}
    }
    if (m.type === 'castError') {
      await runSiteOperation(async () => {
        const { state } = await rtc({ type: 'state' })
        if (state.session === m.session && state.phase === 'stable') {
          await chrome.storage.session.set({ warning: 'Не удалось начать Web-cast: ' + m.error })
        }
      })
      return {}
    }
    if (m.type === 'remoteSite' && uuid(m.pageId) && uuid(m.navigationId)) {
      await runSiteOperation(async () => {
        const { state } = await rtc({ type: 'state' })
        if (state.session !== m.session || state.stream?.pageId !== m.pageId ||
            state.stream.navigationId !== m.navigationId) return
        const stream = { ...state.stream, session: m.session }
        const current = await getStreamingTab()
        await chrome.storage.session.remove('warning')
        try {
          if (current?.pageId === m.pageId && current.session === m.session) {
            if (current.navigationId !== m.navigationId) await followStreamingPage(current, stream, m.reload)
          } else {
            const site = await bindStreamingTab(stream)
            await updateStreamingTab(site.tabId)
          }
        } catch (error) {
          await stopStreaming(stream, 'Не удалось открыть сайт: ' + error.message)
        }
      })
    }
    return {}
  }
  if (sender.url !== chrome.runtime.getURL('popup.html')) throw new Error('Недопустимый источник')
  if (m.type === 'create' || m.type === 'join') {
    await runSiteOperation(() => openRoom(m.type === 'create' ? 'host' : 'participant', m.url))
  } else if (m.type === 'prepareMedia') {
    await runSiteOperation(async () => {
      if ((await rtc({ type: 'state' })).state.diagnosis) return
      const { mediaSetupSeen } = await chrome.storage.local.get('mediaSetupSeen')
      if (mediaSetupSeen) return
      const { permissions } = await rtc({ type: 'mediaPermissions' })
      if (Object.values(permissions).some(state => state !== 'granted')) await openMediaPermissions()
      await chrome.storage.local.set({ mediaSetupSeen: true })
    })
  } else if (m.type === 'diagnose') {
    const room = await getRoom()
    if (!room?.session || room.error) throw new Error('Для диагностики оставьте комнату открытой')
    await rtc({ type: 'diagnose' })
    checkRoomAt(room, Date.now())
  } else if (m.type === 'toggleDevice') {
    await runSiteOperation(async () => {
      const { permission } = await rtc({ type: 'toggleDevice', kind: m.kind })
      if (permission) await openMediaPermissions(permission)
    })
  } else if (m.type === 'toggleSpeaker') {
    await rtc({ type: 'toggleSpeaker' })
  } else if (m.type === 'capture') {
    await chrome.storage.session.remove('warning')
    await shareActivePage().catch(async error => {
      await chrome.storage.session.set({ warning: error.message })
      throw error
    })
  } else if (m.type === 'pause') {
    await runSiteOperation(async () => {
      const { state } = await rtc({ type: 'state' })
      if (state.stream) await stopStreaming({ ...state.stream, session: state.session }, undefined, true)
    })
  } else if (m.type === 'stop-cast') {
    await runSiteOperation(async () => {
      const { state } = await rtc({ type: 'state' })
      if (state.cast) await rtc({ type: 'stopCast', session: state.session, castId: state.cast.id })
    })
  } else if (m.type === 'disconnect') await runSiteOperation(disconnectRoom)
  else if (m.type !== 'state') throw new Error('Неизвестная команда')
  const stored = await chrome.storage.session.get(['streamingTab', 'warning', 'room', 'roomNote'])
  const { state } = await rtc({ type: 'state' })
  if (stored.room?.error) {
    state.phase = 'error'
    state.status = stored.room.error
  } else if (stored.room && state.phase === 'idle') {
    state.phase = 'signaling'
    state.status = stored.room.role === 'host' ? 'Вы хост' : 'Вы участник'
  }
  return { ...stored, state, name: stored.room?.name ?? await identity }
}
chrome.runtime.onMessage.addListener((m, sender, respond) => {
  if (m.target !== 'background' || sender.id !== chrome.runtime.id) return
  handle(m, sender).then(
    (data) => respond({ ok: true, ...data }),
    (error) => respond({ ok: false, error: error.message }),
  )
  return true
})
chrome.tabs.onRemoved.addListener((tabId) => {
  void runSiteOperation(async () => {
    const [room, site, cast] = await Promise.all([getRoom(), getStreamingTab(), getCastTab()])
    if (room?.tabId === tabId || site?.tabId === tabId) await disconnectRoom()
    else if (cast?.tabId === tabId) await stopCastForTab(cast)
  }).catch(console.warn)
})
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (!change.status && !change.url && change.discarded === undefined) return
  const completedUrl = change.status === 'complete' ? tab.url : undefined
  void runSiteOperation(async () => {
    if (change.url) {
      const cast = await getCastTab()
      if (cast?.tabId === tabId && change.url !== castViewerUrl(cast.id)) await stopCastForTab(cast)
    }
    await updateStreamingTab(tabId, completedUrl)
  }).catch(console.warn)
})
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  void runSiteOperation(async () => {
    const [room, site] = await Promise.all([getRoom(), getStreamingTab()])
    if (room?.tabId === removedTabId) {
      const replacement = { ...room, tabId: addedTabId }
      await chrome.storage.session.set({ room: replacement })
      checkRoomAt(replacement, Date.now())
    }
    if (site?.tabId === removedTabId) {
      await suspendStreamingTab(site, addedTabId)
      await updateStreamingTab(addedTabId)
    }
  }).catch(console.warn)
})
chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  void runSiteOperation(async () => {
    const site = await getStreamingTab()
    if (site?.tabId === tabId && site.attached) {
      if (reason === 'target_closed') await suspendStreamingTab(site)
      else await stopStreaming(site, 'Chrome отключил отладчик. Стриминг приостановлен.')
    }
  }).catch(console.warn)
})

let forwardingClicks = Promise.resolve()
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method !== 'Runtime.bindingCalled' || params.name !== clickBinding || params.payload.length > 12000) return
  const frameId = captureFrameId(source, params.executionContextId)
  if (!frameId) return
  forwardingClicks = forwardingClicks.then(async () => {
    const capture = await getStreamingTab()
    if (!capture?.attached || source.tabId !== capture.tabId) return
    const { navigationId, event, document } = JSON.parse(params.payload)
    if (navigationId !== capture.navigationId || event?.type !== 'click' || !validPointer(event)) return
    const tab = await chrome.tabs.get(capture.tabId)
    if (tab.url !== capture.url || tab.pendingUrl) return
    const root = await rootContext(capture.tabId)
    if (root.loaderId !== capture.loaderId) return
    if (frameId === root.frameId && document !== capture.url) return
    const { frames, selected } = await readStructure(root, frameId)
    if (frameId !== root.frameId && (selected === null || !validFrameResource(document))) return
    await rtc({
      type: 'captureClick', session: capture.session, pageId: capture.pageId, navigationId,
      frames, frame: selected, document, event,
    })
  }).catch(console.warn)
})
