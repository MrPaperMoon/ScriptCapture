import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WatchSession } from '../session.js'

function connectedSession() {
  const sent = []
  const received = []
  const channel = { label: 'watch-together', readyState: 'open', send: text => sent.push(text) }
  const peer = {}
  const session = new WatchSession({ onData: message => received.push(message) })
  session.peers.set('peer', peer)
  session.bind('peer', peer, channel)
  session.transition('stable', '')
  return { session, sent, received, deliver: data => channel.onmessage({ data }) }
}

test('simultaneous navigation converges and discards old page events', () => {
  const left = connectedSession()
  const right = connectedSession()
  const pageId = '00000000-0000-4000-8000-000000000000'
  left.session.send({ type: 'site', pageId, url: 'https://example.com/', frames: [] })
  right.deliver(left.sent.pop())

  const first = '00000000-0000-4000-8000-000000000001'
  const second = '00000000-0000-4000-8000-000000000002'
  left.session.send({ type: 'navigate', pageId, navigationId: first, revision: 1, url: 'https://example.com/shorts', reload: false })
  right.session.send({ type: 'navigate', pageId, navigationId: second, revision: 1, url: 'https://example.org/', reload: false })
  right.deliver(left.sent.pop())
  left.deliver(right.sent.pop())
  assert.deepEqual(left.session.stream, right.session.stream)
  assert.equal(right.session.stream.navigationId, first)

  for (const navigationId of [pageId, second, first]) {
    right.deliver(JSON.stringify({ type: 'structure', pageId, navigationId, frames: [] }))
  }
  assert.deepEqual(right.received.map(message => message.navigationId), [first])

  right.session.send({ type: 'stop', pageId, closeReceiver: true })
  left.deliver(right.sent.pop())
  assert.equal(left.session.phase, 'stable')
  assert.equal(left.session.stream, null)
})
