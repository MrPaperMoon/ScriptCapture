import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WatchSession } from '../session.js'

function connectedSession() {
  const sent = []
  const channel = { label: 'watch-together', readyState: 'open', send: text => sent.push(text) }
  const transceivers = ['audio', 'video', 'video', 'audio'].map(kind => ({
    receiver: { track: { kind } },
    sender: { track: null, async replaceTrack(track) { this.track = track } },
    currentDirection: 'sendrecv',
  }))
  const peer = { pc: { getTransceivers: () => transceivers } }
  const session = new WatchSession()
  session.peers.set('peer', peer)
  session.bind('peer', peer, channel)
  session.transition('stable', '')
  return { session, peer, sent, deliver: data => channel.onmessage({ data }) }
}

class Track extends EventTarget {
  readyState = 'live'
  stop() { this.readyState = 'ended' }
}

test('concurrent Capture and Web-cast converge without affecting the camera', async () => {
  const left = connectedSession()
  const right = connectedSession()
  const camera = new Track()
  const screen = new Track()
  const sound = new Track()
  const castId = '00000000-0000-4000-8000-000000000001'
  const pageId = '00000000-0000-4000-8000-000000000002'
  const site = { type: 'site', pageId, url: 'https://example.com/', frames: [] }
  await left.session.setMedia('video', camera)
  await left.session.startCast(castId, {
    getVideoTracks: () => [screen], getAudioTracks: () => [sound],
  }, { peer: left.peer })
  right.session.send(site)
  left.deliver(right.sent.pop())
  right.deliver(left.sent.pop())

  assert.deepEqual(left.session.state().cast, { id: castId, local: true })
  assert.deepEqual(right.session.state().cast, { id: castId, local: false })
  assert.equal(right.session.stream, null)
  assert.throws(() => right.session.send(site), /Состояние стриминга изменилось/)
  assert.equal(left.session.mediaSender(left.peer, 'video').sender.track, camera)
  assert.equal(left.session.mediaSender(left.peer, 'castVideo').sender.track, screen)
  assert.equal(left.session.mediaSender(left.peer, 'castAudio').sender.track, sound)

  right.session.stopCast(castId)
  left.deliver(right.sent.pop())
  assert.equal(left.session.phase, 'stable')
  assert.equal(right.session.phase, 'stable')
  assert.equal(screen.readyState, 'ended')
  assert.equal(sound.readyState, 'ended')
  assert.equal(camera.readyState, 'live')
  right.session.send(site)
  left.deliver(right.sent.pop())
  assert.equal(left.session.stream.pageId, pageId)
})
