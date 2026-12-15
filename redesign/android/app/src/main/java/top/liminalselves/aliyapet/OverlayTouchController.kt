package top.liminalselves.aliyapet

import android.content.Context
import android.os.SystemClock
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.WindowManager
import android.webkit.WebView
import kotlin.math.hypot
import kotlin.math.roundToInt

/**
 * 悬浮窗原生拖动、透明区拦截、双击唤醒主界面与窗外触摸（ACTION_OUTSIDE）控制器。
 *
 * 拖动走悬浮窗标准方案：超阈值后按 rawX/rawY 直接 updateViewLayout 搬运窗口，全程不进 JS；
 * 点击/抚摸仍交给前端（DOWN 先放行，未超阈值的事件流完整留给 WebView）。
 */
internal class OverlayTouchController(
    private val ctx: Context,
    private val getParams: () -> WindowManager.LayoutParams,
    private val getDensity: () -> Float,
    private val screenPhysical: () -> Pair<Int, Int>,
    private val ignoresTouch: () -> Boolean,
    private val isTransparentAt: (Float, Float) -> Boolean,
    private val onTransparentDown: () -> Boolean,
    private val onNativeDragBegin: () -> Long,
    private val updatePetWindow: () -> Unit,
    private val openMain: () -> Unit,
    private val evalJs: (String) -> Unit,
    private val jsNum: (Float) -> Float,
) {
    /** 拖动进行中：窗口由壳搬运，前端 setWindowRect 一律忽略。 */
    @Volatile
    var nativeDragging = false
        private set

    /** 前端手势是抚摸/命中互动（DOWN 落在头部抚摸区或互动区）：壳不得拖动。 */
    @Volatile
    private var jsInteracting = false

    private var dragPointerId = -1
    private var dragStartRawX = 0f
    private var dragStartRawY = 0f
    private var dragDownLocalX = 0f
    private var dragDownLocalY = 0f
    private var dragStartParamX = 0
    private var dragStartParamY = 0
    private val touchSlop by lazy { ViewConfiguration.get(ctx).scaledTouchSlop }
    private var tapCandidate = false
    private var lastTapAt = 0L
    private var lastTapX = 0f
    private var lastTapY = 0f
    private val dragVelocity = OverlayDragVelocity()
    private var dragLastVelocityEmitMs = 0L
    private var gesturePhase = OverlayGesturePolicy.Phase.VOID
    private var gestureDownTime = 0L
    private var pinballDragEpoch = 0L
    /** 窗外触摸上报节流（视线跟随）。 */
    private var lastOutsideTouchMs = 0L

    fun setInteracting(interacting: Boolean) {
        jsInteracting = interacting
    }

    fun attach(web: WebView) {
        web.setOnTouchListener listener@{ _, ev ->
            // Also reject already-queued events while WindowManager applies the new flag.
            if (ignoresTouch()) return@listener true
            val params = getParams()
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    tapCandidate = false
                    if (isTransparentAt(ev.x, ev.y)) {
                        lastTapAt = 0L
                        return@listener onTransparentDown()
                    }
                    tapCandidate = true
                    gesturePhase = OverlayGesturePolicy.Phase.PENDING
                    gestureDownTime = ev.downTime
                    dragPointerId = ev.getPointerId(0)
                    dragStartRawX = ev.rawX
                    dragStartRawY = ev.rawY
                    dragDownLocalX = ev.x
                    dragDownLocalY = ev.y
                    dragStartParamX = params.x
                    dragStartParamY = params.y
                    nativeDragging = false
                    dragVelocity.reset(ev.rawX, ev.rawY, ev.eventTime)
                    dragLastVelocityEmitMs = 0L
                    false
                }

                MotionEvent.ACTION_MOVE -> {
                    if (ev.findPointerIndex(dragPointerId) < 0) {
                        false
                    } else {
                        val dx = ev.rawX - dragStartRawX
                        val dy = ev.rawY - dragStartRawY
                        val wasPending = gesturePhase == OverlayGesturePolicy.Phase.PENDING
                        val canArm = OverlayGesturePolicy.canArmFromZone(dx, dy, jsInteracting)
                        gesturePhase = OverlayGesturePolicy.advance(gesturePhase, dx * dx + dy * dy, touchSlop, canArm)
                        if (gesturePhase != OverlayGesturePolicy.Phase.PENDING) {
                            // 移出 slop：不再是轻点（不参与双击）；拖动或交给前端互动。
                            tapCandidate = false
                            lastTapAt = 0L
                        }
                        // 移出 slop 即接管：从上一采样点起算，不把 slop 那段位移一次性跳过去。
                        if (wasPending && gesturePhase == OverlayGesturePolicy.Phase.ARMED) {
                            beginNativeDrag(web, ev.eventTime)
                        }
                        if (nativeDragging) {
                            val d = getDensity().coerceAtLeast(1f)
                            val rawOffsetX = ev.rawX - ev.x
                            val rawOffsetY = ev.rawY - ev.y
                            for (i in 0 until ev.historySize) {
                                val histTime = ev.getHistoricalEventTime(i)
                                if (histTime > dragVelocity.lastTimeMs) {
                                    dragVelocity.addSample(
                                        ev.getHistoricalX(i) + rawOffsetX,
                                        ev.getHistoricalY(i) + rawOffsetY,
                                        histTime,
                                        d,
                                    )
                                }
                            }
                            dragVelocity.addSample(ev.rawX, ev.rawY, ev.eventTime, d)
                            val emitDtMs = ev.eventTime - dragLastVelocityEmitMs
                            if (emitDtMs >= 32L) {
                                val emitDtSec = (emitDtMs / 1000f).coerceAtMost(0.1f)
                                dragLastVelocityEmitMs = ev.eventTime
                                evalJs(
                                    "window.__pet?.onNativeDragMove?.(${jsNum(dragVelocity.vxCss)}, ${jsNum(dragVelocity.vyCss)}, ${jsNum(emitDtSec)});",
                                )
                            }
                            // 全域停靠：窗口可整个拖出屏幕（用户明确要求）；
                            // 钳到「完全出屏」域仅防 WM 参数溢出，找回走设置页重置位置
                            val (sw, sh) = screenPhysical()
                            params.x = (dragStartParamX + (ev.rawX - dragStartRawX).roundToInt())
                                .coerceIn(-params.width, sw)
                            params.y = (dragStartParamY + (ev.rawY - dragStartRawY).roundToInt())
                                .coerceIn(-params.height, sh)
                            updatePetWindow()
                            true
                        } else {
                            dragVelocity.trackAnchor(ev.rawX, ev.rawY, ev.eventTime)
                            false
                        }
                    }
                }

                MotionEvent.ACTION_POINTER_DOWN -> {
                    tapCandidate = false
                    lastTapAt = 0L
                    // 多指不是拖动：未接管前作废本次手势，已在拖动的继续由首指驱动并拦截副指事件。
                    if (gesturePhase == OverlayGesturePolicy.Phase.PENDING) {
                        gesturePhase = OverlayGesturePolicy.Phase.VOID
                    }
                    nativeDragging
                }

                MotionEvent.ACTION_POINTER_UP -> {
                    val actionIdx = ev.actionIndex
                    if (nativeDragging && ev.getPointerId(actionIdx) == dragPointerId) {
                        tapCandidate = false
                        lastTapAt = 0L
                        gesturePhase = OverlayGesturePolicy.Phase.VOID
                        finishNativeDrag(ev, actionIdx, cancelled = false, sampleFinalRaw = false)
                        true
                    } else {
                        nativeDragging
                    }
                }

                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    val upDx = ev.rawX - dragStartRawX
                    val upDy = ev.rawY - dragStartRawY
                    val tap = ev.actionMasked == MotionEvent.ACTION_UP && tapCandidate && !nativeDragging &&
                        OverlayGesturePolicy.isTap(
                            gesturePhase,
                            ev.eventTime - ev.downTime,
                            upDx * upDx + upDy * upDy,
                            touchSlop,
                            ViewConfiguration.getLongPressTimeout().toLong(),
                        )
                    tapCandidate = false
                    gesturePhase = OverlayGesturePolicy.Phase.VOID
                    if (tap) {
                        val slop = ViewConfiguration.get(ctx).scaledDoubleTapSlop
                        if (lastTapAt > 0 &&
                            ev.eventTime - lastTapAt <= ViewConfiguration.getDoubleTapTimeout() &&
                            hypot(ev.rawX - lastTapX, ev.rawY - lastTapY) <= slop
                        ) {
                            lastTapAt = 0L
                            openMain()
                        } else {
                            lastTapAt = ev.eventTime
                            lastTapX = ev.rawX
                            lastTapY = ev.rawY
                        }
                    } else {
                        lastTapAt = 0L
                    }
                    if (nativeDragging) {
                        val idx = ev.findPointerIndex(dragPointerId)
                        val cancelled = ev.actionMasked == MotionEvent.ACTION_CANCEL
                        finishNativeDrag(
                            ev,
                            pointerIndex = if (idx >= 0) idx else 0,
                            cancelled = cancelled,
                            sampleFinalRaw = !cancelled && idx == 0,
                        )
                        true
                    } else {
                        dragPointerId = -1
                        false
                    }
                }

                MotionEvent.ACTION_OUTSIDE -> {
                    // Android 12+ 隐私保护下窗外触摸常脱敏为 (0, 0)，直接过滤避免操作其他 App 时反复唤醒 WebView JS。
                    if (ev.rawX != 0f || ev.rawY != 0f) {
                        // 窗外触摸（桌面任意处点按）：上报前端，角色视线跟到触点
                        val now = SystemClock.uptimeMillis()
                        if (now - lastOutsideTouchMs > 120) {
                            lastOutsideTouchMs = now
                            val d = getDensity()
                            val xCss = ev.rawX / d
                            val yCss = ev.rawY / d
                            evalJs("window.__pet && window.__pet.onOutsideTouch && window.__pet.onOutsideTouch(${jsNum(xCss)}, ${jsNum(yCss)});")
                        }
                    }
                    false
                }

                else -> false
            }
        }
    }

    /** 原生拖动收尾：仅按当前拖动指结算位移与松手速度，避免多指切换引入虚假速度尖峰。 */
    private fun finishNativeDrag(
        ev: MotionEvent,
        pointerIndex: Int,
        cancelled: Boolean,
        sampleFinalRaw: Boolean,
    ) {
        nativeDragging = false
        dragPointerId = -1
        val params = getParams()
        val d = getDensity().coerceAtLeast(1f)
        val dxCss = (params.x - dragStartParamX) / d
        val dyCss = (params.y - dragStartParamY) / d
        val upXCss = ev.getX(pointerIndex) / d
        val upYCss = ev.getY(pointerIndex) / d
        if (sampleFinalRaw && ev.eventTime > dragVelocity.lastTimeMs &&
            (ev.rawX != dragVelocity.lastRawX || ev.rawY != dragVelocity.lastRawY)
        ) {
            dragVelocity.addSample(ev.rawX, ev.rawY, ev.eventTime, d)
        }
        val (releaseVx, releaseVy) = dragVelocity.releaseVelocity(ev.eventTime, cancelled)
        val maxSpeed = dragVelocity.maxSpeedCss
        evalJs(
            "window.AndroidShell?.ackNativeDragEnd?.($pinballDragEpoch); " +
                "window.__pet?.onNativeDragEnd(${jsNum(dxCss)}, ${jsNum(dyCss)}, ${jsNum(maxSpeed)}, $cancelled, ${jsNum(upXCss)}, ${jsNum(upYCss)}, ${jsNum(releaseVx)}, ${jsNum(releaseVy)});",
        )
    }

    /** 切换为完全穿透前，给当前手势补发 CANCEL 并复位本地状态。 */
    fun cancelForPassive(web: WebView) {
        val now = SystemClock.uptimeMillis()
        val cancel = MotionEvent.obtain(now, now, MotionEvent.ACTION_CANCEL, 0f, 0f, 0)
        web.dispatchTouchEvent(cancel)
        cancel.recycle()
        nativeDragging = false
        jsInteracting = false
        tapCandidate = false
        gesturePhase = OverlayGesturePolicy.Phase.VOID
        lastTapAt = 0L
        dragPointerId = -1
    }

    /**
     * 壳接管拖动：先补发 CANCEL 给 WebView——DOWN 已透传给前端，若不补 CANCEL，
     * JS 的 pointerdown 永远收不到配对结束，按下/互动状态卡死。须在 nativeDragging
     * 置 true 之前发，否则后续分支返回 true 会把 CANCEL 也吞掉。
     */
    private fun beginNativeDrag(web: WebView, eventTime: Long) {
        val cancel = MotionEvent.obtain(gestureDownTime, eventTime, MotionEvent.ACTION_CANCEL, 0f, 0f, 0)
        web.dispatchTouchEvent(cancel)
        cancel.recycle()
        // 拖动从接管时的窗口与指针起算；归位途中被抓起则停在当前位置接着拖，不跳。
        pinballDragEpoch = onNativeDragBegin()
        val params = getParams()
        dragStartParamX = params.x
        dragStartParamY = params.y
        dragStartRawX = dragVelocity.lastRawX
        dragStartRawY = dragVelocity.lastRawY
        dragLastVelocityEmitMs = eventTime
        nativeDragging = true
        val d = getDensity().coerceAtLeast(1f)
        val downXCss = dragDownLocalX / d
        val downYCss = dragDownLocalY / d
        evalJs("window.__pet && window.__pet.onNativeDragStart && window.__pet.onNativeDragStart(${jsNum(downXCss)}, ${jsNum(downYCss)});")
    }
}
