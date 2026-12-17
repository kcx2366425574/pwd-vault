// 自动锁定续期回归测试：用户活动重置 idle 计时器、超时仍锁定、后台锁定语义不被破坏。
// 说明：本文件全部路径基于测试文件位置解析，不依赖硬编码绝对路径，可随时复跑。
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import vm from 'vm'
import { webcrypto } from 'crypto'
import { transformSync } from 'esbuild'

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_ROOT = join(PROJECT_ROOT, 'src').replace(/\\/g, '/') + '/'
const pass = [], fail = []
function ok(name, cond, detail) {
  ;(cond ? pass : fail).push(name)
  console.log((cond ? '  PASS  ' : '  FAIL  ') + name + (detail !== undefined ? '  -> ' + detail : ''))
}

// ---- 可控时间 + 可控定时器：不真的等待 60 秒 ----
let now = 1700000000000
let seq = 0
const tasks = new Map()
let setTimeoutCalls = 0
let clearTimeoutCalls = 0
const FakeDate = class extends Date {
  constructor(...args) { super(...(args.length ? args : [now])) }
  static now() { return now }
}
function fakeSetTimeout(fn, ms) {
  const id = ++seq
  tasks.set(id, { at: now + ms, fn: fn })
  setTimeoutCalls += 1
  return id
}
function fakeClearTimeout(id) {
  if (tasks.has(id)) {
    tasks.delete(id)
    clearTimeoutCalls += 1
  }
}
function advance(ms) {
  const target = now + ms
  for (;;) {
    let nextId = null
    let nextAt = Infinity
    for (const [id, task] of tasks) {
      if (task.at <= target && task.at < nextAt) { nextAt = task.at; nextId = id }
    }
    if (nextId === null) break
    const task = tasks.get(nextId)
    tasks.delete(nextId)
    now = task.at
    task.fn()
  }
  now = target
}

// ---- 模拟 H5 / App 环境的事件宿主 ----
const docListeners = {}
const plusListeners = {}
const documentStub = {
  addEventListener: function (type, fn) {
    if (!docListeners[type]) docListeners[type] = []
    docListeners[type].push(fn)
  }
}
const plusStub = {
  globalEvent: {
    addEventListener: function (type, fn) {
      if (!plusListeners[type]) plusListeners[type] = []
      plusListeners[type].push(fn)
    }
  }
}
function fire(type) {
  const list = docListeners[type] || []
  list.forEach(function (fn) { fn({ type: type }) })
}
function firePlus(type) {
  const list = plusListeners[type] || []
  list.forEach(function (fn) { fn({ type: type }) })
}

const memory = {}
const localStorage = {
  getItem: k => (k in memory ? memory[k] : null),
  setItem: (k, v) => { memory[k] = String(v) },
  removeItem: k => { delete memory[k] },
  clear: () => { for (const k of Object.keys(memory)) delete memory[k] }
}
const sandbox = {
  console, Uint8Array, Uint32Array, Array, Object, JSON, Math, Date: FakeDate,
  Number, String, Promise, Error, Map, Infinity,
  setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
  setInterval: () => 0, clearInterval: () => {},
  localStorage, document: documentStub, plus: plusStub,
  crypto: { getRandomValues: arr => webcrypto.getRandomValues(arr) }
}
sandbox.window = sandbox
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(readFileSync(SRC_ROOT + 'common/lib/crypto-js.min.js', 'utf8'), sandbox)
sandbox.CryptoJS = sandbox.CryptoJS || sandbox.cryptoJS
sandbox.uni = {
  getStorageSync: k => localStorage.getItem(k),
  setStorageSync: (k, v) => localStorage.setItem(k, v),
  removeStorageSync: k => localStorage.removeItem(k),
  setClipboardData: () => {},
  showToast: () => {}
}

// ---- 与 runtime.test.mjs 同构的 ESM loader ----
const cache = {}
function loadModule(relPath) {
  const abs = SRC_ROOT + relPath
  if (cache[abs]) return cache[abs].exports
  const result = transformSync(readFileSync(abs, 'utf8'), { loader: 'js', format: 'cjs', target: 'es2020' })
  const mod = { exports: {} }
  cache[abs] = mod
  const req = spec => {
    if (spec === 'crypto-js') return sandbox.CryptoJS
    if (spec.startsWith('.')) {
      const base = relPath.split('/').slice(0, -1)
      const parts = spec.replace(/^\.\//, '').split('/')
      const combined = [...base]
      for (const p of parts) { if (p === '..') combined.pop(); else if (p !== '.') combined.push(p) }
      const resolved = combined.join('/') + (combined[combined.length - 1].includes('.js') ? '' : '.js')
      return loadModule(resolved)
    }
    return {}
  }
  const fn = vm.runInContext('(function(module, exports, require, __dirname){' + result.code + '\n})', sandbox)
  fn(mod, mod.exports, req, '')
  return mod.exports
}

function makeKey() {
  const key = new Uint8Array(32)
  for (let i = 0; i < key.length; i++) key[i] = (i + 1) & 0xff
  return key
}

try {
  const { EVENTS, DEFAULT_LOCK_MS, ERROR_CODES } = loadModule('utils/constants.js')
  const lockManager = loadModule('utils/lock-manager.js').default
  const sessionGuard = loadModule('utils/session-guard.js').default
  const eventBus = loadModule('utils/event-bus.js').default
  const entryService = loadModule('services/entry-service.js').default
  const vaultService = loadModule('services/vault-service.js').default

  const lockReasons = []
  eventBus.on(EVENTS.AUTH_LOCKED, data => lockReasons.push(data && data.reason))

  console.log('\n===== A. 全局监听器绑定（H5 document + App plus） =====')
  lockManager.bindLifecycle()
  ok('A1 document 已绑定 touchstart', !!(docListeners.touchstart && docListeners.touchstart.length === 1))
  ok('A1 document 已绑定 input/click', !!(docListeners.input && docListeners.click))
  ok('A1 plus.globalEvent 已绑定 pause/resume', !!(plusListeners.pause && plusListeners.resume))
  ok('A1 重复 bindLifecycle 不重复绑定', (() => {
    lockManager.bindLifecycle()
    return docListeners.touchstart.length === 1 && plusListeners.pause.length === 1
  })())

  console.log('\n===== B. 用户活动归零 idle，超时仍锁定 =====')
  ok('B0 默认锁定时长为 60 秒', DEFAULT_LOCK_MS === 60000 && lockManager.getTimeout() === 60000)
  sessionGuard.unlock(makeKey())
  lockManager.startTimer(DEFAULT_LOCK_MS)
  advance(30000)
  ok('B1 无操作时 30 秒仍解锁', sessionGuard.isUnlocked() === true)
  ok('B1 idle 时间约 30 秒', Math.abs(lockManager.getIdleMs() - 30000) <= 1, lockManager.getIdleMs())
  fire('touchstart')
  ok('B2 触摸后 idle 归零', lockManager.getIdleMs() === 0, lockManager.getIdleMs())
  ok('B2 触摸后计时器已重置', tasks.size === 1)
  advance(50000)
  ok('B2 触摸后 50 秒仍未锁定', sessionGuard.isUnlocked() === true)
  advance(11000)
  ok('B3 满 60 秒后自动锁定', sessionGuard.isUnlocked() === false)
  ok('B3 锁定原因为 timeout', lockReasons[lockReasons.length - 1] === 'timeout', lockReasons.join(','))
  ok('B3 超时后无残留计时器', tasks.size === 0)

  console.log('\n===== C. 节流：连续输入不反复重排定时器 =====')
  sessionGuard.unlock(makeKey())
  lockManager.startTimer(DEFAULT_LOCK_MS)
  advance(3000)
  fire('touchstart')
  const callsAfterFirst = setTimeoutCalls
  fire('input')
  fire('click')
  firePlus('touchstart')
  ok('C1 2 秒节流窗口内不重复 clear/setTimeout', setTimeoutCalls === callsAfterFirst,
    'setTimeout ' + callsAfterFirst + ' -> ' + setTimeoutCalls)
  ok('C1 但每次活动仍刷新 idle 时间', lockManager.getIdleMs() === 0)
  advance(61000)
  ok('C2 最后一次有效活动满 60 秒仍会锁定', sessionGuard.isUnlocked() === false)

  console.log('\n===== D. 持续操作超过 60 秒：保存必须成功 =====')
  sessionGuard.unlock(makeKey())
  vaultService.initialize({ check: 'PV1.test-check', iter: 10000, salt: 'c2FsdA==' })
  lockManager.startTimer(DEFAULT_LOCK_MS)
  for (let i = 0; i < 8; i++) {
    advance(10000)
    fire('touchstart') // 每 10 秒一次用户活动，累计 80 秒
  }
  ok('D1 持续操作 80 秒仍未锁定', sessionGuard.isUnlocked() === true)
  let saveError = null
  try {
    entryService.create({
      site: 'github.com', account: 'dev@x.com', password: 'Str0ng!Pass#123',
      url: 'https://github.com', note: '工作账号'
    })
  } catch (e) {
    saveError = e
  }
  ok('D2 保存无 E_LOCKED 错误', saveError === null, saveError && saveError.code)
  const stored = JSON.parse(localStorage.getItem('pv.vault') || '{}')
  ok('D2 数据已落盘且只有 1 条', Array.isArray(stored.entries) && stored.entries.length === 1)
  ok('D2 落盘不含密码明文', localStorage.getItem('pv.vault').indexOf('Str0ng') === -1)

  console.log('\n===== E. 已锁定时活动不得重启计时器 =====')
  lockManager.lockNow('manual')
  const timersBeforeActivity = tasks.size
  const callsBeforeActivity = setTimeoutCalls
  fire('touchstart')
  fire('input')
  advance(120000)
  ok('E1 锁定后活动不重启计时器', tasks.size === timersBeforeActivity && setTimeoutCalls === callsBeforeActivity)
  ok('E1 锁定状态保持不变', sessionGuard.isUnlocked() === false)

  console.log('\n===== F. 切后台立即锁定语义不被活动破坏 =====')
  sessionGuard.unlock(makeKey())
  lockManager.startTimer(DEFAULT_LOCK_MS)
  firePlus('pause')
  ok('F1 切后台立即锁定', sessionGuard.isUnlocked() === false)
  ok('F1 后台锁定原因为 background', lockReasons[lockReasons.length - 1] === 'background', lockReasons.join(','))
  fire('touchstart')
  firePlus('resume')
  advance(120000)
  ok('F2 后台/系统活动不能解除锁定', sessionGuard.isUnlocked() === false && tasks.size === 0)

  console.log('\n===== G. 回前台恢复计时（安全前提：已重新解锁） =====')
  sessionGuard.unlock(makeKey())
  firePlus('resume')
  ok('G1 回前台且已解锁时计时器重启', tasks.size === 1, tasks.size)

  console.log('\n===== 汇总 =====')
  console.log('通过 ' + pass.length + ' / ' + (pass.length + fail.length))
  if (fail.length) { fail.forEach(n => console.log('  FAIL  ' + n)); process.exit(1) }
  console.log('ALL PASS')
} catch (e) {
  console.log('测试异常:', e && e.stack ? e.stack : e)
  process.exit(1)
}
