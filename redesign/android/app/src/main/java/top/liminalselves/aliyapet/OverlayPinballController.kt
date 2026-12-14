package top.liminalselves.aliyapet

import android.content.Context
import android.hardware.display.DisplayManager
import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import android.view.Display
import android.view.WindowManager
import android.webkit.WebView
import kotlin.math.roundToInt

/**
 * 悬浮窗弹球模式原生高刷与 Choreographer 帧外推控制器。
 * 负责跨线程快照同步、拖动 epoch 门控、高刷模式切入/恢复与逐帧窗口搬运。
 */
internal class OverlayPinballController(
    private val ctx: Context,
    private val isWindowAttached: () -> Boolean,
    private val isScreenOff: () -> Boolean,
    private val isNativeDragging: () -> Boolean,
    private val ignoresTouch: () -> Boolean,
    private val getDensity: () -> Float,
    private val getParams: () -> WindowManager.LayoutParams?,
    private val getWebView: () -> WebView?,
    private val updatePetWindow: () -> Unit,
    private val applyWindowRectPx: (Float, Float, Float, Float, Boolean) -> Unit,
    private val applyTouchableRegion: () -> Unit,
    private val cancelSnapAnimation: (Boolean) -> Unit,
) {
    private data class PinballSnapshot(
        val active: Boolean = false,
        val xCss: Float = 0f,
        val yCss: Float = 0f,
        val wCss: Float = 0f,
        val hCss: Float = 0f,
        val vxCss: Float = 0f,
        val vyCss: Float = 0f,
        val minXCss: Float = 0f,
        val maxXCss: Float = 0f,
        val minYCss: Float = 0f,
        val maxYCss: Float = 0f,
        val timeNs: Long = 0L,
    )

    private val mainHandler = Handler(Looper.getMainLooper())
    private val pinballLock = Any()
    private val pinballSyncGate = PinballSyncGate()
    private var pinballSnap = PinballSnapshot()
    private var pinballSyncPosted = false
    private var pinballLoopRunning = false
    private var highRefreshActive = false

    private val pinballFrameCallback = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
            if (!pinballLoopRunning || !isWindowAttached() || isScreenOff() || isNativeDragging() || ignoresTouch()) {
                pinballLoopRunning = false
                return
            }
            val params = getParams() ?: run {
                pinballLoopRunning = false
                return
            }
            val snap = synchronized(pinballLock) { pinballSnap }
            if (!snap.active) {
                pinballLoopRunning = false
                return
            }
            val elapsedSec = ((frameTimeNanos - snap.timeNs) / 1_000_000_000f)
                .coerceIn(0f, PinballMotionStepper.MAX_EXTRAPOLATE_SEC)
            val next = PinballMotionStepper.extrapolate(
                snap.xCss, snap.yCss, snap.vxCss, snap.vyCss,
                snap.minXCss, snap.maxXCss, snap.minYCss, snap.maxYCss, elapsedSec,
            )
            val d = getDensity()
            val nextX = (next.x * d).roundToInt()
            val nextY = (next.y * d).roundToInt()
            if (nextX != params.x || nextY != params.y) {
                params.x = nextX
                params.y = nextY
                try {
                    updatePetWindow()
                } catch (_: Exception) {
                }
            }
            Choreographer.getInstance().postFrameCallback(this)
        }
    }

    private val pinballSyncRunnable = Runnable {
        applyPinballSnapshotOnMain()
    }

    fun onDragStart(): Long {
        val epoch = synchronized(pinballLock) { pinballSyncGate.onDragStart() }
        if (stopLoop(resetRefreshRate = true, clearSnapshot = true) && isWindowAttached()) {
            try {
                updatePetWindow()
            } catch (_: Exception) {
            }
        }
        return epoch
    }

    fun ackNativeDragEnd(epoch: Long) {
        synchronized(pinballLock) {
            pinballSyncGate.onDragEndAck(epoch)
        }
    }

    fun resetAndStop(resetRefreshRate: Boolean, clearSnapshot: Boolean): Boolean {
        synchronized(pinballLock) { pinballSyncGate.reset() }
        return stopLoop(resetRefreshRate = resetRefreshRate, clearSnapshot = clearSnapshot)
    }

    fun syncFrame(
        active: Boolean,
        xCss: Float,
        yCss: Float,
        wCss: Float,
        hCss: Float,
        vxCss: Float,
        vyCss: Float,
        minXCss: Float,
        maxXCss: Float,
        minYCss: Float,
        maxYCss: Float,
    ) {
        if (!xCss.isFinite() || !yCss.isFinite() || !wCss.isFinite() || !hCss.isFinite() ||
            !vxCss.isFinite() || !vyCss.isFinite() ||
            !minXCss.isFinite() || !maxXCss.isFinite() || !minYCss.isFinite() || !maxYCss.isFinite()
        ) {
            return
        }
        synchronized(pinballLock) {
            if (!pinballSyncGate.allowsSnapshot()) return
            pinballSnap = PinballSnapshot(
                active = active,
                xCss = xCss,
                yCss = yCss,
                wCss = wCss,
                hCss = hCss,
                vxCss = vxCss,
                vyCss = vyCss,
                minXCss = minXCss,
                maxXCss = maxXCss,
                minYCss = minYCss,
                maxYCss = maxYCss,
                timeNs = System.nanoTime(),
            )
            if (!pinballSyncPosted) {
                pinballSyncPosted = true
                mainHandler.post(pinballSyncRunnable)
            }
        }
    }

    fun stopLoop(resetRefreshRate: Boolean, clearSnapshot: Boolean): Boolean {
        pinballLoopRunning = false
        Choreographer.getInstance().removeFrameCallback(pinballFrameCallback)
        if (clearSnapshot) {
            synchronized(pinballLock) {
                pinballSnap = pinballSnap.copy(active = false)
            }
        }
        return if (resetRefreshRate) applyHighRefreshRate(false) else false
    }

    fun onConfigurationChanged() {
        if (isWindowAttached() && highRefreshActive && applyHighRefreshRate(true)) {
            try {
                updatePetWindow()
            } catch (_: Exception) {
            }
        }
    }

    fun destroy() {
        mainHandler.removeCallbacks(pinballSyncRunnable)
        synchronized(pinballLock) { pinballSyncGate.reset() }
        stopLoop(resetRefreshRate = false, clearSnapshot = true)
    }

    private fun applyHighRefreshRate(enabled: Boolean): Boolean {
        val params = getParams() ?: return false
        var nextModeId = 0
        var nextRate = 0f
        if (enabled) {
            val dm = ctx.getSystemService(DisplayManager::class.java)
            val display = dm?.getDisplay(Display.DEFAULT_DISPLAY)
            val current = display?.mode
            val best = if (display != null && current != null) {
                display.supportedModes
                    .filter { it.physicalWidth == current.physicalWidth && it.physicalHeight == current.physicalHeight }
                    .maxByOrNull { it.refreshRate }
            } else {
                null
            }
            if (best != null) {
                nextModeId = best.modeId
                nextRate = best.refreshRate
            } else {
                nextRate = 120f
            }
        }
        highRefreshActive = enabled
        val changed = params.preferredDisplayModeId != nextModeId || params.preferredRefreshRate != nextRate
        params.preferredDisplayModeId = nextModeId
        params.preferredRefreshRate = nextRate
        return changed
    }

    private fun applyPinballSnapshotOnMain() {
        val allowsSnapshot: Boolean
        val snap: PinballSnapshot
        synchronized(pinballLock) {
            pinballSyncPosted = false
            allowsSnapshot = pinballSyncGate.allowsSnapshot()
            snap = pinballSnap
        }
        val snapActive = snap.active && allowsSnapshot
        val xCss = snap.xCss
        val yCss = snap.yCss
        val wCss = snap.wCss
        val hCss = snap.hCss
        if (!isWindowAttached()) return
        if (!allowsSnapshot || !snapActive || isScreenOff() || isNativeDragging() || ignoresTouch()) {
            val refreshChanged = stopLoop(resetRefreshRate = true, clearSnapshot = !allowsSnapshot)
            if (allowsSnapshot && !snapActive && !isNativeDragging() && wCss > 0f && hCss > 0f) {
                applyWindowRectPx(xCss, yCss, wCss, hCss, refreshChanged)
            } else if (refreshChanged) {
                try {
                    updatePetWindow()
                } catch (_: Exception) {
                }
            }
            return
        }
        val params = getParams() ?: return
        cancelSnapAnimation(false)
        var needUpdate = applyHighRefreshRate(true)
        val d = getDensity()
        val w = (wCss * d).roundToInt().coerceAtLeast(8)
        val h = (hCss * d).roundToInt().coerceAtLeast(8)
        val sizeChanged = w != params.width || h != params.height
        if (sizeChanged) {
            params.width = w
            params.height = h
            needUpdate = true
        }
        if (!pinballLoopRunning) {
            val x = (xCss * d).roundToInt()
            val y = (yCss * d).roundToInt()
            if (x != params.x || y != params.y) {
                params.x = x
                params.y = y
                needUpdate = true
            }
            pinballLoopRunning = true
            Choreographer.getInstance().removeFrameCallback(pinballFrameCallback)
            Choreographer.getInstance().postFrameCallback(pinballFrameCallback)
        }
        if (needUpdate) {
            try {
                updatePetWindow()
            } catch (_: Exception) {
            }
        }
        if (sizeChanged) getWebView()?.post { applyTouchableRegion() }
    }
}
