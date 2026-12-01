import assert from 'node:assert/strict'
import { test } from 'node:test'
import { signalLine } from '../room-protocol.js'
import { WatchSession } from '../session.js'
import { udpDiagnosisStatus } from '../udp-diagnosis.js'

class PeerConnection {
  constructor() {
    this.signalingState = 'stable'
    this.iceConnectionState = 'new'
    this.remoteCandidates = []
  }
  createDataChannel(label) { return this.channel = { label, send() {} } }
  addTransceiver() { return { sender: {} } }
  getTransceivers() { return [] }
  async createOffer() { return { type: 'offer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' } }
  async createAnswer() { return { ...await this.createOffer(), type: 'answer' } }
  async setLocalDescription(description) {
    this.localDescription = { toJSON: () => description }
    this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable'
  }
  async setRemoteDescription(description) { this.remoteDescription = description }
  async addIceCandidate(candidate) { this.remoteCandidates.push(candidate) }
  close() { this.closed = true }
  fail(iceOnly) {
    this.iceConnectionState = 'failed'
    this.connectionState = 'failed'
    if (iceOnly) this.oniceconnectionstatechange()
    else this.onconnectionstatechange()
  }
  emitCandidate(type, protocol = 'udp') {
    this.onicecandidate({ candidate: {
      protocol,
      type,
      toJSON: () => ({ candidate: `candidate:1 1 ${protocol} 1 198.51.100.1 54321 typ ${type}`, sdpMid: '0' }),
    } })
  }
}

async function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const saved = { RTCPeerConnection: globalThis.RTCPeerConnection, MediaStream: globalThis.MediaStream }
  globalThis.RTCPeerConnection = PeerConnection
  globalThis.MediaStream = class {}
  const notifications = []
  const host = new WatchSession({ onDiagnosis: () => notifications.push('Host') })
  const guest = new WatchSession({ onDiagnosis: () => notifications.push('Guest') })
  t.after(() => {
    host.close()
    guest.close()
    Object.assign(globalThis, saved)
  })

  const session = 'udp-test'
  const hostId = 'c61e9c20-aa25-4b2f-b117-f48e96af63a3'
  await host.start({ session, hostId, name: 'Host', host: 'Host' })
  await guest.start({ session, hostId, name: 'Guest', host: 'Host' })
  let room = ''
  async function exchange() {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve()
      room += [...host.outbox.splice(0), ...guest.outbox.splice(0)].map(signalLine).join('')
      await host.receive(room)
      await guest.receive(room)
    }
  }
  await exchange()
  return { host, guest, notifications, exchange, session }
}

for (const initiator of ['Host', 'Guest']) {
  test(`failure on ${initiator} shows both buttons and ${initiator} can start a check`, async t => {
    const { host, guest, notifications, exchange, session } = await setup(t)
    assert.throws(() => host.startDiagnosis(), /после ошибки/)
    assert.equal(guest.state().diagnosis, null)

    const failed = initiator === 'Host' ? host : guest
    failed.peerConnection.pc.fail(initiator === 'Host')
    await exchange()
    for (const side of [host, guest]) {
      assert.equal(side.diagnosis, null)
      assert.equal(side.state().diagnosis.available, true)
      assert.equal(side.state().diagnosis.status, '')
      assert.equal(side.session, session)
    }
    assert.deepEqual(notifications, [])

    failed.startDiagnosis()
    await exchange()
    assert.equal(host.diagnosis.run, guest.diagnosis.run)
    const hostProbe = host.diagnosis.probe.pc
    const guestProbe = guest.diagnosis.probe.pc
    hostProbe.emitCandidate('srflx')
    guestProbe.emitCandidate('host')
    guestProbe.emitCandidate('host', 'tcp')
    await exchange()
    assert.equal(hostProbe.remoteCandidates.length, 1)
    assert.match(guestProbe.remoteCandidates[0].candidate, /typ srflx/)

    hostProbe.channel.onmessage({ data: 'reply' })
    await exchange()
    assert.deepEqual(notifications, [])
    t.mock.timers.tick(15000)
    await exchange()
    assert.equal(host.state().diagnosis.status, udpDiagnosisStatus.failed)
    assert.equal(guest.state().diagnosis.status, udpDiagnosisStatus.failed)
    assert.deepEqual(notifications.sort(), ['Guest', 'Host'])
    assert.equal(hostProbe.closed, true)
    assert.equal(guestProbe.closed, true)
  })
}

test('simultaneous clicks produce one check, with success only after both UDP replies', async t => {
  const { host, guest, notifications, exchange } = await setup(t)
  host.peerConnection.pc.fail()
  guest.peerConnection.pc.fail()
  await exchange()
  assert.equal(host.phase, 'error')
  assert.equal(guest.phase, 'error')
  host.startDiagnosis()
  guest.startDiagnosis()
  const firstRun = host.diagnosis.run
  await exchange()
  assert.equal(guest.diagnosis.run, firstRun)

  const hostProbe = host.diagnosis.probe.pc
  const guestProbe = guest.diagnosis.probe.pc
  const replyToHost = []
  const replyToGuest = []
  const guestChannel = guestProbe.createDataChannel(hostProbe.channel.label)
  guestProbe.ondatachannel({ channel: guestChannel })
  hostProbe.channel.send = data => replyToGuest.push(data)
  guestChannel.send = data => replyToHost.push(data)
  hostProbe.channel.onopen()
  guestChannel.onopen()
  hostProbe.channel.onmessage({ data: replyToHost.shift() })
  guestChannel.onmessage({ data: replyToGuest.shift() })
  hostProbe.channel.onmessage({ data: replyToHost.shift() })
  guestChannel.onmessage({ data: replyToGuest.shift() })
  await exchange()
  assert.equal(host.state().diagnosis.status, udpDiagnosisStatus.ok)
  assert.equal(guest.state().diagnosis.status, udpDiagnosisStatus.ok)
  assert.deepEqual(notifications.sort(), ['Guest', 'Host'])

  guest.startDiagnosis()
  await exchange()
  assert.notEqual(guest.diagnosis.run, firstRun)
  assert.equal(guest.diagnosis.run, host.diagnosis.run)
})

test('a guest waiting without a participating host receives an inconclusive result', async t => {
  const { guest, notifications, exchange } = await setup(t)
  guest.peerConnection.pc.fail()
  await exchange()
  guest.startDiagnosis()
  t.mock.timers.tick(25000)
  assert.equal(guest.state().diagnosis.status, udpDiagnosisStatus.inconclusive)
  assert.deepEqual(notifications, ['Guest'])
})
