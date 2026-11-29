import { pointerConfig } from './protocol.js'
import { attachFrames, detachFrames, readStructure, resolveFrame, rootContext } from './player-frame.js'

export const getStreamingTab = async () => (await chrome.storage.session.get('streamingTab')).streamingTab

export async function clearStreamingTab(pageId, closeReceiver = false) {
  const site = await getStreamingTab()
  if (!site || (pageId && site.pageId !== pageId)) return
  await chrome.storage.session.remove('streamingTab')
  await detachFrames(site.tabId)
  if (closeReceiver && site.receiver) {
    const tab = await chrome.tabs.get(site.tabId).catch(() => null)
    if ((tab?.pendingUrl || tab?.url) === site.url) {
      await chrome.tabs.remove(site.tabId)
    }
  }
}

export async function bindStreamingTab({ pageId, url, session, navigationId = pageId }, tabId) {
  await clearStreamingTab()
  const receiver = tabId === undefined
  if (receiver) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    tabId = active?.url === url ? active.id : (await chrome.tabs.create({ url })).id
  }
  const site = { tabId, pageId, url, session, navigationId, receiver, following: receiver }
  await chrome.storage.session.set({ streamingTab: site })
  return site
}

export async function attachStreamingTab(site) {
  const { tabId, navigationId } = site
  await attachFrames(tabId, navigationId)
  try {
    const root = await rootContext(tabId)
    if (root.unreachableUrl) throw new Error('Chrome не смог загрузить страницу')
    const { frames } = await readStructure(root)
    const tab = await chrome.tabs.get(tabId)
    const waitingForReload = site.reloadFrom && root.loaderId === site.reloadFrom
    if (tab.url !== site.url || tab.pendingUrl || tab.discarded || waitingForReload) {
      await detachFrames(tabId)
      return null
    }
    await chrome.storage.session.set({
      streamingTab: {
        ...site, attachment: crypto.randomUUID(), attached: true,
        loaderId: root.loaderId, following: false, redirectedUrl: null, reloadFrom: null,
      },
    })
    return frames
  } catch (error) {
    await detachFrames(tabId)
    throw error
  }
}

// Executed in the receiving document's isolated world.
function dispatchPointer(url, main, config, pointer) {
  if (document.readyState === 'loading') return false
  const resource = location.protocol === 'about:' ? location.href : location.origin + location.pathname
  if ((main ? location.href : resource) !== url) return false

  function resolvePath(path) {
    let node = document.documentElement
    for (const [index, tag, inShadow] of path) {
      const parent = inShadow ? node.shadowRoot : node
      if (!parent) return null
      const children = Array.from(parent.children).filter(child => !child.matches(config.skip))
      node = children[index]
      if (node?.localName !== tag) return null
    }
    return node
  }

  const node = resolvePath(pointer.path)
  if (!node) return false
  for (let ancestor = node; ancestor; ancestor = ancestor.getRootNode().host) {
    if (ancestor.closest(config.excluded)) return false
  }

  const beforeScroll = node.getBoundingClientRect()
  if (main && (beforeScroll.bottom <= 0 || beforeScroll.top >= innerHeight ||
      beforeScroll.right <= 0 || beforeScroll.left >= innerWidth)) {
    node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
  }
  const rect = node.getBoundingClientRect()
  const args = {
    pointerType: pointer.args.pointerType,
    view: pointer.args.hasView ? window : null,
    relatedTarget: pointer.relatedPath && resolvePath(pointer.relatedPath),
    clientX: rect.left + (rect.width || 1) * pointer.x,
    clientY: rect.top + (rect.height || 1) * pointer.y,
  }
  for (const key of config.numberArgs) args[key] = pointer.args[key]
  for (const key of config.optionalNumberArgs) args[key] = pointer.args[key]
  for (const key of config.flagArgs) args[key] = pointer.args[key]
  node.dispatchEvent(new PointerEvent(pointer.type, args))
  return true
}

export async function replayRemotePointer(site, { event, frame, document }) {
  const tab = await chrome.tabs.get(site.tabId)
  if (tab.url !== site.url || tab.pendingUrl) return false
  try {
    const root = await rootContext(site.tabId)
    if (root.loaderId !== site.loaderId) return false
    const context = frame ? await resolveFrame(root, frame) : root
    if (!context) return false
    const { result } = await chrome.debugger.sendCommand(context.target, 'Runtime.callFunctionOn', {
      functionDeclaration: dispatchPointer.toString(),
      executionContextId: context.contextId,
      arguments: [
        { value: frame ? document : site.url }, { value: !frame }, { value: pointerConfig }, { value: event },
      ],
      returnByValue: true,
      // A user clicked on the sender. The player may need activation to start audio.
      userGesture: true,
    })
    return result?.value === true
  } catch (error) {
    if (/context|session.*not found|frame.*not found|inspected target navigated|target closed|debugger is not attached|detached while handling/i.test(error.message)) {
      return false
    }
    throw error
  }
}
