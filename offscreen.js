import { WatchSession } from './session.js'
import { captureDevice, deviceName, devicePermission, devicePermissions } from './media-devices.js'
import { castPreviewPort, castViewerPath, previewPort, servePreview } from './media-preview.js'

const notify = (type, data = {}) =>
  chrome.runtime.sendMessage({ target: 'background', ...data, type }).catch(() => {})
let receivedSite
let sentStructure
const remoteAudio = document.getElementById('remote-audio')
const previews = new Map()
let audioTrack
let castChoice

function choosingCast() {
  return Boolean(castChoice && !castChoice.cancelled && castChoice.peer === session.peerConnection)
}

function updateMedia() {
  const next = session.remoteTrack('audio')
  if (next !== audioTrack) {
    audioTrack = next
    remoteAudio.srcObject = next ? new MediaStream([next]) : null
    if (next) void remoteAudio.play().catch(console.warn)
  }
  for (const refresh of previews.values()) void refresh().catch(console.warn)
}

async function replayPending(site) {
  if (!site.ready || site.replaying) return
  site.replaying = true
  while (receivedSite === site && site.ready && site.events.length) {
    const click = site.events.shift()
    await notify('remotePointer', {
      pageId: site.pageId,
      navigationId: site.navigationId,
      session: site.session,
      ...click,
    })
  }
  site.replaying = false
}

function trackSite({ pageId, navigationId, frames = [] }, ready = false) {
  sentStructure = null
  receivedSite = { pageId, navigationId, session: session.session, frames, ready, events: [] }
}

function isCurrentSite({ session: id, pageId, navigationId }) {
  return Boolean(receivedSite && receivedSite.pageId === pageId &&
    receivedSite.navigationId === navigationId && receivedSite.session === id)
}

function sendStructure({ pageId, navigationId, frames }) {
  const fingerprint = JSON.stringify(frames)
  if (fingerprint === sentStructure) return
  session.send({ type: 'structure', pageId, navigationId, frames })
  sentStructure = fingerprint
}

const session = new WatchSession({
  onMedia: updateMedia,
  onDiagnosis: id => { void notify('diagnosisPopup', { session: id }) },
  onCast: () => {
    if (castChoice && !session.cast?.local) castChoice.cancelled = true
    updateMedia()
    void notify('castChanged')
  },
  onClose: (id, hadAnswer) => {
    if (castChoice) castChoice.cancelled = true
    receivedSite = null
    void notify('closed', { session: id, hadAnswer })
  },
  onStop: (pageId, sessionId, closeReceiver) => {
    receivedSite = null
    void notify('streamStopped', { session: sessionId, pageId, closeReceiver })
  },
  onSite: ({ pageId, navigationId, frames, reload }) => {
    if (castChoice) castChoice.cancelled = true
    trackSite({ pageId, navigationId, frames })
    void notify('remoteSite', { session: session.session, pageId, navigationId, reload })
  },
  onData: (message) => {
    const site = receivedSite
    if (message.pageId !== site?.pageId) return
    if (message.type === 'structure') {
      site.frames = message.frames
      return
    }
    if (site.suspended) return
    const frame = message.frame === null ? null : site.frames[message.frame]
    if (frame === undefined) return
    if (site.events.length < 256) site.events.push({ frame, document: message.document, event: message.event })
    void replayPending(site)
  },
})
chrome.runtime.onConnect.addListener((port) => {
  let remoteTrack
  let kinds
  if (port.name === previewPort && port.sender?.url === chrome.runtime.getURL('popup.html')) {
    remoteTrack = () => session.remoteTrack('video')
  } else if (port.name === castPreviewPort) {
    const cast = session.cast
    if (!cast || cast.local || port.sender?.url !== chrome.runtime.getURL(castViewerPath(cast.id))) {
      port.disconnect()
      return
    }
    kinds = ['video', 'audio']
    remoteTrack = kind => session.cast === cast
      ? session.remoteTrack(kind === 'video' ? 'castVideo' : 'castAudio') : null
  } else return
  const refresh = servePreview(port, remoteTrack, () => previews.delete(port), kinds)
  previews.set(port, refresh)
})

async function chooseDisplay() {
  if (castChoice || session.phase !== 'stable' || !session.castAvailable)
    throw new Error('Web-cast недоступен в текущем соединении')
  const choice = { peer: session.peerConnection, session: session.session, cancelled: false }
  castChoice = choice
  try {
    const media = await navigator.mediaDevices.getDisplayMedia({
      video: true, audio: { suppressLocalAudioPlayback: false }, selfBrowserSurface: 'exclude',
    })
    await runCommand(() => session.startCast(crypto.randomUUID(), media, choice))
  } catch (error) {
    if (error.name === 'NotAllowedError' || choice.cancelled) return
    void notify('castError', { session: choice.session, error: error.message })
    throw error
  } finally {
    castChoice = null
  }
}

async function toggleDevice(kind, expectedSession, granted) {
  if (!Object.hasOwn(deviceName, kind) || !session.canSendMedia(kind) ||
      (expectedSession && session.session !== expectedSession)) throw new Error('Соединение изменилось')
  if (session.localMedia[kind]) {
    if (!granted) await session.setMedia(kind, null)
    return
  }
  const current = session.session
  if (!granted && await devicePermission(kind) !== 'granted') return { kind, session: current }
  let track
  try {
    track = await captureDevice(kind)
    if (session.session !== current) throw new Error('Соединение изменилось')
    await session.setMedia(kind, track)
  } catch (error) {
    track?.stop()
    if (!granted && error.name === 'NotAllowedError') return { kind, session: current }
    if (error.name === 'NotFoundError') throw new Error('Устройство не найдено: ' + deviceName[kind])
    throw error
  }
}

async function command(message) {
  let permission
  switch (message.type) {
    case 'start':
      try {
        await session.start(message)
      } catch (error) {
        session.fail(error.message)
        throw error
      }
      break
    case 'disconnect':
      if (castChoice) castChoice.cancelled = true
      try {
        if (session.connected) session.broadcast({ type: 'bye' })
      } finally {
        await session.disconnect()
      }
      break
    case 'diagnose':
      session.startDiagnosis()
      break
    case 'captureClick': {
      if (!isCurrentSite(message) || !receivedSite.ready) break
      const { pageId, navigationId, frame, document, event } = message
      sendStructure(message)
      session.send({ type: 'pointer', pageId, navigationId, frame, document, event })
      break
    }
    case 'shareSite':
      if (message.session !== session.session || choosingCast())
        throw new Error('Состояние совместного просмотра изменилось')
      session.send({ type: 'site', pageId: message.pageId, url: message.url, frames: message.frames })
      trackSite(session.stream, true)
      sentStructure = JSON.stringify(message.frames)
      break
    case 'navigateSite': {
      if (!isCurrentSite(message)) break
      const { pageId, url, nextNavigationId, reload } = message
      session.send({
        type: 'navigate', pageId, url, navigationId: nextNavigationId, revision: session.stream.revision + 1, reload,
      })
      trackSite(session.stream)
      break
    }
    case 'siteUnavailable':
      if (!isCurrentSite(message)) break
      receivedSite.suspended = true
      receivedSite.ready = false
      receivedSite.events.length = 0
      sentStructure = null
      break
    case 'siteReady':
      if (!isCurrentSite(message)) break
      receivedSite.suspended = false
      receivedSite.ready = true
      void replayPending(receivedSite)
      sendStructure(message)
      break
    case 'stopStreaming':
      if (message.session === session.session && message.pageId === session.stream?.pageId) {
        session.send({ type: 'stop', pageId: message.pageId, closeReceiver: message.closeReceiver })
      }
      break
    case 'stopCast':
      if (message.session === session.session) session.stopCast(message.castId)
      break
    case 'roomText': {
      const current = session.session
      try {
        await session.receive(message.text)
      } catch (error) {
        if (session.session !== current) break
        session.fail(error.message)
        throw error
      }
      break
    }
    case 'ack':
      session.outbox = session.outbox.filter((item) => !message.ids.includes(item.id))
      break
    case 'toggleDevice':
      permission = await toggleDevice(message.kind, message.session, message.granted)
      break
    case 'mediaPermissions':
      return { permissions: await devicePermissions() }
    case 'toggleSpeaker':
      if (!session.connected) throw new Error('Нет соединения')
      remoteAudio.muted = !remoteAudio.muted
      if (!remoteAudio.muted && audioTrack) await remoteAudio.play()
      break
    case 'state':
      break
    default:
      throw new Error('Неизвестная команда')
  }

  const state = session.state()
  state.castPending = choosingCast()
  state.media.speaker = !remoteAudio.muted
  return { state, outbox: session.outbox, permission }
}

let serial = Promise.resolve()
function runCommand(operation) {
  const result = serial.then(operation)
  serial = result.catch(() => {})
  return result
}

chrome.runtime.onMessage.addListener((m, sender, respond) => {
  if (m?.target !== 'offscreen' || sender.id !== chrome.runtime.id) return
  let operation
  if (m.type === 'cast' && sender.url === chrome.runtime.getURL('popup.html')) {
    // Call immediately to keep the activation passed by the popup click.
    operation = chooseDisplay()
  } else if (!sender.tab && sender.url !== chrome.runtime.getURL('popup.html')) {
    operation = runCommand(() => command(m))
  } else return
  operation.then(
    (result) => respond({ ok: true, ...result }),
    (e) => respond({ ok: false, error: e.message }),
  )
  return true
})
