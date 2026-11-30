export const previewPort = 'watch-together-video-preview'
export const castPreviewPort = 'watch-together-cast-preview'
export const castViewerPath = id => 'cast.html#' + id

// Extension pages use a local peer connection because runtime messages cannot carry tracks.
// Gather host candidates before sending SDP so there is no separate ICE message queue.
export async function previewDescription(pc) {
  await pc.setLocalDescription()
  if (pc.iceGatheringState !== 'complete') {
    await new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer)
        pc.removeEventListener('icegatheringstatechange', change)
        resolve()
      }
      const change = () => {
        if (pc.iceGatheringState === 'complete') finish()
      }
      const timer = setTimeout(finish, 1500)
      pc.addEventListener('icegatheringstatechange', change)
    })
  }
  return pc.localDescription?.toJSON()
}

export function servePreview(port, remoteTrack, onClose, kinds = ['video']) {
  const pc = new RTCPeerConnection()
  let transceivers = []
  const refresh = async () => {
    if (pc.signalingState === 'closed') return
    await Promise.all(transceivers.map(({ receiver, sender }) => {
      const track = remoteTrack(receiver.track.kind)
      if (sender.track !== track) return sender.replaceTrack(track)
    }))
  }
  port.onDisconnect.addListener(() => {
    pc.close()
    onClose()
  })
  port.onMessage.addListener(async (offer) => {
    try {
      if (offer?.type !== 'offer' || pc.remoteDescription) return
      await pc.setRemoteDescription(offer)
      const offered = pc.getTransceivers()
      if (offered.length !== kinds.length ||
          offered.some((item, index) => item.receiver.track.kind !== kinds[index])) {
        throw new Error('Некорректное подключение предпросмотра')
      }
      transceivers = offered
      const stream = kinds.length > 1 ? new MediaStream() : null
      for (const item of transceivers) {
        item.direction = 'sendonly'
        if (stream) item.sender.setStreams(stream)
      }
      await refresh()
      const answer = await previewDescription(pc)
      if (pc.signalingState !== 'closed') port.postMessage(answer)
    } catch (error) {
      if (pc.signalingState === 'closed') return
      console.warn(error)
      pc.close()
      onClose()
      port.disconnect()
    }
  })
  return refresh
}
