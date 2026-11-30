import { castPreviewPort, previewDescription } from './media-preview.js'

const frame = document.getElementById('player')
const status = document.getElementById('status')

function connect(video) {
  const pc = new RTCPeerConnection()
  const port = chrome.runtime.connect({ name: castPreviewPort })
  const media = new MediaStream()
  let closed = false
  video.srcObject = media
  video.onplaying = () => { status.hidden = true }
  video.onloadeddata = () => {
    void video.play().catch(() => {
      if (!closed) status.textContent = 'Нажмите Play, чтобы начать просмотр.'
    })
  }

  function close(error) {
    if (closed) return
    closed = true
    pc.close()
    port.disconnect()
    video.srcObject = null
    status.textContent = error ? 'Не удалось подключить трансляцию: ' + error.message : 'Трансляция завершена.'
    status.hidden = false
  }

  pc.addTransceiver('video', { direction: 'recvonly' })
  pc.addTransceiver('audio', { direction: 'recvonly' })
  pc.ontrack = ({ track }) => media.addTrack(track)
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') close(new Error('Соединение с проигрывателем прервалось'))
  }
  port.onDisconnect.addListener(() => close())
  port.onMessage.addListener(answer => void pc.setRemoteDescription(answer).catch(close))
  void previewDescription(pc).then(offer => {
    if (!closed) port.postMessage(offer)
  }).catch(close)
}

const video = frame.contentDocument?.querySelector('video')
if (video) connect(video)
else frame.addEventListener('load', () => connect(frame.contentDocument.querySelector('video')), { once: true })
