const MAX_TEXT = 1000000
const COMMANDS = new Map([
  ['host', 'Host'],
  ['hostLeft', 'HostLeft'],
  ['nominated_host', 'nominated_host'],
  ['offer', 'Offer'],
  ['answer', 'Answer'],
  ['ice', 'Ice'],
  ['restart', 'Restart'],
  ['reconnect', 'Reconnect'],
  ['rtcCheck', 'RtcCheck'],
])
const TYPES = new Map([...COMMANDS].map(([type, label]) => [label, type]))

export const uuid = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)

export const isName = value => typeof value === 'string' &&
  /^[\p{L}\p{M}][\p{L}\p{M} .’'\-]{0,47}$/u.test(value)

export const isSessionName = value => typeof value === 'string' && /^[a-z0-9/_-]{1,100}$/i.test(value)

export function roomLink(url) {
  try {
    const parsed = new URL(url)
    const roomId = parsed.pathname.split('/')[2]
    if (
      parsed.origin !== 'https://code.avito.ru' ||
      parsed.username ||
      parsed.password ||
      !uuid(roomId) ||
      !['/r/' + roomId, '/r/' + roomId + '/'].includes(parsed.pathname)
    ) return null

    return { roomId, url: parsed.origin + '/r/' + roomId }
  } catch {
    return null
  }
}

export function signalLine(message) {
  const fields = ['message_id=' + message.id]
  if (message.session) fields.push('session=' + message.session)
  if (message.to) fields.push('to=' + encodeURIComponent(message.to))
  if (message.hostId) fields.push('host_id=' + message.hostId)
  if (message.generation) fields.push('generation=' + message.generation)
  if (message.type === 'host' && message.cast) fields.push('cast=1')
  // Keep the browser's native SDP and ICE payloads intact.
  if (message.description) fields.push('rtc=' + JSON.stringify(message.description))
  if (message.type === 'ice') fields.push('rtc=' + JSON.stringify(message.candidate))
  if (message.type === 'rtcCheck') fields.push('rtc=' + JSON.stringify(message.check))
  return '[' + message.from + '] ' + COMMANDS.get(message.type) + ': ' + fields.join(' ') + '\n'
}

export function readSignals(text, session) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) {
    throw new Error('Комната слишком большая. Создайте новую')
  }

  const messages = []
  // Monaco in Avito uses CRLF. Strip the terminator before matching the command.
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.length > 100000) continue
    const legacyBye = /^\/\/\s*\[([^\]]+)\]\s+Sent bye\s*$/.exec(rawLine)
    if (legacyBye) {
      const host = messages.findLast(message => message.type === 'host' && message.from === legacyBye[1])
      if (host) messages.push({ ...host, type: 'hostLeft', hostId: host.id })
      continue
    }
    const header = /^\[([^\]]+)\]\s+([A-Za-z_]+)\s*:\s+(.+)$/.exec(rawLine.trim())
    if (!header || !isName(header[1])) continue
    const [, from, label, body] = header
    const type = TYPES.get(label)
    if (!type) continue

    try {
      const rtcStart = body.indexOf(' rtc=')
      const metadata = rtcStart === -1 ? body : body.slice(0, rtcStart)
      const fields = new Map(metadata.split(/\s+/).map(field => field.split('=')))
      if (!uuid(fields.get('message_id'))) continue
      const name = fields.get('session')
      const election = type === 'nominated_host'
      if ((!election || name !== undefined) && !isSessionName(name)) continue
      if (session && name !== session) continue
      const to = fields.has('to') ? decodeURIComponent(fields.get('to')) : null
      if (!['host', 'hostLeft', 'nominated_host'].includes(type) && !isName(to)) continue
      const generation = Number(fields.get('generation') ?? 0)
      if (!Number.isSafeInteger(generation) || generation < 0) continue

      const message = { type, from, to, session: name, id: fields.get('message_id'), generation }
      if (type === 'host' && fields.get('cast') === '1') message.cast = true
      if (type === 'hostLeft') {
        message.hostId = fields.get('host_id')
        if (!uuid(message.hostId)) continue
      }
      if (type === 'ice' || type === 'offer' || type === 'answer' || type === 'rtcCheck') {
        if (rtcStart === -1) continue
        const rtc = JSON.parse(body.slice(rtcStart + ' rtc='.length))
        if (type === 'ice') message.candidate = rtc
        else if (type === 'rtcCheck') {
          if (!['failure', 'request', 'start', 'offer', 'answer', 'ice', 'result'].includes(rtc?.type)) continue
          if (['start', 'offer', 'answer', 'ice', 'result'].includes(rtc.type) && !uuid(rtc.run)) continue
          if (rtc.type === 'result' && !['ok', 'failed', 'inconclusive'].includes(rtc.result)) continue
          if (rtc.type === 'ice' && (typeof rtc.candidate?.candidate !== 'string' || rtc.candidate.candidate.length > 4096)) continue
          if (['offer', 'answer'].includes(rtc.type) && (typeof rtc.sdp !== 'string' || rtc.sdp.length > 16000)) continue
          message.check = rtc
        } else message.description = rtc
      }
      messages.push(message)
    } catch {
      // The editor also contains free text and diagnostic comments.
    }
  }

  return messages
}
