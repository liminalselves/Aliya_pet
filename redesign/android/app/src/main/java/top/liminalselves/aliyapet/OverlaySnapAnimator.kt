package top.liminalselves.aliyapet

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.view.WindowManager
import android.view.animation.PathInterpolator
import kotlin.math.roundToInt

/** 悬浮窗贴边归位原生平移动画（与 tokens.css --al-ease 同一条曲线）。 */
internal class OverlaySnapAnimator(
    private val isWindowAttached: () -> Boolean,
    private val getDensity: () -> Float,
    private val getParams: () -> WindowManager.LayoutParams,
    private val updatePetWindow: () -> Unit,
    private val evalJs: (String) -> Unit,
    private val jsNum: (Float) -> Float,
) {
    private var animator: ValueAnimator? = null

    val isRunning: Boolean
        get() = animator != null

    fun animateTo(xCss: Float, yCss: Float, durationMs: Int, refreshChanged: Boolean) {
        cancel(notify = false)
        val params = getParams()
        val density = getDensity()
        if (!xCss.isFinite() || !yCss.isFinite() || !density.isFinite() || density <= 0f) {
            if (refreshChanged) {
                try {
                    updatePetWindow()
                } catch (_: Exception) {
                }
            }
            evalJs("window.__pet && window.__pet.onNativeSnapEnd && window.__pet.onNativeSnapEnd(true);")
            return
        }
        val fromX = params.x
        val fromY = params.y
        val toX = (xCss * density).roundToInt()
        val toY = (yCss * density).roundToInt()
        if (fromX == toX && fromY == toY) {
            if (refreshChanged) {
                try {
                    updatePetWindow()
                } catch (_: Exception) {
                }
            }
            evalJs("window.__pet && window.__pet.onNativeSnapEnd && window.__pet.onNativeSnapEnd(true);")
            return
        }
        val next = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = durationMs.coerceIn(0, 1000).toLong()
            interpolator = PathInterpolator(0.2f, 0.8f, 0.2f, 1f)
            addUpdateListener {
                if (!isWindowAttached() || animator !== it) return@addUpdateListener
                val t = it.animatedValue as Float
                params.x = (fromX + (toX - fromX) * t).roundToInt()
                params.y = (fromY + (toY - fromY) * t).roundToInt()
                try {
                    updatePetWindow()
                } catch (_: Exception) {
                }
            }
            addListener(object : AnimatorListenerAdapter() {
                private var cancelled = false
                override fun onAnimationCancel(animation: Animator) {
                    cancelled = true
                }

                override fun onAnimationEnd(animation: Animator) {
                    if (animator !== animation) return
                    animator = null
                    if (!cancelled) {
                        evalJs("window.__pet && window.__pet.onNativeSnapEnd && window.__pet.onNativeSnapEnd(true);")
                    }
                }
            })
        }
        animator = next
        next.start()
    }

    /** 停止归位动画；notify=true 时把窗口当前位置回报前端（被抓起打断）。 */
    fun cancel(notify: Boolean) {
        val current = animator ?: return
        animator = null
        current.cancel()
        if (notify) {
            val params = getParams()
            val density = getDensity()
            evalJs(
                "window.__pet && window.__pet.onNativeSnapInterrupted && " +
                    "window.__pet.onNativeSnapInterrupted(${jsNum(params.x / density)}, ${jsNum(params.y / density)});",
            )
        }
    }
}
