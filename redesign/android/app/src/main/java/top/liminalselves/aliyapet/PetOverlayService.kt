package top.liminalselves.aliyapet

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.PixelFormat
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.view.Gravity
import android.view.WindowManager
import android.webkit.WebView
import androidx.core.content.ContextCompat
import org.json.JSONObject
import kotlin.math.roundToInt

/**
 * 悬浮窗模式：前台服务 + WindowManager 透明 WebView。
 *
 * 拖动、像素掩码穿透、弹球高刷同步、贴边动画与通知均已拆分至独立控制器，
 * 本类只负责 Android Service 生命周期、窗口宿主管理与 ShellBridge.Host 路由。
 *
 * Window bounds only change with scale and movement; alpha hit masks handle empty space.
 * FLAG_LAYOUT_NO_LIMITS permits off-screen parking when edge snapping is disabled.
 */
class PetOverlayService : android.app.Service(), ShellBridge.Host {

    companion object {
        private const val CHANNEL_ID = "pet_overlay"
        private const val NOTIF_ID = 1001
        private const val ACTION_QUIT = "top.liminalselves.aliyapet.QUIT"

        private const val BASE_ASPECT = 0.64f

        fun start(ctx: Context) {
            if (MainActivity.exitRequested || MainActivity.isForeground || !Settings.canDrawOverlays(ctx)) return
            try {
                ContextCompat.startForegroundService(ctx, Intent(ctx, PetOverlayService::class.java))
            } catch (_: IllegalStateException) {
                android.widget.Toast.makeText(ctx, R.string.toast_overlay_start_failed, android.widget.Toast.LENGTH_LONG).show()
            }
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, PetOverlayService::class.java))
        }
    }

    private lateinit var web: WebView
    private lateinit var params: WindowManager.LayoutParams
    private var dialogueBubble: DialogueBubbleWindow? = null
    private var pinballCatchHud: PinballCatchHudWindow? = null
    @Volatile
    private var screenOff = false
    @Volatile
    private var windowAttached = false
    private var openingMain = false
    private var maximumObscuringOpacity: Float? = null

    private val wm: WindowManager
        get() = getSystemService(WINDOW_SERVICE) as WindowManager
    private val density: Float
        get() = resources.displayMetrics.density

    private val notificationHelper: OverlayNotificationHelper by lazy {
        OverlayNotificationHelper(this, CHANNEL_ID, ACTION_QUIT)
    }

    private val hitRegionControllerLazy = lazy {
        OverlayHitRegionController(
            isWindowAttached = { windowAttached },
            getWebView = { if (::web.isInitialized) web else null },
            getParams = { if (::params.isInitialized) params else null },
            updatePetWindow = { updatePetWindow() },
            getMaximumObscuringOpacity = { maximumObscuringOpacity },
        )
    }
    private val hitRegionController: OverlayHitRegionController
        get() = hitRegionControllerLazy.value

    private val snapAnimatorLazy = lazy {
        OverlaySnapAnimator(
            isWindowAttached = { windowAttached },
            getDensity = { density },
            getParams = { params },
            updatePetWindow = { updatePetWindow() },
            evalJs = { evalJs(it) },
            jsNum = { jsNum(it) },
        )
    }
    private val snapAnimator: OverlaySnapAnimator
        get() = snapAnimatorLazy.value

    private val pinballControllerLazy = lazy {
        OverlayPinballController(
            ctx = this,
            isWindowAttached = { windowAttached },
            isScreenOff = { screenOff },
            isNativeDragging = { touchController.nativeDragging },
            ignoresTouch = { hitRegionController.displaySettings.ignoresTouch },
            getDensity = { density },
            getParams = { if (::params.isInitialized) params else null },
            getWebView = { if (::web.isInitialized) web else null },
            updatePetWindow = { updatePetWindow() },
            applyWindowRectPx = { x, y, w, h, force -> applyWindowRectPx(x, y, w, h, force) },
            applyTouchableRegion = { hitRegionController.applyTouchableRegion() },
            cancelSnapAnimation = { notify -> snapAnimator.cancel(notify) },
        )
    }
    private val pinballController: OverlayPinballController
        get() = pinballControllerLazy.value

    private val touchController: OverlayTouchController by lazy {
        OverlayTouchController(
            ctx = this,
            getParams = { params },
            getDensity = { density },
            screenPhysical = { screenPhysical() },
            ignoresTouch = { hitRegionController.displaySettings.ignoresTouch },
            isTransparentAt = { x, y -> hitRegionController.isTransparentAt(x, y) },
            onTransparentDown = { hitRegionController.handleTransparentDown() },
            onNativeDragBegin = {
                val epoch = pinballController.onDragStart()
                if (snapAnimator.isRunning) snapAnimator.cancel(notify = true)
                epoch
            },
            updatePetWindow = { updatePetWindow() },
            openMain = { openMain() },
            evalJs = { evalJs(it) },
            jsNum = { jsNum(it) },
        )
    }

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_SCREEN_OFF -> {
                    screenOff = true
                    if (
                        pinballControllerLazy.isInitialized() &&
                        pinballController.stopLoop(resetRefreshRate = true, clearSnapshot = true) &&
                        windowAttached
                    ) {
                        try {
                            updatePetWindow()
                        } catch (_: Exception) {
                        }
                    }
                    dialogueBubble?.hide()
                    pinballCatchHud?.hide()
                    web.onPause() // 暂停 WebView 渲染与 JS 定时器
                    web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_WAIVED, false)
                    evalShellEvent("screen-off")
                }

                Intent.ACTION_SCREEN_ON -> {
                    screenOff = false
                    web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
                    web.onResume()
                    evalShellEvent("screen-on")
                }
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        // 通过 startForegroundService 启动的服务在 Android 8+ 必须先调用 startForeground，
        // 即使条件不满足准备立即 stopSelf，否则会触发 ForegroundServiceDidNotStartInTimeException 崩溃。
        notificationHelper.createChannel()
        startForeground(NOTIF_ID, notificationHelper.build())
        // 无悬浮窗权限直接退出：addView 会抛异常把服务打挂（BootReceiver 自启路径也会走到这里）
        if (!Settings.canDrawOverlays(this) || MainActivity.isForeground || MainActivity.exitRequested) {
            stopSelf()
            return
        }

        val (screenW, screenH) = screenPhysical()
        // 默认尺寸：屏幕高的 45%（前端加载后会按 scale 设置精确尺寸）
        val winHCss = screenH / density * 0.45f
        val winWCss = winHCss * BASE_ASPECT
        var w = (winWCss * density).roundToInt()
        var h = (winHCss * density).roundToInt()

        // Restore before addView: a restarted 0%/click-through pet must never briefly intercept.
        hitRegionController.restoreSavedDisplay(ShellPrefs.getPetDisplay(this))
        if (Build.VERSION.SDK_INT >= 31) {
            maximumObscuringOpacity = try {
                getSystemService(android.hardware.input.InputManager::class.java)
                    ?.maximumObscuringOpacityForTouch
            } catch (error: RuntimeException) {
                android.util.Log.w(
                    "PetOverlayService",
                    "Cannot read overlay touch opacity limit; pass-through pet will be hidden",
                    error,
                )
                null
            }
        }
        web = PetWebViewFactory.create(this, ShellBridge(this))
        // 悬浮窗无前台 Activity，显式声明渲染进程为 IMPORTANT，避免系统按后台渲染器降权或回收。
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        web.addOnAttachStateChangeListener(object : android.view.View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: android.view.View) {
                hitRegionController.applyTouchableRegion()
            }

            override fun onViewDetachedFromWindow(v: android.view.View) = Unit
        })
        web.addOnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
            if ((right - left) != (oldRight - oldLeft) || (bottom - top) != (oldBottom - oldTop)) {
                hitRegionController.applyTouchableRegion()
            }
        }
        touchController.attach(web)
        params = WindowManager.LayoutParams(
            w,
            h,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                // 允许窗口整个拖出屏幕（用户明确要求全域停靠）
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or
                // 窗外触摸以 ACTION_OUTSIDE 上报（视线跟随到触点）
                WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH or
                // 悬浮窗窗口默认软件渲染，WebGL 会输出空白，必须显式开启硬件加速
                WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            PixelFormat.TRANSLUCENT,
        )
        params.gravity = Gravity.TOP or Gravity.START
        if (Build.VERSION.SDK_INT >= 28) {
            params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
        val saved = ShellPrefs.getPetPos(this)
        if (saved != null) {
            // petX/petY 是角色原点（非窗口左上角）：按原点居中估算初始矩形，
            // 前端加载完成后会逐帧下发精确剪影矩形
            params.x = (saved.first * density).roundToInt() - w / 2
            params.y = (saved.second * density).roundToInt() - (h * 0.55f).roundToInt()
        } else {
            params.x = (screenW - w - (16 * density).roundToInt()).coerceAtLeast(0)
            params.y = (screenH * 0.25f).roundToInt()
        }
        w = w.coerceAtMost(screenW)
        h = h.coerceAtMost(screenH)
        params.width = w
        params.height = h
        hitRegionController.applyDisplayToWindow()
        try {
            wm.addView(web, params)
            windowAttached = true
            web.post { hitRegionController.applyTouchableRegion() }
        } catch (_: SecurityException) {
            stopSelf()
            return
        }

        registerReceiver(
            screenReceiver,
            IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
            },
        )

        web.loadUrl(PetWebViewFactory.PET_URL)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_QUIT -> {
                stopSelf()
                MainActivity.exitRequested = true
                (getSystemService(ACTIVITY_SERVICE) as android.app.ActivityManager).appTasks.forEach { it.finishAndRemoveTask() }
                return START_NOT_STICKY
            }
        }
        if (!::web.isInitialized || MainActivity.isForeground || MainActivity.exitRequested || !Settings.canDrawOverlays(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        startForeground(NOTIF_ID, notificationHelper.build())
        return START_STICKY
    }

    override fun onDestroy() {
        windowAttached = false
        if (pinballControllerLazy.isInitialized()) pinballController.destroy()
        dialogueBubble?.destroy()
        dialogueBubble = null
        pinballCatchHud?.destroy()
        pinballCatchHud = null
        if (snapAnimatorLazy.isInitialized()) snapAnimator.cancel(notify = false)
        try {
            unregisterReceiver(screenReceiver)
        } catch (_: Exception) {
        }
        try {
            wm.removeView(web)
        } catch (_: Exception) {
        }
        if (::web.isInitialized) {
            if (hitRegionControllerLazy.isInitialized()) hitRegionController.cleanup()
            web.destroy()
        }
        super.onDestroy()
    }

    // ---------- ShellBridge.Host ----------

    override fun setInteracting(interacting: Boolean) {
        touchController.setInteracting(interacting)
    }

    override fun setDialogueBubble(json: String) {
        if (!windowAttached || screenOff) return
        // JS 隐藏命令固定为此形式；尚未说话时不用创建 TextView 或加载字体。
        if (json == "{\"text\":\"\"}") {
            dialogueBubble?.hide()
            return
        }
        val bubble = dialogueBubble ?: DialogueBubbleWindow(this, wm, maximumObscuringOpacity).also { dialogueBubble = it }
        bubble.update(json, params.x, params.y)
    }

    override fun setPinballCatchHud(json: String) {
        if (!windowAttached || screenOff || json.isBlank()) {
            pinballCatchHud?.hide()
            return
        }
        val hud = pinballCatchHud ?: PinballCatchHudWindow(this, wm, maximumObscuringOpacity).also { pinballCatchHud = it }
        hud.show(json, params.x, params.y)
    }

    /** 同一次原生移动同步两个窗口；不需要额外 WebView、JS 逐帧 IPC 或计时器。 */
    private fun updatePetWindow() {
        wm.updateViewLayout(web, params)
        dialogueBubble?.move(params.x, params.y)
    }

    override fun setPetDisplay(opacity: Float, fullClickThrough: Boolean) {
        val next = PetDisplaySettings.normalized(opacity, fullClickThrough)
        ShellPrefs.setPetDisplay(this, next)
        hitRegionController.updateDisplaySettings(next) {
            pinballController.resetAndStop(resetRefreshRate = true, clearSnapshot = true)
            // Finish an existing WebView/native gesture before suppressing all further events.
            touchController.cancelForPassive(web)
        }
    }

    override fun metricsJson(): String {
        // 只读缓存状态，可在 JavaBridge 线程同步调用
        val (sw, sh) = screenPhysical()
        val d = density
        val m = JSONObject()
        m.put("density", d.toDouble())
        m.put("screenW", (sw / d).toDouble())
        m.put("screenH", (sh / d).toDouble())
        m.put("winX", (params.x / d).toDouble())
        m.put("winY", (params.y / d).toDouble())
        m.put("winW", (params.width / d).toDouble())
        m.put("winH", (params.height / d).toDouble())
        return m.toString()
    }

    override fun getMode(): String = "overlay"

    override fun ackNativeDragEnd(epoch: Long) {
        pinballController.ackNativeDragEnd(epoch)
    }

    override fun syncPinballFrame(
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
        pinballController.syncFrame(
            active, xCss, yCss, wCss, hCss,
            vxCss, vyCss, minXCss, maxXCss, minYCss, maxYCss,
        )
    }

    private fun applyWindowRectPx(
        xCss: Float,
        yCss: Float,
        wCss: Float,
        hCss: Float,
        forceLayoutUpdate: Boolean = false,
    ) {
        val d = density
        if (!d.isFinite() || d <= 0f || !xCss.isFinite() || !yCss.isFinite() || !wCss.isFinite() || !hCss.isFinite()) {
            return
        }
        val x = (xCss * d).roundToInt()
        val y = (yCss * d).roundToInt()
        val w = (wCss * d).roundToInt().coerceAtLeast(8)
        val h = (hCss * d).roundToInt().coerceAtLeast(8)
        val rectChanged = x != params.x || y != params.y || w != params.width || h != params.height
        if (!rectChanged && !forceLayoutUpdate) return
        val sizeChanged = w != params.width || h != params.height
        // 固定窗口架构：矩形由前端按静态包围盒一次算定，壳不再钳制——
        // 窗口可随拖动整个出屏（NO_LIMITS），吸附归位由前端缓动驱动
        params.x = x
        params.y = y
        params.width = w
        params.height = h
        updatePetWindow()
        if (sizeChanged) web.post { hitRegionController.applyTouchableRegion() }
        // 位置持久化在前端（petX/petY 现在指角色原点而非窗口左上角）
    }

    override fun setWindowRect(xCss: Float, yCss: Float, wCss: Float, hCss: Float) {
        if (!windowAttached || touchController.nativeDragging) return
        snapAnimator.cancel(notify = false)
        val refreshChanged = pinballController.stopLoop(resetRefreshRate = true, clearSnapshot = true)
        applyWindowRectPx(xCss, yCss, wCss, hCss, forceLayoutUpdate = refreshChanged)
    }

    override fun animateWindowTo(xCss: Float, yCss: Float, durationMs: Int) {
        if (!windowAttached || touchController.nativeDragging) return
        snapAnimator.cancel(notify = false)
        val refreshChanged = pinballController.stopLoop(resetRefreshRate = true, clearSnapshot = true)
        snapAnimator.animateTo(xCss, yCss, durationMs, refreshChanged)
    }

    /** 前端上报像素占用掩码（0/1 字符串，cols×rows 覆盖整个窗口）。 */
    override fun setHitMask(cols: Int, rows: Int, data: String) {
        hitRegionController.setHitMask(cols, rows, data)
    }

    override fun moveWindowBy(dxCss: Float, dyCss: Float) {
        val d = density
        if (!windowAttached || !d.isFinite() || d <= 0f || !dxCss.isFinite() || !dyCss.isFinite()) return
        params.x += (dxCss * d).roundToInt()
        params.y += (dyCss * d).roundToInt()
        updatePetWindow()
    }

    override fun setWindowSize(wCss: Float, hCss: Float) {
        val d = density
        if (!windowAttached || !d.isFinite() || d <= 0f || !wCss.isFinite() || !hCss.isFinite()) return
        params.width = (wCss * d).roundToInt().coerceAtLeast(8)
        params.height = (hCss * d).roundToInt().coerceAtLeast(8)
        updatePetWindow()
        web.post { hitRegionController.applyTouchableRegion() }
    }

    override fun setWindowPos(xCss: Float, yCss: Float) {
        val d = density
        if (!windowAttached || !d.isFinite() || d <= 0f || !xCss.isFinite() || !yCss.isFinite()) return
        params.x = (xCss * d).roundToInt()
        params.y = (yCss * d).roundToInt()
        updatePetWindow()
    }

    override fun openUrl(url: String) = ShellBridgeHostDefaults.openUrl(this, url)

    override fun vibrate(durationMs: Int, amplitude: Int) {
        if (windowAttached && !screenOff) ShellBridgeHostDefaults.vibrate(this, durationMs, amplitude)
    }

    override fun isOverlayGranted(): Boolean = Settings.canDrawOverlays(this)
    override fun setAutoStart(on: Boolean) = ShellPrefs.setAutoStart(this, on)
    override fun isAutoStart(): Boolean = ShellPrefs.getAutoStart(this)
    override fun setPref(key: String, value: String) = ShellPrefs.setPref(this, key, value)
    override fun getPref(key: String): String = ShellPrefs.getPref(this, key)

    override fun shellAction(action: String) {
        when (action) {
            "open-main" -> openMain()
            "hide-overlay", "exit" -> {
                if (action == "exit") {
                    MainActivity.exitRequested = true
                    (getSystemService(ACTIVITY_SERVICE) as android.app.ActivityManager).appTasks.forEach { it.finishAndRemoveTask() }
                }
                stopSelf()
            }
            "open-overlay-settings" -> ShellBridgeHostDefaults.openOverlaySettings(this)
        }
    }

    private fun openMain() {
        if (openingMain) return
        openingMain = true
        try {
            startActivity(
                Intent(this, MainActivity::class.java)
                    .putExtra("openMain", true)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            )
            // MainActivity.onStart owns the handoff; a blocked launch must not lose the pet.
            web.postDelayed({ openingMain = false }, 1000)
        } catch (_: Exception) {
            openingMain = false
            android.widget.Toast.makeText(this, R.string.toast_open_main, android.widget.Toast.LENGTH_LONG).show()
        }
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        if (pinballControllerLazy.isInitialized()) pinballController.onConfigurationChanged()
        if (::web.isInitialized) evalShellEvent("display-changed")
    }

    // ---------- 工具 ----------

    /** 物理像素屏幕尺寸（API 30+ 用 WindowMetrics，低版本回退 getRealMetrics）。 */
    private fun screenPhysical(): Pair<Int, Int> {
        return if (Build.VERSION.SDK_INT >= 30) {
            val b = wm.currentWindowMetrics.bounds
            Pair(b.width(), b.height())
        } else {
            @Suppress("DEPRECATION")
            val dm = android.util.DisplayMetrics()
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealMetrics(dm)
            Pair(dm.widthPixels, dm.heightPixels)
        }
    }

    private fun jsNum(v: Float): Float = if (v.isFinite()) v else 0f

    private fun evalShellEvent(event: String) {
        web.evaluateJavascript(
            "window.__pet && window.__pet.onShellEvent('$event');",
            null,
        )
    }

    private fun evalJs(js: String) {
        if (!windowAttached) return
        try {
            web.evaluateJavascript(js, null)
        } catch (_: Exception) {
        }
    }
}
