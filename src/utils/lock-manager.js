/**
 * 安全锁定管理器：自动锁定计时器 + 前后台监听 + 锁定动作编排。
 *
 * 锁定动作顺序：wipe 会话密钥 -> 清空剪贴板 -> 清空内存明文 -> 广播 auth:locked。
 * 明文数据的清理由 auth-service 订阅 auth:locked 后调用 VaultService.clearMemory() 完成。
 */
import { EVENTS, DEFAULT_LOCK_MS, ERROR_CODES } from './constants.js'
import eventBus from './event-bus.js'
import clipboard from './clipboard.js'
import sessionGuard from './session-guard.js'
import logger from './logger.js'

/** 用户活动节流窗口：窗口内重复事件只刷新 idle 时间，不重复 clear/setTimeout */
const ACTIVITY_THROTTLE_MS = 2000

let timer = null
let lifecycleBound = false
let currentTimeoutMs = DEFAULT_LOCK_MS
let lastActivityAt = Date.now()
let lastResetAt = 0
/** 后台期间为 true：系统事件/残留触摸不得重置计时器，保证切后台立即锁定 */
let suspended = false

/**
 * 校验并设置自动锁定时长。
 * @param {number} ms 毫秒
 */
function applyTimeout(ms) {
  const value = Number(ms)
  if (Number.isFinite(value) && value >= 10000 && value <= 3600000) {
    currentTimeoutMs = value
  }
}

/** 执行一次锁定编排 */
function performLock(reason) {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
  if (sessionGuard.isUnlocked()) {
    sessionGuard.lock()
  }
  clipboard.clearNow()
  eventBus.emit(EVENTS.AUTH_LOCKED, { reason: reason || 'timeout', at: Date.now() })
}

const lockManager = {
  /**
   * 设置默认自动锁定时长（由 settings 模块调用）。
   * @param {number} ms 毫秒
   */
  setDefaultTimeout: function setDefaultTimeout(ms) {
    applyTimeout(ms)
    if (timer !== null) this.resetTimer()
  },

  /**
   * 启动自动锁定计时器（已有计时器先取消）。
   * @param {number} [ms] 毫秒，省略则使用当前默认时长
   */
  startTimer: function startTimer(ms) {
    if (ms !== undefined) applyTimeout(ms)
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (!sessionGuard.isUnlocked()) return
    lastActivityAt = Date.now()
    lastResetAt = lastActivityAt
    const self = this
    timer = setTimeout(function () {
      timer = null
      performLock('timeout')
      logger.debug('LOCK', 1)
    }, currentTimeoutMs)
  },

  /** 用户有操作时重置计时器（总是重新开始计时） */
  resetTimer: function resetTimer() {
    lastActivityAt = Date.now()
    this.startTimer(currentTimeoutMs)
  },

  /**
   * 用户主动交互（触摸/点击/按键/输入）的统一入口。
   *
   * 安全约束：
   * 1. 后台期间（suspended）一律忽略，避免系统事件阻止切后台立即锁定；
   * 2. 未解锁时一律忽略，避免锁定态被活动"续命"；
   * 3. 2 秒节流窗口内不重复 clear/setTimeout，连续输入不会频繁重排定时器，
   *    但每次活动都会刷新 idle 时间，持续操作不会在填写表单中途被锁定。
   *
   * @returns {boolean} 是否实际重置了计时器
   */
  onUserActivity: function onUserActivity() {
    if (suspended) return false
    if (!sessionGuard.isUnlocked()) return false
    const now = Date.now()
    lastActivityAt = now
    if (timer === null) return false
    if (now - lastResetAt < ACTIVITY_THROTTLE_MS) return false
    this.resetTimer()
    return true
  },

  /** 停止计时器但不执行锁定（用于已锁定时清理） */
  stopTimer: function stopTimer() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  },

  /**
   * 立即锁定（手动锁定/后台/超时统一入口）。
   * @param {string} [reason] 'manual' | 'background' | 'timeout'
   */
  lockNow: function lockNow(reason) {
    performLock(reason || 'manual')
  },

  /** 回前台：未解锁则保持锁定，已解锁则重置计时器 */
  onAppShow: function onAppShow() {
    suspended = false
    if (sessionGuard.isUnlocked()) {
      this.resetTimer()
    }
  },

  /** 切后台：立即锁定（先置 suspended，阻断残留触摸事件重置计时器） */
  onAppHide: function onAppHide() {
    suspended = true
    if (!sessionGuard.isUnlocked()) return
    this.lockNow('background')
  },

  /**
   * 绑定平台生命周期监听。App.vue 的 onShow/onHide 已覆盖主流场景，
   * 此处额外监听 plus 的 pause/resume 以覆盖息屏等系统事件。
   */
  bindLifecycle: function bindLifecycle() {
    if (lifecycleBound) return
    lifecycleBound = true

    const self = this
    // 捕获阶段统一处理，覆盖 H5 与 App webview 的触摸/点击/按键/输入
    const onActivity = function () { self.onUserActivity() }
    const activityEvents = ['touchstart', 'pointerdown', 'mousedown', 'keydown', 'input', 'click']

    try {
      if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
        activityEvents.forEach(function (name) {
          document.addEventListener(name, onActivity, true)
        })
      }
    } catch (e) {
      logger.error(ERROR_CODES.UNKNOWN, 'LOCK')
    }

    // #ifdef APP-PLUS
    try {
      if (typeof plus !== 'undefined' && plus.globalEvent && typeof plus.globalEvent.addEventListener === 'function') {
        plus.globalEvent.addEventListener('pause', function () {
          self.onAppHide()
        })
        plus.globalEvent.addEventListener('resume', function () {
          self.onAppShow()
        })
        // 部分 App 原生控件不派发 DOM 事件，用 plus 全局事件兜底
        activityEvents.forEach(function (name) {
          try {
            plus.globalEvent.addEventListener(name, onActivity)
          } catch (err) {
            // 平台不支持该事件名则跳过，不影响其它事件
          }
        })
      }
    } catch (e) {
      logger.error(ERROR_CODES.UNKNOWN, 'LOCK')
    }
    // #endif
  },

  /**
   * 获取距上次活动的毫秒数（调试/测试用）。
   * @returns {number}
   */
  getIdleMs: function getIdleMs() {
    return Date.now() - lastActivityAt
  },

  /**
   * 获取当前自动锁定时长。
   * @returns {number}
   */
  getTimeout: function getTimeout() {
    return currentTimeoutMs
  }
}

export default lockManager
