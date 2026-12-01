import { STUN, decodeSignal } from './protocol.js'

const label = 'watch-together-udp-check'
const timeout = 15000

export const udpDiagnosisStatus = {
  checking: 'Проверяем прямое UDP-соединение…',
  ok: 'Диагностика ошибок не выявила',
  failed: 'UDP-канал недоступен. Попробуйте отключить VPN или обратитесь к провайдеру.',
  inconclusive: 'Диагностика не завершилась. Убедитесь, что оба участника остаются в комнате и обновили расширение.',
}

export class UdpDiagnosis {
  constructor({ offerer, send, onResult }) {
    this.offerer = offerer
    this.send = send
    this.onResult = onResult
    this.candidates = []
  }

  start() {
    try {
      const pc = this.pc = new RTCPeerConnection(STUN)
      this.timer = setTimeout(() => {
        this.finish(pc.localDescription && pc.remoteDescription ? 'failed' : 'inconclusive')
      }, timeout)
      pc.onicecandidate = ({ candidate }) => {
        if (this.pc !== pc || candidate?.protocol !== 'udp') return
        try {
          this.send({ type: 'ice', candidate: candidate.toJSON() })
        } catch {
          this.finish('inconclusive')
        }
      }
      pc.ondatachannel = ({ channel }) => this.bind(channel)
      if (this.offerer) {
        this.bind(pc.createDataChannel(label))
        void this.answerOrOffer(pc, 'offer').catch(() => this.finish('inconclusive'))
      }
    } catch {
      this.finish('inconclusive')
    }
  }

  bind(channel) {
    if (channel.label !== label) {
      channel.close()
      return
    }
    const pc = this.pc
    channel.onopen = () => this.sendProbe(channel, 'probe')
    channel.onmessage = ({ data }) => {
      if (this.pc !== pc) return
      if (data === 'probe') this.sendProbe(channel, 'reply')
      if (data === 'reply') this.finish('ok')
    }
    if (channel.readyState === 'open') channel.onopen()
  }

  sendProbe(channel, message) {
    try { channel.send(message) } catch { this.finish('failed') }
  }

  async answerOrOffer(pc, type) {
    const description = type === 'offer' ? await pc.createOffer() : await pc.createAnswer()
    if (this.pc !== pc) return
    await pc.setLocalDescription(description)
    if (this.pc !== pc) return
    this.send({ type, sdp: description.sdp })
  }

  async receive(check) {
    const pc = this.pc
    if (!pc) return
    try {
      if (check.type === 'ice') {
        const candidate = check.candidate
        if (!/^candidate:\S+\s+\d+\s+udp\s/i.test(candidate?.candidate) || this.candidates.length >= 64) return
        if (!pc.remoteDescription) this.candidates.push(candidate)
        else await pc.addIceCandidate(candidate)
      } else if (check.type === (this.offerer ? 'answer' : 'offer') && !pc.remoteDescription) {
        const description = decodeSignal(JSON.stringify({ v: 1, type: check.type, sdp: check.sdp }))
        if (/^m=(?!application )|^a=candidate:/m.test(description.sdp)) return
        await pc.setRemoteDescription(description)
        for (const candidate of this.candidates.splice(0)) {
          if (this.pc !== pc) return
          await pc.addIceCandidate(candidate)
        }
        if (this.pc === pc && !this.offerer) await this.answerOrOffer(pc, 'answer')
      }
    } catch {
      this.finish('inconclusive')
    }
  }

  finish(result) {
    if (this.finished) return
    this.finished = true
    clearTimeout(this.timer)
    if (result !== 'ok') this.stop()
    this.onResult(result)
  }

  stop() {
    clearTimeout(this.timer)
    const pc = this.pc
    this.pc = null
    pc?.close()
  }
}
