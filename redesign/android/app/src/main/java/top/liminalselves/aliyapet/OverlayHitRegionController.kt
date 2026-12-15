package top.liminalselves.aliyapet

import android.graphics.Rect
import android.graphics.Region
import android.os.Build
import android.view.WindowManager
import android.webkit.WebView

/**
 * 悬浮窗像素占用掩码、API 33+ TouchableRegion 剪影裁剪、旧系统临时穿透与显示策略同步。
 */
internal class OverlayHitRegionController(
    private val isWindowAttached: () -> Boolean,
    private val getWebView: () -> WebView?,
    private val getParams: () -> WindowManager.LayoutParams?,
    private val updatePetWindow: () -> Unit,
    private val getMaximumObscuringOpacity: () -> Float?,
) {
    companion object {
        /** Android 12L 及以下兼容路径：透明区穿透后恢复可触摸的延迟。 */
        private const val PASS_THROUGH_MS = 350L
        /** 像素掩码单边维度上限，防止畸形跨桥输入导致 32 位乘法溢出或构建超大 Region 卡死主线程。 */
        internal const val MAX_MASK_DIM = 512

        internal fun isValidMaskDimensions(cols: Int, rows: Int, dataLen: Int): Boolean {
            if (cols !in 1..MAX_MASK_DIM || rows !in 1..MAX_MASK_DIM) return false
            return cols.toLong() * rows.toLong() == dataLen.toLong()
        }
    }

    private data class HitMask(val cols: Int, val rows: Int, val data: ByteArray)

    // Publish dimensions and pixels together across the bridge and touch threads.
    @Volatile
    private var hitMask: HitMask? = null

    /** Android 12L 及以下兼容路径：穿透期间忽略 DOWN 命中测试。 */
    @Volatile
    private var passThrough = false

    @Volatile
    var displaySettings: PetDisplaySettings = PetDisplaySettings()
        private set

    private val restoreTouchable = Runnable {
        passThrough = false
        applyDisplayToWindow()
    }

    fun restoreSavedDisplay(settings: PetDisplaySettings) {
        displaySettings = settings
    }

    /** 收到透明区 DOWN 时触发穿透；返回 true 表示事件已按透明穿透处理。 */
    fun handleTransparentDown(): Boolean {
        if (Build.VERSION.SDK_INT >= 33) {
            // API 33+ 由 TouchableRegion 在分发前过滤透明区；若因尺寸刚变更的竞态
            // 漏入透明 DOWN，立即重设剪影并忽略本次事件，避免临时切 NOT_TOUCHABLE 导致人物闪成半透明。
            applyTouchableRegion()
            return true
        }
        // 旧系统兼容：短暂放行后续触摸；已收到的 DOWN 无法重新分发给下层。
        passThrough = true
        applyDisplayToWindow()
        getWebView()?.let { web ->
            web.removeCallbacks(restoreTouchable)
            web.postDelayed(restoreTouchable, PASS_THROUGH_MS)
        }
        return true
    }

    /** 事件坐标（窗口内物理 px）是否落在角色透明像素上。无掩码时保守视为不透明。 */
    fun isTransparentAt(xPhys: Float, yPhys: Float): Boolean {
        if (passThrough) return false
        val mask = hitMask ?: return false
        val web = getWebView() ?: return false
        val params = getParams() ?: return false
        val width = if (web.width > 0) web.width else params.width
        val height = if (web.height > 0) web.height else params.height
        if (width <= 0 || height <= 0) return false
        val gx = (xPhys / width * mask.cols).toInt().coerceIn(0, mask.cols - 1)
        val gy = (yPhys / height * mask.rows).toInt().coerceIn(0, mask.rows - 1)
        return mask.data[gy * mask.cols + gx].toInt() == 0
    }

    /**
     * Android 13+：在输入分发前把窗口的可触摸区域裁成人物剪影。
     * Region 使用窗口本地物理坐标，因此拖动窗口时无需逐帧重建，会与人物同步移动。
     */
    fun applyTouchableRegion() {
        if (Build.VERSION.SDK_INT < 33 || !isWindowAttached()) return
        val web = getWebView() ?: return
        val params = getParams() ?: return
        val region = Region()
        val mask = hitMask
        val width = if (web.width > 0) web.width else params.width
        val height = if (web.height > 0) web.height else params.height
        if (!displaySettings.ignoresTouch && mask != null && width > 0 && height > 0) {
            val rect = Rect()
            for (row in 0 until mask.rows) {
                val top = row * height / mask.rows
                val bottom = ((row + 1) * height + mask.rows - 1) / mask.rows
                var col = 0
                while (col < mask.cols) {
                    if (mask.data[row * mask.cols + col].toInt() == 0) {
                        col++
                        continue
                    }
                    val start = col
                    while (col < mask.cols && mask.data[row * mask.cols + col].toInt() != 0) col++
                    val left = start * width / mask.cols
                    val right = (col * width + mask.cols - 1) / mask.cols
                    rect.set(left, top, right, bottom)
                    region.op(rect, Region.Op.UNION)
                }
            }
        }
        // 尚无掩码时人物也未完成渲染，空区域可避免加载期间出现隐形触摸墙。
        web.rootSurfaceControl?.setTouchableRegion(region)
    }

    /** 更新显示设置并返回是否从可触摸切为了完全不可触摸。 */
    fun updateDisplaySettings(next: PetDisplaySettings, onBecomingPassive: () -> Unit) {
        if (next.ignoresTouch && !displaySettings.ignoresTouch && isWindowAttached()) {
            onBecomingPassive()
        }
        displaySettings = next
        // A stale legacy transparent-DOWN timeout must never turn a fully passive pet back on.
        getWebView()?.removeCallbacks(restoreTouchable)
        passThrough = false
        applyDisplayToWindow()
        applyTouchableRegion()
    }

    /** Only this character window receives NOT_TOUCHABLE and the Android 12 security cap. */
    fun applyDisplayToWindow() {
        val params = getParams() ?: return
        val flags = if (PetDisplayPolicy.notTouchable(displaySettings, passThrough)) {
            params.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
        } else {
            params.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv()
        }
        val alpha = PetDisplayPolicy.windowAlpha(
            displaySettings,
            passThrough,
            Build.VERSION.SDK_INT,
            getMaximumObscuringOpacity(),
        )
        val changed = flags != params.flags || alpha != params.alpha
        params.flags = flags
        params.alpha = alpha
        if (isWindowAttached() && changed) {
            updatePetWindow()
            if (Build.VERSION.SDK_INT >= 33) getWebView()?.post { applyTouchableRegion() }
        }
    }

    /** 前端上报像素占用掩码（0/1 字符串，cols×rows 覆盖整个窗口）。 */
    fun setHitMask(cols: Int, rows: Int, data: String) {
        if (!isValidMaskDimensions(cols, rows, data.length)) return
        val prev = hitMask
        if (prev != null && prev.cols == cols && prev.rows == rows && prev.data.size == data.length) {
            var same = true
            for (i in 0 until data.length) {
                val bit: Byte = if (data[i] == '1') 1 else 0
                if (prev.data[i] != bit) {
                    same = false
                    break
                }
            }
            if (same) return
        }
        val bytes = ByteArray(data.length) { if (data[it] == '1') 1 else 0 }
        val mask = HitMask(cols, rows, bytes)
        hitMask = mask
        if (Build.VERSION.SDK_INT >= 33 && !displaySettings.ignoresTouch) {
            getWebView()?.post {
                // 只应用最新掩码，避免 JavaBridge 连续上报时旧任务覆盖新剪影；
                // 完全穿透期间窗口已由 updateDisplaySettings 下发空区域，无需重复重建。
                if (hitMask === mask && !displaySettings.ignoresTouch) applyTouchableRegion()
            }
        }
    }

    fun cleanup() {
        getWebView()?.removeCallbacks(restoreTouchable)
    }
}
