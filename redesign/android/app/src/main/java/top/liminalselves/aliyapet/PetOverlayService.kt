package top.liminalselves.aliyapet

import android.animation.ValueAnimator
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.Region
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.view.Choreographer
import android.view.Display
import android.view.Gravity
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.animation.PathInterpolator
import android.view.WindowManager
import android.webkit.WebView
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import kotlin.math.roundToInt

/**
 * 悬浮窗模式：前台服务 + WindowManager 透明 WebView。
 *
 * 拖动走悬浮窗标准方案：壳侧 OnTouchListener 超阈值后按 rawX/rawY 直接
 * updateViewLayout 搬运窗口（聊天头同款），全程不进 JS——没有 IPC 延迟、
 * 没有量化跳格，手指永远压在窗口上（触摸流不被下层抢走）。
 * 点击/抚摸仍交给前端（DOWN 先放行，未超阈值的事件流完整留给 WebView）。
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

        /** Android 12L 及以下兼容路径：透明区穿透后恢复可触摸的延迟。 */
        private const val PASS_THROUGH_MS = 350L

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
    private var screenOff = false
    private val wm: WindowManager
        get() = getSystemService(WINDOW_SERVICE) as WindowManager
    private val density: Float
        get() = resources.displayMetrics.density
    private val appIconLarge: Bitmap by lazy { appIconBitmap() }

    // ---------- 原生拖动 ----------
    /** 拖动进行中：窗口由壳搬运，前端 setWindowRect 一律忽略。 */
    @Volatile private var nativeDragging = false
    /** 前端手势是抚摸/命中互动（DOWN 落在头部抚摸区或互动区）：壳不得拖动。 */
    @Volatile private var jsInteracting = false
    private var dragPointerId = -1
    private var dragStartRawX = 0f
    private var dragStartRawY = 0f
    private var dragDownLocalX = 0f
    private var dragDownLocalY = 0f
    private var dragStartParamX = 0
    private var dragStartParamY = 0
    private val touchSlop by lazy { ViewConfiguration.get(this).scaledTouchSlop }
    private var tapCandidate = false
    private var lastTapAt = 0L
    private var lastTapX = 0f
    private var lastTapY = 0f
    private var openingMain = false
    private val dragVelocity = OverlayDragVelocity()
    private var dragLastVelocityEmitMs = 0L
    private var gesturePhase = OverlayGesturePolicy.Phase.VOID
    private var gestureDownTime = 0L
    private var windowAttached = false
    /** 贴边归位动画（原生驱动，与 tokens.css --al-ease 同一条曲线）。 */
    private var snapAnimator: ValueAnimator? = null

    // ---------- 弹球模式原生高刷与 Choreographer 同步 ----------
    private val mainHandler = Handler(Looper.getMainLooper())
    private val pinballLock = Any()
    private val pinballSyncGate = PinballSyncGate()
    private var pinballDragEpoch = 0L
    private var pinballSnapActive = false
    private var pinballSnapXCss = 0f
    private var pinballSnapYCss = 0f
    private var pinballSnapWCss = 0f
    private var pinballSnapHCss = 0f
    private var pinballSnapVxCss = 0f
    private var pinballSnapVyCss = 0f
    private var pinballMinXCss = 0f
    private var pinballMaxXCss = 0f
    private var pinballMinYCss = 0f
    private var pinballMaxYCss = 0f
    private var pinballSnapTimeNs = 0L
    private var pinballSyncPosted = false
    private var pinballLoopRunning = false
    private var highRefreshActive = false

    private val pinballFrameCallback = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
            if (!pinballLoopRunning || !windowAttached || screenOff || nativeDragging || displaySettings.ignoresTouch) {
                pinballLoopRunning = false
                return
            }
            val snapActive: Boolean
            val x0: Float
            val y0: Float
            val vx: Float
            val vy: Float
            val minX: Float
            val maxX: Float
            val minY: Float
            val maxY: Float
            val snapNs: Long
            synchronized(pinballLock) {
                snapActive = pinballSnapActive
                x0 = pinballSnapXCss
                y0 = pinballSnapYCss
                vx = pinballSnapVxCss
                vy = pinballSnapVyCss
                minX = pinballMinXCss
                maxX = pinballMaxXCss
                minY = pinballMinYCss
                maxY = pinballMaxYCss
                snapNs = pinballSnapTimeNs
            }
            if (!snapActive) {
                pinballLoopRunning = false
                return
            }
            val elapsedSec = ((frameTimeNanos - snapNs) / 1_000_000_000f)
                .coerceIn(0f, PinballMotionStepper.MAX_EXTRAPOLATE_SEC)
            val next = PinballMotionStepper.extrapolate(
                x0, y0, vx, vy, minX, maxX, minY, maxY, elapsedSec,
            )
            val d = density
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

    // ---------- 像素掩码穿透 ----------
    private data class HitMask(val cols: Int, val rows: Int, val data: ByteArray)
    // Publish dimensions and pixels together across the bridge and touch threads.
    @Volatile private var hitMask: HitMask? = null
    /** Android 12L 及以下兼容路径：穿透期间忽略 DOWN 命中测试。 */
    @Volatile private var passThrough = false
    private var displaySettings = PetDisplaySettings()
    private var maximumObscuringOpacity: Float? = null
    private val restoreTouchable = Runnable {
        passThrough = false
        applyDisplayToWindow()
    }
    /** 窗外触摸上报节流（视线跟随）。 */
    private var lastOutsideTouchMs = 0L

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_SCREEN_OFF -> {
                    screenOff = true
                    if (stopPinballLoop(resetRefreshRate = true, clearSnapshot = true) && windowAttached) {
                        try {
                            updatePetWindow()
                        } catch (_: Exception) {
                        }
                    }
                    dialogueBubble?.hide()
                    pinballCatchHud?.hide()
                    web.onPause() // 暂停 WebView 渲染与 JS 定时器
                    evalShellEvent("screen-off")
                }
                Intent.ACTION_SCREEN_ON -> {
                    screenOff = false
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
        createChannel()
        startForeground(NOTIF_ID, buildNotification())
        // 无悬浮窗权限直接退出：addView 会抛异常把服务打挂（BootReceiver 自启路径也会走到这里）
        if (!Settings.canDrawOverlays(this) || MainActivity.isForeground || MainActivity.exitRequested) {
            stopSelf()
            return
        }

        val screenW = screenPhysical().first
        val screenH = screenPhysical().second
        // 默认尺寸：屏幕高的 45%（前端加载后会按 scale 设置精确尺寸）
        val winHCss = screenH / density * 0.45f
        val winWCss = winHCss * BASE_ASPECT
        var w = (winWCss * density).roundToInt()
        var h = (winHCss * density).roundToInt()

        // Restore before addView: a restarted 0%/click-through pet must never briefly intercept.
        displaySettings = ShellPrefs.getPetDisplay(this)
        if (Build.VERSION.SDK_INT >= 31) {
            maximumObscuringOpacity = try {
                getSystemService(android.hardware.input.InputManager::class.java)
                    ?.maximumObscuringOpacityForTouch
            } catch (error: RuntimeException) {
                android.util.Log.w("PetOverlayService", "Cannot read overlay touch opacity limit; pass-through pet will be hidden", error)
                null
            }
        }
        web = PetWebViewFactory.create(this, ShellBridge(this))
        web.addOnAttachStateChangeListener(object : android.view.View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: android.view.View) {
                applyTouchableRegion()
            }
            override fun onViewDetachedFromWindow(v: android.view.View) = Unit
        })
        web.addOnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
            if ((right - left) != (oldRight - oldLeft) || (bottom - top) != (oldBottom - oldTop)) {
                applyTouchableRegion()
            }
        }
        attachNativeDrag()
        params = WindowManager.LayoutParams(
            w, h,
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
            PixelFormat.TRANSLUCENT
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
        w = w.coerceAtMost(screenW); h = h.coerceAtMost(screenH)
        params.width = w; params.height = h
        applyDisplayToWindow()
        try {
            wm.addView(web, params)
            windowAttached = true
            web.post { applyTouchableRegion() }
        } catch (_: SecurityException) {
            stopSelf()
            return
        }

        registerReceiver(screenReceiver, IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
        })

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
        startForeground(NOTIF_ID, buildNotification())
        return START_STICKY
    }

    override fun onDestroy() {
        windowAttached = false
        mainHandler.removeCallbacks(pinballSyncRunnable)
        synchronized(pinballLock) { pinballSyncGate.reset() }
        stopPinballLoop(resetRefreshRate = false, clearSnapshot = true)
        dialogueBubble?.destroy()
        dialogueBubble = null
        pinballCatchHud?.destroy()
        pinballCatchHud = null
        snapAnimator?.cancel()
        snapAnimator = null
        try {
            unregisterReceiver(screenReceiver)
        } catch (_: Exception) {
        }
        try {
            wm.removeView(web)
        } catch (_: Exception) {
        }
        if (::web.isInitialized) {
            web.removeCallbacks(restoreTouchable)
            web.destroy()
        }
        super.onDestroy()
    }

    // ---------- 通知 ----------

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            val ch = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.overlay_channel_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply { description = getString(R.string.overlay_channel_desc) }
            (getSystemService(NOTIFICATION_SERVICE) as NotificationManager)
                .createNotificationChannel(ch)
        }
    }

    /** 从 Manifest 读取当前应用图标，与系统通知头部、桌面图标共用入口。 */
    private fun appIconBitmap(): Bitmap {
        // 自适应图标在 API 26+ 是 XML，只能先把 drawable 画到位图上。
        val drawable = packageManager.getApplicationIcon(applicationInfo)
        val size = 192
        val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        drawable.setBounds(0, 0, size, size)
        drawable.draw(Canvas(bitmap))
        return bitmap
    }

    private fun buildNotification(): Notification {
        val openPi = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).putExtra("openMain", true),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val quitPi = PendingIntent.getService(
            this, 1,
            Intent(this, PetOverlayService::class.java).setAction(ACTION_QUIT),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val contentPi = PendingIntent.getActivity(
            this, 2,
            Intent(this, MainActivity::class.java).putExtra("openMain", true),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            // 展开态（以及部分 OEM 的折叠态）显示应用图标，和桌面图标保持一致；
            // 小图标仍用单色字形，交给系统着色是 Android 的既定画法。
            .setLargeIcon(appIconLarge)
            .setContentTitle(getString(R.string.overlay_notif_title))
            .setContentText(getString(R.string.overlay_notif_text))
            .setContentIntent(contentPi)
            .addAction(0, getString(R.string.act_open), openPi)
            .addAction(0, getString(R.string.act_quit), quitPi)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    // ---------- ShellBridge.Host ----------

    override fun setInteracting(interacting: Boolean) {
        jsInteracting = interacting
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

    /**
     * 原生拖动（悬浮窗标准方案）+ 透明区穿透 + 窗外触摸：
     * Android 13+ 由系统 TouchableRegion 在 DOWN 前完成剪影命中；旧系统收到 DOWN 后
     * 走 NOT_TOUCHABLE 兼容路径。不透明区放行给 WebView（点击/抚摸）；位移超 touchSlop 且前端未声明
     * 互动手势时壳接管：按 raw 位移直接 updateViewLayout，事件不再透给 WebView；
     * UP/CANCEL 结束并把总位移（CSS px）回传前端做吸附/持久化。
     * ACTION_OUTSIDE（窗外触摸）节流上报前端做视线跟随。
     */
    private fun attachNativeDrag() {
        web.setOnTouchListener listener@{ _, ev ->
            // Also reject already-queued events while WindowManager applies the new flag.
            if (displaySettings.ignoresTouch) return@listener true
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    tapCandidate = false
                    if (isTransparentAt(ev.x, ev.y)) {
                        lastTapAt = 0L
                        if (Build.VERSION.SDK_INT >= 33) {
                            // API 33+ 由 TouchableRegion 在分发前过滤透明区；若因尺寸刚变更的竞态
                            // 漏入透明 DOWN，立即重设剪影并忽略本次事件，避免临时切 NOT_TOUCHABLE 导致人物闪成半透明。
                            applyTouchableRegion()
                            return@listener true
                        }
                        // 旧系统兼容：短暂放行后续触摸；已收到的 DOWN 无法重新分发给下层。
                        passThrough = true
                        applyDisplayToWindow()
                        web.removeCallbacks(restoreTouchable)
                        web.postDelayed(restoreTouchable, PASS_THROUGH_MS)
                        return@listener true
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
                        if (wasPending && gesturePhase == OverlayGesturePolicy.Phase.ARMED) beginNativeDrag(ev.eventTime)
                        if (nativeDragging) {
                            val d = density.coerceAtLeast(1f)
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
                                evalJs("window.__pet?.onNativeDragMove?.(${jsNum(dragVelocity.vxCss)}, ${jsNum(dragVelocity.vyCss)}, ${jsNum(emitDtSec)});")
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
                    // 多指不是拖动：未接管前作废本次手势，已在拖动的继续由首指驱动。
                    if (gesturePhase == OverlayGesturePolicy.Phase.PENDING) gesturePhase = OverlayGesturePolicy.Phase.VOID
                    false
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    val upDx = ev.rawX - dragStartRawX
                    val upDy = ev.rawY - dragStartRawY
                    val tap = ev.actionMasked == MotionEvent.ACTION_UP && tapCandidate && !nativeDragging &&
                        OverlayGesturePolicy.isTap(gesturePhase, ev.eventTime - ev.downTime, upDx * upDx + upDy * upDy,
                            touchSlop, ViewConfiguration.getLongPressTimeout().toLong())
                    tapCandidate = false
                    gesturePhase = OverlayGesturePolicy.Phase.VOID
                    if (tap) {
                        val slop = ViewConfiguration.get(this).scaledDoubleTapSlop
                        if (lastTapAt > 0 && ev.eventTime - lastTapAt <= ViewConfiguration.getDoubleTapTimeout() &&
                            kotlin.math.hypot(ev.rawX - lastTapX, ev.rawY - lastTapY) <= slop) {
                            lastTapAt = 0L
                            openMain()
                        } else {
                            lastTapAt = ev.eventTime
                            lastTapX = ev.rawX
                            lastTapY = ev.rawY
                        }
                    } else lastTapAt = 0L
                    if (nativeDragging) {
                        nativeDragging = false
                        val d = density.coerceAtLeast(1f)
                        val dxCss = (params.x - dragStartParamX) / d
                        val dyCss = (params.y - dragStartParamY) / d
                        val upXCss = ev.x / d
                        val upYCss = ev.y / d
                        val cancelled = ev.actionMasked == MotionEvent.ACTION_CANCEL
                        if (!cancelled && ev.eventTime > dragVelocity.lastTimeMs &&
                            (ev.rawX != dragVelocity.lastRawX || ev.rawY != dragVelocity.lastRawY)
                        ) {
                            dragVelocity.addSample(ev.rawX, ev.rawY, ev.eventTime, d)
                        }
                        val (releaseVx, releaseVy) = dragVelocity.releaseVelocity(ev.eventTime, cancelled)
                        val maxSpeed = dragVelocity.maxSpeedCss
                        evalJs("window.AndroidShell?.ackNativeDragEnd?.($pinballDragEpoch); window.__pet?.onNativeDragEnd(${jsNum(dxCss)}, ${jsNum(dyCss)}, ${jsNum(maxSpeed)}, $cancelled, ${jsNum(upXCss)}, ${jsNum(upYCss)}, ${jsNum(releaseVx)}, ${jsNum(releaseVy)});")
                        true
                    } else {
                        false
                    }
                }
                MotionEvent.ACTION_OUTSIDE -> {
                    // 窗外触摸（桌面任意处点按）：上报前端，角色视线跟到触点
                    val now = android.os.SystemClock.uptimeMillis()
                    if (now - lastOutsideTouchMs > 120) {
                        lastOutsideTouchMs = now
                        val xCss = ev.rawX / density
                        val yCss = ev.rawY / density
                        evalJs("window.__pet && window.__pet.onOutsideTouch && window.__pet.onOutsideTouch(${jsNum(xCss)}, ${jsNum(yCss)});")
                    }
                    false
                }
                else -> false
            }
        }
    }

    /**
     * 壳接管拖动：先补发 CANCEL 给 WebView——DOWN 已透传给前端，若不补 CANCEL，
     * JS 的 pointerdown 永远收不到配对结束，按下/互动状态卡死。须在 nativeDragging
     * 置 true 之前发，否则后续分支返回 true 会把 CANCEL 也吞掉。
     */
    private fun beginNativeDrag(eventTime: Long) {
        val cancel = MotionEvent.obtain(gestureDownTime, eventTime, MotionEvent.ACTION_CANCEL, 0f, 0f, 0)
        web.dispatchTouchEvent(cancel)
        cancel.recycle()
        // 拖动从接管时的窗口与指针起算；归位途中被抓起则停在当前位置接着拖，不跳。
        pinballDragEpoch = synchronized(pinballLock) { pinballSyncGate.onDragStart() }
        if (stopPinballLoop(resetRefreshRate = true, clearSnapshot = true) && windowAttached) {
            try {
                updatePetWindow()
            } catch (_: Exception) {
            }
        }
        if (snapAnimator != null) cancelSnapAnimation(notify = true)
        dragStartParamX = params.x
        dragStartParamY = params.y
        dragStartRawX = dragVelocity.lastRawX
        dragStartRawY = dragVelocity.lastRawY
        dragLastVelocityEmitMs = eventTime
        nativeDragging = true
        val downXCss = dragDownLocalX / density.coerceAtLeast(1f)
        val downYCss = dragDownLocalY / density.coerceAtLeast(1f)
        evalJs("window.__pet && window.__pet.onNativeDragStart && window.__pet.onNativeDragStart(${jsNum(downXCss)}, ${jsNum(downYCss)});")
    }

    /** 事件坐标（窗口内物理 px）是否落在角色透明像素上。无掩码时保守视为不透明。 */
    private fun isTransparentAt(xPhys: Float, yPhys: Float): Boolean {
        if (passThrough) return false
        val mask = hitMask ?: return false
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
    private fun applyTouchableRegion() {
        if (Build.VERSION.SDK_INT < 33 || !windowAttached) return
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

    override fun setPetDisplay(opacity: Float, fullClickThrough: Boolean) {
        val next = PetDisplaySettings.normalized(opacity, fullClickThrough)
        ShellPrefs.setPetDisplay(this, next)
        if (next.ignoresTouch && !displaySettings.ignoresTouch && windowAttached) {
            synchronized(pinballLock) { pinballSyncGate.reset() }
            stopPinballLoop(resetRefreshRate = true, clearSnapshot = true)
            // Finish an existing WebView/native gesture before suppressing all further events.
            val now = android.os.SystemClock.uptimeMillis()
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
        displaySettings = next
        // A stale legacy transparent-DOWN timeout must never turn a fully passive pet back on.
        web.removeCallbacks(restoreTouchable)
        passThrough = false
        applyDisplayToWindow()
        applyTouchableRegion()
    }

    /** Only this character window receives NOT_TOUCHABLE and the Android 12 security cap. */
    private fun applyDisplayToWindow() {
        if (!::params.isInitialized) return
        val flags = if (PetDisplayPolicy.notTouchable(displaySettings, passThrough)) {
            params.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
        } else {
            params.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv()
        }
        val alpha = PetDisplayPolicy.windowAlpha(displaySettings, passThrough,
            Build.VERSION.SDK_INT, maximumObscuringOpacity)
        val changed = flags != params.flags || alpha != params.alpha
        params.flags = flags
        params.alpha = alpha
        if (windowAttached && changed) {
            updatePetWindow()
            if (Build.VERSION.SDK_INT >= 33) web.post { applyTouchableRegion() }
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
        synchronized(pinballLock) {
            pinballSyncGate.onDragEndAck(epoch)
        }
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
        if (!xCss.isFinite() || !yCss.isFinite() || !wCss.isFinite() || !hCss.isFinite() ||
            !vxCss.isFinite() || !vyCss.isFinite() ||
            !minXCss.isFinite() || !maxXCss.isFinite() || !minYCss.isFinite() || !maxYCss.isFinite()
        ) {
            return
        }
        synchronized(pinballLock) {
            if (!pinballSyncGate.allowsSnapshot()) return
            pinballSnapActive = active
            pinballSnapXCss = xCss
            pinballSnapYCss = yCss
            pinballSnapWCss = wCss
            pinballSnapHCss = hCss
            pinballSnapVxCss = vxCss
            pinballSnapVyCss = vyCss
            pinballMinXCss = minXCss
            pinballMaxXCss = maxXCss
            pinballMinYCss = minYCss
            pinballMaxYCss = maxYCss
            pinballSnapTimeNs = System.nanoTime()
            if (!pinballSyncPosted) {
                pinballSyncPosted = true
                mainHandler.post(pinballSyncRunnable)
            }
        }
    }

    private fun applyHighRefreshRate(enabled: Boolean): Boolean {
        if (!::params.isInitialized) return false
        var nextModeId = 0
        var nextRate = 0f
        if (enabled) {
            val dm = getSystemService(DisplayManager::class.java)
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

    private fun stopPinballLoop(resetRefreshRate: Boolean, clearSnapshot: Boolean): Boolean {
        pinballLoopRunning = false
        Choreographer.getInstance().removeFrameCallback(pinballFrameCallback)
        if (clearSnapshot) {
            synchronized(pinballLock) {
                pinballSnapActive = false
            }
        }
        return if (resetRefreshRate) applyHighRefreshRate(false) else false
    }

    private fun applyPinballSnapshotOnMain() {
        val allowsSnapshot: Boolean
        val snapActive: Boolean
        val xCss: Float
        val yCss: Float
        val wCss: Float
        val hCss: Float
        synchronized(pinballLock) {
            pinballSyncPosted = false
            allowsSnapshot = pinballSyncGate.allowsSnapshot()
            snapActive = pinballSnapActive && allowsSnapshot
            xCss = pinballSnapXCss
            yCss = pinballSnapYCss
            wCss = pinballSnapWCss
            hCss = pinballSnapHCss
        }
        if (!windowAttached) return
        if (!allowsSnapshot || !snapActive || screenOff || nativeDragging || displaySettings.ignoresTouch) {
            val refreshChanged = stopPinballLoop(resetRefreshRate = true, clearSnapshot = !allowsSnapshot)
            if (allowsSnapshot && !snapActive && !nativeDragging && wCss > 0f && hCss > 0f) {
                applyWindowRectPx(xCss, yCss, wCss, hCss, forceLayoutUpdate = refreshChanged)
            } else if (refreshChanged) {
                try {
                    updatePetWindow()
                } catch (_: Exception) {
                }
            }
            return
        }
        cancelSnapAnimation(notify = false)
        var needUpdate = applyHighRefreshRate(true)
        val d = density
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
        if (sizeChanged) web.post { applyTouchableRegion() }
    }

    private fun applyWindowRectPx(
        xCss: Float,
        yCss: Float,
        wCss: Float,
        hCss: Float,
        forceLayoutUpdate: Boolean = false,
    ) {
        val x = (xCss * density).roundToInt()
        val y = (yCss * density).roundToInt()
        val w = (wCss * density).roundToInt().coerceAtLeast(8)
        val h = (hCss * density).roundToInt().coerceAtLeast(8)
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
        if (sizeChanged) web.post { applyTouchableRegion() }
        // 位置持久化在前端（petX/petY 现在指角色原点而非窗口左上角）
    }

    override fun setWindowRect(xCss: Float, yCss: Float, wCss: Float, hCss: Float) {
        if (!windowAttached || nativeDragging) return
        cancelSnapAnimation(notify = false)
        val refreshChanged = stopPinballLoop(resetRefreshRate = true, clearSnapshot = true)
        applyWindowRectPx(xCss, yCss, wCss, hCss, forceLayoutUpdate = refreshChanged)
    }

    override fun animateWindowTo(xCss: Float, yCss: Float, durationMs: Int) {
        if (!windowAttached || nativeDragging) return
        cancelSnapAnimation(notify = false)
        val refreshChanged = stopPinballLoop(resetRefreshRate = true, clearSnapshot = true)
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
        val animator = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = durationMs.coerceIn(0, 1000).toLong()
            interpolator = PathInterpolator(0.2f, 0.8f, 0.2f, 1f)
            addUpdateListener {
                if (!windowAttached || snapAnimator !== it) return@addUpdateListener
                val t = it.animatedValue as Float
                params.x = (fromX + (toX - fromX) * t).roundToInt()
                params.y = (fromY + (toY - fromY) * t).roundToInt()
                try { updatePetWindow() } catch (_: Exception) {}
            }
            addListener(object : android.animation.AnimatorListenerAdapter() {
                private var cancelled = false
                override fun onAnimationCancel(animation: android.animation.Animator) { cancelled = true }
                override fun onAnimationEnd(animation: android.animation.Animator) {
                    if (snapAnimator !== animation) return
                    snapAnimator = null
                    if (!cancelled) evalJs("window.__pet && window.__pet.onNativeSnapEnd && window.__pet.onNativeSnapEnd(true);")
                }
            })
        }
        snapAnimator = animator
        animator.start()
    }

    /** 停止归位动画；notify=true 时把窗口当前位置回报前端（被抓起打断）。 */
    private fun cancelSnapAnimation(notify: Boolean) {
        val animator = snapAnimator ?: return
        snapAnimator = null
        animator.cancel()
        if (notify) {
            evalJs("window.__pet && window.__pet.onNativeSnapInterrupted && window.__pet.onNativeSnapInterrupted(${jsNum(params.x / density)}, ${jsNum(params.y / density)});")
        }
    }

    /** 前端上报像素占用掩码（0/1 字符串，cols×rows 覆盖整个窗口）。 */
    override fun setHitMask(cols: Int, rows: Int, data: String) {
        if (cols <= 0 || rows <= 0 || data.length != cols * rows) return
        val bytes = ByteArray(data.length) { if (data[it] == '1') 1 else 0 }
        val prev = hitMask
        if (prev != null && prev.cols == cols && prev.rows == rows && prev.data.contentEquals(bytes)) {
            return
        }
        val mask = HitMask(cols, rows, bytes)
        hitMask = mask
        if (Build.VERSION.SDK_INT >= 33 && ::web.isInitialized) {
            web.post {
                // 只应用最新掩码，避免 JavaBridge 连续上报时旧任务覆盖新剪影。
                if (hitMask === mask) applyTouchableRegion()
            }
        }
    }

    override fun moveWindowBy(dxCss: Float, dyCss: Float) {
        if (!windowAttached) return
        params.x += (dxCss * density).roundToInt()
        params.y += (dyCss * density).roundToInt()
        updatePetWindow()
    }

    override fun setWindowSize(wCss: Float, hCss: Float) {
        if (!windowAttached) return
        params.width = (wCss * density).roundToInt().coerceAtLeast(8)
        params.height = (hCss * density).roundToInt().coerceAtLeast(8)
        updatePetWindow()
        web.post { applyTouchableRegion() }
    }

    override fun setWindowPos(xCss: Float, yCss: Float) {
        if (!windowAttached) return
        params.x = (xCss * density).roundToInt()
        params.y = (yCss * density).roundToInt()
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
            startActivity(Intent(this, MainActivity::class.java)
                .putExtra("openMain", true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            // MainActivity.onStart owns the handoff; a blocked launch must not lose the pet.
            web.postDelayed({ openingMain = false }, 1000)
        } catch (_: Exception) {
            openingMain = false
            android.widget.Toast.makeText(this, R.string.toast_open_main, android.widget.Toast.LENGTH_LONG).show()
        }
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        if (windowAttached && highRefreshActive && applyHighRefreshRate(true)) {
            try {
                updatePetWindow()
            } catch (_: Exception) {
            }
        }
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
            "window.__pet && window.__pet.onShellEvent('$event');", null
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
