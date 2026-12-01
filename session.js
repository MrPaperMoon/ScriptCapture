import { STUN, decodeSignal, validFrameResource, validPointer, validStructure, webUrl } from './protocol.js'
import { readSignals, isName, isSessionName, roomLink, uuid } from './room-protocol.js'
import { UdpDiagnosis, udpDiagnosisStatus } from './udp-diagnosis.js'

const mediaKinds = { audio: 'audio', video: 'video', castVideo: 'video', castAudio: 'audio' }

function mediaSlots(pc) {
  const slots = {}
  for (const transceiver of pc.getTransceivers()) {
    const { kind } = transceiver.receiver.track
    // The first audio and video sections carry the call. The second pair carries Web-cast.
    const slot = slots[kind] ? (kind === 'video' ? 'castVideo' : 'castAudio') : kind
    slots[slot] = transceiver
  }
  return slots
}

export class WatchSession {
  constructor({
    onState = () => {},
    onClose = () => {},
    onData = () => {},
    onSite = () => {},
    onStop = () => {},
    onMedia = () => {},
    onCast = () => {},
    onDiagnosis = () => {},
  } = {}) {
    this.onSite = onSite
    this.onStop = onStop
    this.onState = onState
    this.onClose = onClose
    this.onData = onData
    this.onMedia = onMedia
    this.onCast = onCast
    this.onDiagnosis = onDiagnosis
    this.localMedia = {}
    this.peers = new Map()
    this.seen = new Set()
    this.outbox = []
    this.phase = 'idle'
    this.status = 'Готов к подключению'
  }
  get negotiating() {
    return this.phase === 'connection' || this.phase === 'reconnecting'
  }
  get connected() {
    return this.phase === 'stable' || this.phase === 'streaming'
  }
  get peerConnection() {
    return this.peers.values().next().value
  }
  mediaSender(peer, kind) {
    return peer?.pc ? mediaSlots(peer.pc)[kind] : undefined
  }
  canSendMedia(kind) {
    const direction = this.mediaSender(this.peerConnection, kind)?.currentDirection
    return this.connected && (direction === 'sendrecv' || direction === 'sendonly')
  }
  remoteTrack(kind) {
    return this.peerConnection?.remoteMedia[kind] ?? null
  }
  async setMedia(kind, track) {
    const peer = this.peerConnection
    const previous = this.localMedia[kind]
    if (!track) {
      previous?.stop()
      delete this.localMedia[kind]
      this.mediaChanged(kind)
    } else if (!this.canSendMedia(kind)) {
      throw new Error('Медиа недоступно в текущем соединении')
    }
    await this.mediaSender(peer, kind)?.sender.replaceTrack(track)
    if (!track) return
    if (peer !== this.peerConnection || !this.connected) throw new Error('Соединение изменилось')
    previous?.stop()
    this.localMedia[kind] = track
    track.onended = () => {
      if (this.localMedia[kind] === track) void this.setMedia(kind, null).catch(console.warn)
    }
    this.mediaChanged(kind)
  }
  mediaChanged(kind) {
    this.onMedia()
    if (kind === 'video' && this.connected) this.sendCameraState()
  }
  sendCameraState() {
    const peer = this.peerConnection
    if (this.mediaSender(peer, 'video')?.currentDirection !== 'sendrecv' || peer.channel?.readyState !== 'open') return
    try {
      this.broadcast({ type: 'camera', enabled: Boolean(this.localMedia.video) })
    } catch (error) {
      console.warn(error)
    }
  }
  get castAvailable() {
    return this.canSendMedia('castVideo') && this.canSendMedia('castAudio')
  }
  async startCast(id, media, request) {
    const { peer } = request
    const [video] = media.getVideoTracks()
    const [audio] = media.getAudioTracks()
    const tracks = { castVideo: video, castAudio: audio }
    try {
      if (request.cancelled || peer !== this.peerConnection || this.phase !== 'stable' || !this.castAvailable ||
          video?.readyState !== 'live')
        throw new Error('Состояние трансляции изменилось')
      for (const [kind, track] of Object.entries(tracks)) {
        if (track) await this.mediaSender(peer, kind).sender.replaceTrack(track)
      }
      if (request.cancelled || peer !== this.peerConnection || this.phase !== 'stable' || video.readyState !== 'live')
        throw new Error('Не удалось начать трансляцию')
      this.broadcast({ type: 'cast', castId: id })
    } catch (error) {
      this.releaseCastTracks(tracks, peer)
      throw error
    }
    this.cast = { id, local: true, tracks }
    video.addEventListener('ended', () => this.stopCast(id), { once: true })
    this.transition('streaming', 'Вы показываете экран')
    this.onCast()
  }
  releaseCastTracks(tracks, peer) {
    for (const [kind, track] of Object.entries(tracks)) {
      if (!track) continue
      track.stop()
      const sender = this.mediaSender(peer, kind)?.sender
      if (sender?.track === track) void sender.replaceTrack(null).catch(console.warn)
    }
  }
  endCast() {
    const cast = this.cast
    if (!cast) return
    this.cast = null
    if (cast.tracks) this.releaseCastTracks(cast.tracks, this.peerConnection)
    this.onCast()
  }
  stopCast(id, notifyPeer = true) {
    if (this.cast?.id !== id) return
    if (notifyPeer) {
      try {
        this.broadcast({ type: 'castStop', castId: id })
      } catch (error) {
        console.warn(error)
      }
    }
    this.endCast()
    this.transition('stable', 'Web-cast завершён')
  }
  acceptsPresentation(id) {
    const current = this.stream?.pageId ?? this.cast?.id
    // Concurrent Capture and Web-cast requests converge on the same presentation.
    return !current || id < current
  }
  state() {
    return {
      id: this.id,
      session: this.session,
      phase: this.phase,
      status: this.status,
      diagnosis: this.diagnosisNotice(),
      stream: this.stream ?? null,
      cast: this.cast ? { id: this.cast.id, local: this.cast.local } : null,
      castAvailable: this.castAvailable,
      peers: this.peers.size,
      connected: [...this.peers.values()].filter((p) => p.channel?.readyState === 'open').length,
      media: {
        microphone: Boolean(this.localMedia.audio), camera: Boolean(this.localMedia.video),
        remoteCamera: Boolean(this.peerConnection?.remoteCamera),
        audioAvailable: this.canSendMedia('audio'), videoAvailable: this.canSendMedia('video'),
      },
    }
  }
  diagnosisNotice() {
    const available = Boolean(this.session && this.connectionIssue)
    if (!available && !this.diagnosis) return null
    const result = this.diagnosis?.result
    return {
      session: this.diagnosis?.session ?? this.session,
      available,
      running: result === 'checking',
      status: udpDiagnosisStatus[result] ?? '',
    }
  }
  clearDiagnosis() {
    clearTimeout(this.diagnosis?.timer)
    this.diagnosis?.probe?.stop()
    this.diagnosis = null
  }
  reportConnectionIssue(id, publish) {
    const { session, generation } = this
    if (!session || !id || (this.connectionIssue?.peer === id && this.connectionIssue.generation === generation)) return
    if (this.diagnosis?.result !== 'checking') this.clearDiagnosis()
    this.connectionIssue = { peer: id, generation }
    if (publish) this.signal(id, 'rtcCheck', { check: { type: 'failure' } })
  }
  startDiagnosis() {
    const peer = this.connectionIssue?.peer
    if (!this.session || !peer) throw new Error('Диагностика доступна после ошибки соединения')
    if (this.diagnosis?.result === 'checking') return
    if (this.host === this.id) this.beginDiagnosis(peer, crypto.randomUUID())
    else {
      this.createDiagnosis(peer, null)
      this.signal(peer, 'rtcCheck', { check: { type: 'request' } })
    }
  }
  createDiagnosis(peer, run) {
    this.clearDiagnosis()
    const diagnosis = { session: this.session, peer, run, result: 'checking' }
    diagnosis.timer = setTimeout(() => this.completeDiagnosis(diagnosis, 'inconclusive'), 25000)
    this.diagnosis = diagnosis
    return diagnosis
  }
  beginDiagnosis(peer, run) {
    const diagnosis = this.createDiagnosis(peer, run)
    const send = check => this.signal(peer, 'rtcCheck', { check: { ...check, run } })
    const offerer = this.host === this.id
    const probe = new UdpDiagnosis({
      offerer,
      send: check => {
        if (this.diagnosis === diagnosis && this.session === diagnosis.session) send(check)
      },
      onResult: result => {
        if (this.diagnosis !== diagnosis) return
        diagnosis.localResult = result
        send({ type: 'result', result })
        this.checkDiagnosisResults(diagnosis)
      },
    })
    diagnosis.probe = probe
    if (offerer) send({ type: 'start' })
    probe.start()
  }
  checkDiagnosisResults(diagnosis) {
    const { localResult, remoteResult } = diagnosis
    if (!localResult || !remoteResult) return
    const results = [localResult, remoteResult]
    this.completeDiagnosis(diagnosis, results.includes('inconclusive') ? 'inconclusive'
      : results.includes('failed') ? 'failed' : 'ok')
  }
  completeDiagnosis(diagnosis, result) {
    if (this.diagnosis !== diagnosis || diagnosis.result !== 'checking') return
    clearTimeout(diagnosis.timer)
    diagnosis.probe?.stop()
    diagnosis.result = result
    this.onDiagnosis(diagnosis.session)
  }
  webRtcFailure(id, reason) {
    const peer = this.peers.get(id)
    if (peer) return this.recover(id, peer, reason)
    this.holdConnectionError(id, reason)
  }
  holdConnectionError(id, reason) {
    this.outbox = this.outbox.filter(message => message.type === 'rtcCheck')
    this.reportConnectionIssue(id, true)
    clearTimeout(this.timer)
    for (const track of Object.values(this.localMedia)) track.stop()
    this.localMedia = {}
    for (const peerId of this.peers.keys()) this.releasePeer(peerId)
    this.endStream()
    this.endCast()
    // Keep the Avito session open so either participant can request a check.
    this.transition('error', reason)
  }
  transition(phase, status) {
    const changed = this.phase !== phase
    this.phase = phase
    this.status = status
    if (changed) this.onState(phase, status)
  }
  startStream({ pageId, url, navigationId = pageId, revision = 0 }) {
    this.stream = { pageId, url: webUrl(url), navigationId, revision }
    this.transition('streaming', 'Страница синхронизируется')
  }
  endStream(closeReceiver = false) {
    if (!this.stream) return
    const { pageId } = this.stream
    this.stream = null
    this.onStop(pageId, this.session, closeReceiver)
  }
  pauseStream(closeReceiver) {
    this.endStream(closeReceiver)
    this.transition('stable', 'Стриминг приостановлен')
  }
  async start({ session, name, host, hostId, turn, cast }) {
    if (!isSessionName(session) || ![name, host].every(isName)) {
      throw new Error('Некорректная комната')
    }
    if (this.phase !== 'idle' && !(this.phase === 'signaling' && !this.session)) {
      throw new Error('Сначала отключитесь от текущей комнаты')
    }
    this.clearDiagnosis()
    this.id = name
    this.session = session
    this.host = host
    this.hostId = hostId
    this.hostSupportsCast = cast === true
    this.partner = host === name ? null : host
    this.generation = 0
    this.rtcConfig = turn ? { iceServers: [...STUN.iceServers, turn] } : STUN
    if (host === name) {
      this.transition('signaling', 'Ожидаем участника. Скопируйте ссылку на комнату.')
      return
    }
    this.transition('connection', 'Устанавливаем соединение')
    this.timer = setTimeout(() => this.webRtcFailure(host, 'Истекло время установки соединения WebRTC'), 180000)
    await this.offer(host)
  }
  async offer(partner) {
    const session = this.session
    try {
      const peer = this.peer(partner, true)
      const castStream = this.hostSupportsCast ? new MediaStream() : null
      for (const [kind, mediaKind] of Object.entries(mediaKinds)) {
        if (!castStream && kind !== mediaKind) continue
        const { sender } = peer.pc.addTransceiver(mediaKind, {
          streams: kind === mediaKind ? [] : [castStream],
        })
        if (this.localMedia[kind]) await sender.replaceTrack(this.localMedia[kind])
      }
      await peer.pc.setLocalDescription(await peer.pc.createOffer())
      if (this.peers.get(partner) === peer) this.publishDescription(partner, peer, 'offer')
    } catch (error) {
      if (this.session === session) this.webRtcFailure(partner, 'Ошибка WebRTC: ' + error.message)
    }
  }
  publishDescription(id, peer, type) {
    this.signal(id, type, { description: peer.pc.localDescription.toJSON() })
    for (const candidate of peer.localCandidates) this.signal(id, 'ice', { candidate })
    peer.localCandidates = null
  }
  signal(to, type, data = {}) {
    if (this.phase === 'idle' || (this.phase === 'error' && type !== 'rtcCheck')) return
    if (this.outbox.length >= 200) throw new Error('Слишком много сообщений подключения')
    this.outbox.push({
      session: this.session,
      id: crypto.randomUUID(),
      from: this.id,
      to,
      type,
      generation: this.generation,
      ...data,
    })
  }
  releasePeer(id) {
    const previous = this.peers.get(id)
    if (!previous) return
    this.peers.delete(id)
    clearTimeout(previous.timer)
    clearTimeout(previous.lostTimer)
    previous.pc.close()
    this.onMedia()
  }
  recover(id, peer, reason, check = true) {
    if (this.peers.get(id) !== peer || peer.closing) return
    if (!peer.opened) {
      this.holdConnectionError(id, reason)
      return
    }
    if (check) this.reportConnectionIssue(id, true)
    this.releasePeer(id)
    this.endStream()
    this.endCast()
    this.transition('reconnecting', 'Восстанавливаем соединение через комнату Avito…')
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.webRtcFailure(id, 'Участник не ответил при восстановлении соединения'), 180000)
    if (this.host === this.id) {
      this.generation++
      this.signal(id, 'restart')
    } else {
      this.signal(id, 'reconnect')
    }
  }
  peer(id, initiator) {
    if (this.peers.size) throw new Error('Оба места заняты')
    const pc = new RTCPeerConnection(this.rtcConfig),
      p = { pc, candidates: [], localCandidates: [], channel: null, remoteMedia: {} }
    this.peers.set(id, p)
    pc.ontrack = ({ track, transceiver }) => {
      if (this.peers.get(id) !== p) return
      const slot = Object.entries(mediaSlots(pc)).find(([, item]) => item === transceiver)?.[0]
      if (!slot) return
      p.remoteMedia[slot] = track
      this.onMedia()
    }
    p.timer = setTimeout(() => {
      if (this.peers.get(id) === p)
        this.recover(id, p, 'Истекло время установки соединения WebRTC')
    }, 180000)
    pc.onicecandidate = ({ candidate }) => {
      if (this.peers.get(id) !== p) return
      try {
        const value = candidate?.toJSON() ?? null
        if (p.localCandidates) p.localCandidates.push(value)
        else this.signal(id, 'ice', { candidate: value })
      } catch (e) {
        this.fail(e.message)
      }
    }
    const connectionFailure = () => {
      const stage = p.opened ? 'Открытый канал прервался' : 'Канал WebRTC не открылся'
      const dtls = pc.sctp?.transport?.state ?? 'недоступно'
      const detail = 'ICE: ' + pc.iceConnectionState + ', DTLS: ' + dtls + ', соединение: ' + pc.connectionState
      return stage + ' (' + detail + ')'
    }
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') this.recover(id, p, connectionFailure())
    }
    pc.onconnectionstatechange = () => {
      if (this.peers.get(id) !== p) return
      if (['failed', 'closed'].includes(pc.connectionState)) this.recover(id, p, connectionFailure())
      if (pc.connectionState === 'disconnected')
        p.lostTimer ??= setTimeout(() => this.recover(id, p, connectionFailure()), 15000)
      else {
        clearTimeout(p.lostTimer)
        p.lostTimer = null
      }
    }
    pc.ondatachannel = ({ channel }) => this.bind(id, p, channel)
    if (initiator) this.bind(id, p, pc.createDataChannel('watch-together', { ordered: true }))
    return p
  }
  bind(id, p, channel) {
    if (p.channel || channel.label !== 'watch-together') {
      channel.close()
      return
    }
    p.channel = channel
    channel.onopen = () => {
      if (this.peers.get(id) !== p) return
      p.opened = true
      clearTimeout(p.timer)
      if (this.host === this.id) this.finish()
    }
    channel.onclose = () => {
      if (this.peers.get(id) === p) this.recover(id, p, 'Участник отключился')
    }
    channel.onerror = () => {
      if (this.peers.get(id) === p) this.recover(id, p, 'Ошибка DataChannel')
    }
    channel.onmessage = ({ data }) => {
      if (this.peers.get(id) !== p || p.closing) return
      try {
        if (typeof data !== 'string' || data.length > 65536) throw new Error('Некорректное сообщение')
        const m = JSON.parse(data)
        if (m.type === 'bye') {
          this.close('Ожидаем участника…', 'signaling')
          return
        }
        if (m.type === 'start' && id === this.host && this.host !== this.id && this.negotiating) {
          this.ready()
          return
        }
        if (!this.connected) throw new Error('Команда до старта просмотра')
        if (m.type === 'camera' && typeof m.enabled === 'boolean') {
          p.remoteCamera = m.enabled
          this.onMedia()
          return
        }
        if (m.type === 'cast' || m.type === 'castStop') {
          if (!uuid(m.castId)) throw new Error('Некорректный идентификатор Web-cast')
          if (m.type === 'castStop') {
            this.stopCast(m.castId, false)
          } else if (this.castAvailable && this.acceptsPresentation(m.castId)) {
            this.endStream(true)
            this.endCast()
            this.cast = { id: m.castId, local: false }
            this.transition('streaming', 'Собеседник показывает экран')
            this.onCast()
          }
          return
        }
        this.validateData(m)
        if (m.type === 'site') {
          if (!this.acceptsPresentation(m.pageId)) return
          this.endStream()
          this.endCast()
          this.startStream({ pageId: m.pageId, url: m.url })
          this.onSite({ ...this.stream, frames: m.frames })
          return
        }
        if (m.pageId !== this.stream?.pageId) return
        if (m.type === 'stop') {
          this.pauseStream(m.closeReceiver)
          return
        }
        if (m.type === 'navigate') {
          const { revision, navigationId } = this.stream
          // Both peers can navigate at once. Order concurrent changes by ID.
          if (m.revision < revision || (m.revision === revision && m.navigationId >= navigationId)) return
          this.startStream(m)
          this.onSite({ ...this.stream, reload: m.reload })
          return
        }
        if ((m.navigationId ?? m.pageId) === this.stream.navigationId) this.onData(m)
      } catch (e) {
        this.fail(e.message)
      }
    }
  }
  validateData(m) {
    if (!uuid(m.pageId)) throw new Error('Некорректный идентификатор сайта')
    if (m.type === 'stop' && (m.closeReceiver === undefined || typeof m.closeReceiver === 'boolean')) return
    if (m.type === 'site' || m.type === 'navigate') {
      if (roomLink(webUrl(m.url))) throw new Error('Адрес комнаты нельзя открыть для просмотра')
    }
    if (m.type === 'navigate') {
      if (!uuid(m.navigationId) || !Number.isSafeInteger(m.revision) || m.revision < 1 ||
          typeof m.reload !== 'boolean') throw new Error('Некорректное обновление страницы')
      return
    }
    if (m.navigationId !== undefined && !uuid(m.navigationId)) throw new Error('Некорректная версия страницы')
    if (m.type === 'site' || m.type === 'structure') {
      if (!validStructure(m.frames)) throw new Error('Некорректная структура iframe')
      return
    }
    const validFrame = m.frame === null ||
      (Number.isInteger(m.frame) && m.frame >= 0 && m.frame < 128 && validFrameResource(m.document))
    if (m.type !== 'pointer' || !validFrame || m.event?.type !== 'click' || !validPointer(m.event)) {
      throw new Error('Неизвестная команда')
    }
  }
  broadcast(m) {
    if ([...this.peers.values()].some(p => p.channel?.readyState !== 'open' ||
        (!['navigate', 'stop', 'bye', 'camera', 'castStop'].includes(m.type) && p.channel.bufferedAmount > 65536)))
      throw new Error('Канал не готов или перегружен')
    const wire = JSON.stringify(m)
    if (new TextEncoder().encode(wire).length > 65536) throw new Error('Сообщение превышает лимит DataChannel')
    for (const peer of this.peers.values()) peer.channel.send(wire)
  }
  send(m) {
    if (m.type === 'site' ? this.phase !== 'stable' : this.stream?.pageId !== m.pageId)
      throw new Error('Состояние стриминга изменилось')
    this.validateData(m)
    this.broadcast(m)
    if (m.type === 'site' || m.type === 'navigate') this.startStream(m)
    if (m.type === 'stop') this.pauseStream(m.closeReceiver)
  }
  finish() {
    if (this.host !== this.id || !this.negotiating) throw new Error('Ожидаем создателя комнаты')
    if (!this.peers.size) throw new Error('Ожидаем хотя бы одного участника')
    this.broadcast({ type: 'start' })
    this.ready()
  }
  ready() {
    clearTimeout(this.timer)
    this.connectionIssue = null
    this.transition('stable', 'Соединение установлено')
    this.sendCameraState()
  }
  async receiveDiagnosis(m) {
    if (m.to !== this.id || m.from === this.id || this.seen.has(m.id)) return
    if (this.partner && m.from !== this.partner) return
    if (this.host !== this.id && m.from !== this.host) return
    const check = m.check
    if (check.type === 'failure' && m.generation !== this.generation) return
    if (this.seen.size >= 5000) throw new Error('Слишком много сообщений в комнате')
    this.seen.add(m.id)
    const diagnosis = this.diagnosis
    const knownPeer = this.connectionIssue?.peer === m.from
    if (check.type === 'failure') {
      this.reportConnectionIssue(m.from, false)
    } else if (check.type === 'request' && this.host === this.id && knownPeer) {
      this.startDiagnosis()
    } else if (check.type === 'start' && this.host !== this.id &&
        (knownPeer || (diagnosis?.peer === m.from && diagnosis.result === 'checking'))) {
      if (diagnosis?.run !== check.run) this.beginDiagnosis(m.from, check.run)
    } else if (diagnosis?.run && diagnosis.run === check.run && diagnosis.peer === m.from && diagnosis.result === 'checking') {
      if (check.type === 'result') {
        diagnosis.remoteResult = check.result
        this.checkDiagnosisResults(diagnosis)
      } else {
        await diagnosis.probe.receive(check)
      }
    }
  }
  async receive(text) {
    if (!this.session) return
    const session = this.session
    const messages = readSignals(text, session)
    for (const m of messages) {
      if (this.session !== session) return
      if (m.type === 'rtcCheck') await this.receiveDiagnosis(m)
    }
    // An open DataChannel still receives bye. During handshake, the editor is the only notification path.
    if (!this.connected && this.hostId && messages.some(m =>
      m.type === 'hostLeft' && m.session === session && m.hostId === this.hostId)) {
      this.connectionFailed('Попытка подключения завершена')
      return
    }
    if (this.phase === 'error') return
    for (const m of messages) {
      if (this.session !== session) return
      if (m.type === 'rtcCheck') continue
      if (this.partner && m.from !== this.partner) continue
      if (m.to !== this.id || m.from === this.id || this.seen.has(m.id)) continue
      if (this.host !== this.id && m.from !== this.host) continue
      if (this.seen.size >= 5000) throw new Error('Слишком много сообщений в комнате')
      this.seen.add(m.id)
      const p = this.peers.get(m.from)
      const generation = m.generation ?? 0
      if (
        m.type === 'restart' &&
        m.from === this.host &&
        Number.isSafeInteger(generation) &&
        generation === this.generation + 1
      ) {
        this.releasePeer(m.from)
        this.endStream()
        this.endCast()
        this.generation = generation
        this.transition('reconnecting', 'Восстанавливаем соединение через комнату Avito…')
        clearTimeout(this.timer)
        this.timer = setTimeout(() => this.webRtcFailure(m.from, 'Истекло время восстановления соединения'), 180000)
        await this.offer(m.from)
        continue
      }
      // Candidates and descriptions belong to one ICE generation.
      if (generation !== this.generation) continue
      if (m.type === 'reconnect' && this.host === this.id && p?.opened) {
        this.recover(m.from, p, 'Участник запросил переподключение', false)
        continue
      }
      try {
        await this.receivePeerSignal(m, p)
      } catch (error) {
        if (this.session !== session) return
        this.webRtcFailure(m.from, 'Ошибка WebRTC: ' + error.message)
      }
    }
  }
  async receivePeerSignal(m, p) {
    if (m.type === 'offer' && this.host === this.id) {
      if (p?.pc.remoteDescription) return
      if (m.description?.type !== 'offer') throw new Error('Ожидается offer')
      const description = decodeSignal(JSON.stringify({ v: 1, ...m.description }))
      this.partner = m.from
      p ??= this.peer(m.from, false)
      await p.pc.setRemoteDescription(description)
      if (this.peers.get(m.from) !== p) return
      const castStream = new MediaStream()
      for (const [kind, transceiver] of Object.entries(mediaSlots(p.pc))) {
        if (transceiver.stopped) continue
        transceiver.direction = 'sendrecv'
        if (kind !== transceiver.receiver.track.kind) transceiver.sender.setStreams(castStream)
        const track = this.localMedia[kind]
        if (track) await transceiver.sender.replaceTrack(track)
      }
      if (this.phase === 'signaling') this.transition('connection', 'Устанавливаем соединение')
      for (const c of p.candidates) await p.pc.addIceCandidate(c)
      p.candidates = []
      await p.pc.setLocalDescription(await p.pc.createAnswer())
      if (this.peers.get(m.from) !== p) return
      this.publishDescription(m.from, p, 'answer')
    } else if (
      m.type === 'answer' &&
      this.host !== this.id &&
      p?.pc.signalingState === 'have-local-offer'
    ) {
      if (m.description?.type !== 'answer') throw new Error('Ожидается answer')
      await p.pc.setRemoteDescription(decodeSignal(JSON.stringify({ v: 1, ...m.description })))
      for (const c of p.candidates) await p.pc.addIceCandidate(c)
      p.candidates = []
    } else if (m.type === 'ice' && p) {
      if (
        m.candidate !== null &&
        (!m.candidate || typeof m.candidate.candidate !== 'string' || m.candidate.candidate.length > 4096)
      )
        throw new Error('Неверный ICE-кандидат')
      if (p.pc.remoteDescription) await p.pc.addIceCandidate(m.candidate)
      else {
        if (p.candidates.length >= 128) throw new Error('Слишком много ICE-кандидатов')
        p.candidates.push(m.candidate)
      }
    }
  }
  fail(reason) {
    this.close(reason, 'error')
  }
  connectionFailed(reason) {
    if (this.host === this.id) this.close(reason + '. Ожидаем участника…', 'signaling')
    else this.fail(reason)
  }
  async disconnect() {
    const peer = this.peers.values().next().value
    try {
      if (this.connected && peer?.channel?.readyState === 'open') {
        const channel = peer.channel
        peer.closing = true
        // Closing the DataChannel lets WebRTC flush the queued bye before closing the peer.
        await new Promise(resolve => {
          const timer = setTimeout(finish, 1000)
          function finish() {
            clearTimeout(timer)
            channel.removeEventListener('close', finish)
            resolve()
          }
          channel.addEventListener('close', finish, { once: true })
          channel.close()
        })
      }
    } finally {
      this.close()
    }
  }
  close(reason = 'Соединение закрыто', phase = 'idle') {
    const previous = this.session
    const hadAnswer = phase === 'error' && this.host !== this.id &&
      Boolean(this.peers.get(this.host)?.pc.remoteDescription)
    clearTimeout(this.timer)
    if (phase === 'idle') this.clearDiagnosis()
    else if (this.diagnosis?.session === previous && this.diagnosis?.result === 'checking') {
      this.completeDiagnosis(this.diagnosis, 'inconclusive')
    }
    this.connectionIssue = null
    for (const track of Object.values(this.localMedia)) track.stop()
    this.localMedia = {}
    for (const id of this.peers.keys()) this.releasePeer(id)
    this.endStream()
    this.endCast()
    this.transition(phase, reason)
    this.outbox = []
    this.seen.clear()
    this.session = null
    this.host = null
    this.hostId = null
    this.partner = null
    this.onClose(previous, hadAnswer)
  }
}
