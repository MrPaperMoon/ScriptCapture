;(() => {
  if (globalThis.watchRoomTimer) return

  const notice = document.createElement('div')
  notice.setAttribute('role', 'status')
  notice.setAttribute('aria-atomic', 'true')
  Object.assign(notice.style, {
    position: 'fixed', right: '16px', bottom: '16px', zIndex: '2147483647',
    width: 'min(380px, calc(100vw - 32px))', pointerEvents: 'none',
  })
  const shadow = notice.attachShadow({ mode: 'closed' })
  const banner = document.createElement('div')
  Object.assign(banner.style, {
    padding: '14px 16px', borderRadius: '12px', background: '#173a31', color: '#fff',
    boxShadow: '0 4px 20px #0004', font: '14px/1.45 system-ui, sans-serif',
  })
  const title = document.createElement('strong')
  title.textContent = 'Соединение установлено'
  const instruction = document.createElement('div')
  instruction.append('Откройте нужную страницу в другой вкладке, нажмите значок Watch Together и выберите ')
  const capture = document.createElement('strong')
  capture.textContent = 'Capture on site'
  instruction.append(capture, '.')
  const streaming = document.createElement('div')
  streaming.textContent = 'Совместный показ уже идёт.'
  const diagnosisStatus = document.createElement('div')
  banner.append(title, instruction, streaming, diagnosisStatus)

  let pending = false
  async function tick() {
    if (pending) return
    pending = true
    try {
      const result = await chrome.runtime.sendMessage({ target: 'background', type: 'roomTick' })
      if (!result?.ok) return
      const connected = result.connection === 'stable' || result.connection === 'streaming'
      const diagnosis = result.diagnosis
      if (diagnosis || connected) {
        const heading = diagnosis ? 'Диагностика' : 'Соединение установлено'
        if (title.textContent !== heading) title.textContent = heading
        banner.style.background = diagnosis ? '#542c32' : '#173a31'
        instruction.hidden = Boolean(diagnosis) || result.connection === 'streaming'
        streaming.hidden = Boolean(diagnosis) || result.connection !== 'streaming'
        diagnosisStatus.hidden = !diagnosis
        const status = diagnosis ?? ''
        if (diagnosisStatus.textContent !== status) diagnosisStatus.textContent = status
        if (!notice.isConnected) document.documentElement.append(notice)
        if (!banner.isConnected) shadow.append(banner)
      } else {
        banner.remove()
      }
    } catch {
      /* Extension may have been reloaded. */
    } finally {
      pending = false
    }
  }

  void tick()
  globalThis.watchRoomTimer = setInterval(tick, 800)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void tick()
  })
})()
