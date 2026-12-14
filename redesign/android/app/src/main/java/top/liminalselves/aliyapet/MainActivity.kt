package top.liminalselves.aliyapet

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.view.animation.AccelerateInterpolator
import android.view.animation.DecelerateInterpolator
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.math.roundToInt

class MainActivity : AppCompatActivity(), ShellBridge.Host {
    companion object {
        @Volatile var exitRequested = false
        @Volatile var isForeground = false
            private set
    }

    private var web: WebView? = null
    private lateinit var root: FrameLayout
    private lateinit var menuBtn: android.widget.ImageButton
    private var loader: View? = null
    private val hideLoaderTask = Runnable { hideLoader() }
    private val releaseBgWebTask = Runnable { releaseBackgroundWeb() }
    private val pages = mutableListOf<WebView>()
    private var pendingOverlay = false
    private var menuHost: FrameLayout? = null
    private var menuScrim: View? = null
    private var menuSheet: MenuSheetLayout? = null
    private var menuOpen = false
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    /** 本次选择器里相机的输出文件；用户选了拍照且成功时作为结果交回网页。 */
    private var cameraOutput: java.io.File? = null
    private var downloadBytes: ByteArray? = null
    private val saveFile = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val bytes = downloadBytes
        downloadBytes = null
        val uri = result.data?.data
        if (result.resultCode == RESULT_OK && uri != null && bytes != null) {
            Thread {
                val success = runCatching {
                    val output = contentResolver.openOutputStream(uri) ?: error("No output stream")
                    output.use { it.write(bytes) }
                }.isSuccess
                runOnUiThread {
                    Toast.makeText(this, if (success) R.string.toast_file_saved else R.string.toast_file_failed, Toast.LENGTH_LONG).show()
                }
            }.start()
        }
    }
    private val filePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val camera = cameraOutput
        cameraOutput = null
        val picked = WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        // 相机不回传 data（结果写在 EXTRA_OUTPUT）：选图结果为空且拍照文件有内容即为拍照。
        val value = when {
            picked != null && picked.isNotEmpty() -> picked
            result.resultCode == RESULT_OK && camera != null && camera.length() > 0 ->
                arrayOf(androidx.core.content.FileProvider.getUriForFile(this, "$packageName.files", camera))
            else -> null
        }
        if (value == null) camera?.delete()
        fileCallback?.onReceiveValue(value)
        fileCallback = null
    }
    private val overlayPermission = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        if (pendingOverlay && Settings.canDrawOverlays(this)) enterOverlay()
        else if (pendingOverlay) Toast.makeText(this, R.string.toast_need_overlay_permission, Toast.LENGTH_LONG).show()
        pendingOverlay = false
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        exitRequested = false
        val density = resources.displayMetrics.density
        root = FrameLayout(this)
        menuBtn = android.widget.ImageButton(this).apply {
            setImageResource(R.drawable.ic_menu_dots)
            scaleType = android.widget.ImageView.ScaleType.CENTER
            setPadding(0, 0, 0, 0)
            minimumWidth = 0
            minimumHeight = 0
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.fab_circle)
            contentDescription = getString(R.string.menu_title)
            setOnClickListener { showMenuSheet() }
        }
        val size = (44 * density).roundToInt()
        root.addView(menuBtn, FrameLayout.LayoutParams(size, size, Gravity.TOP or Gravity.END).apply {
            topMargin = (10 * density).roundToInt()
            marginEnd = (12 * density).roundToInt()
        })
        attachMainWeb()
        setContentView(root)
        buildMenuSheet()
        androidx.core.view.WindowCompat.setDecorFitsSystemWindows(window, false)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            insets
        }
        androidx.core.view.WindowInsetsControllerCompat(window, root).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        @Suppress("DEPRECATION")
        run {
            if (Build.VERSION.SDK_INT >= 29) {
                window.isStatusBarContrastEnforced = false
                window.isNavigationBarContrastEnforced = false
            }
            window.statusBarColor = Color.TRANSPARENT
            window.navigationBarColor = Color.TRANSPARENT
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (menuOpen) { hideMenuSheet(); return }
                if (ViewCompat.getRootWindowInsets(root)?.isVisible(WindowInsetsCompat.Type.ime()) == true) {
                    androidx.core.view.WindowInsetsControllerCompat(window, root).hide(WindowInsetsCompat.Type.ime())
                    return
                }
                val current = pages.lastOrNull() ?: web
                if (current == null) {
                    if (pages.isNotEmpty()) closePage() else moveTaskToBack(true)
                    return
                }
                current.evaluateJavascript("""
                    (() => {
                        const dialog = document.querySelector('dialog[open]');
                        if (dialog) { if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close(); return true; }
                        return window.__pet?.handleBack?.() ?? false;
                    })()
                """.trimIndent()) { handled ->
                    if (isFinishing || isDestroyed) return@evaluateJavascript
                    if (handled != "true") {
                        if (pages.isNotEmpty()) closePage() else moveTaskToBack(true)
                    }
                }
            }
        })
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 100)
        }
    }

    /** 启动遮罩：主题底色 + 强调色细圈 + 一行提示，模型首帧画出后淡出。 */
    private fun createLoader(): View {
        val density = resources.displayMetrics.density
        val box = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(ContextCompat.getColor(this@MainActivity, R.color.pet_background))
            isClickable = true
        }
        val spinner = android.widget.ProgressBar(this).apply {
            isIndeterminate = true
            indeterminateTintList = android.content.res.ColorStateList.valueOf(
                ContextCompat.getColor(this@MainActivity, R.color.pet_accent))
        }
        val size = (32 * density).roundToInt()
        box.addView(spinner, android.widget.LinearLayout.LayoutParams(size, size))
        box.addView(android.widget.TextView(this).apply {
            setText(R.string.loading_pet)
            setTextColor(ContextCompat.getColor(this@MainActivity, R.color.pet_muted))
            textSize = 13f
        }, android.widget.LinearLayout.LayoutParams(-2, -2).apply { topMargin = (14 * density).roundToInt() })
        return box
    }

    /** 创建并挂载主界面 WebView 与启动遮罩（位于 menuBtn 之下）。 */
    private fun attachMainWeb() {
        if (web != null) return
        val view = createWebView()
        view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        web = view
        root.addView(view, 0, FrameLayout.LayoutParams(-1, -1))
        loader?.let {
            it.animate().cancel()
            root.removeView(it)
        }
        val mask = createLoader()
        loader = mask
        root.addView(mask, 1, FrameLayout.LayoutParams(-1, -1))
        // 菜单键在遮罩之上：启动期间先藏起，与角色一起随遮罩淡出出现。
        menuBtn.animate().cancel()
        menuBtn.alpha = 0f
        menuBtn.isEnabled = false
        // 兜底：前端异常未上报 pet-ready 时也不能永远盖住页面（启动故障提示在网页里）。
        root.removeCallbacks(hideLoaderTask)
        root.postDelayed(hideLoaderTask, LOADER_TIMEOUT_MS)
        view.loadUrl(PetWebViewFactory.PET_URL)
    }

    /** 进入悬浮窗后释放后台主界面的重资源 Live2D WebView，降低常驻内存与切大 App 时的换页卡顿。 */
    private fun releaseBackgroundWeb() {
        if (isForeground || isFinishing || isDestroyed || isChangingConfigurations) return
        if (fileCallback != null || downloadBytes != null || pendingOverlay || pages.isNotEmpty()) return
        val view = web ?: return
        web = null
        root.removeCallbacks(hideLoaderTask)
        loader?.let {
            it.animate().cancel()
            root.removeView(it)
        }
        loader = null
        root.removeView(view)
        view.destroy()
    }

    private fun hideLoader() {
        root.removeCallbacks(hideLoaderTask)
        val view = loader ?: return
        loader = null
        view.animate().alpha(0f).setDuration(PAGE_IN_MS)
            .withEndAction { root.removeView(view) }
            .start()
        menuBtn.isEnabled = true
        if (pages.isEmpty()) menuBtn.animate().alpha(1f).setDuration(PAGE_IN_MS).start()
    }

    private fun createWebView(): WebView = PetWebViewFactory.create(this, ShellBridge(this), chooseFiles = { callback, params ->
        fileCallback?.onReceiveValue(null)
        fileCallback = callback
        try {
            filePicker.launch(fileChooserIntent(params))
        } catch (_: android.content.ActivityNotFoundException) {
            fileCallback?.onReceiveValue(null)
            fileCallback = null
            cameraOutput = null
            Toast.makeText(this, R.string.toast_no_file_picker, Toast.LENGTH_LONG).show()
        }
    })

    /** 图片类选择：系统选择器里同时提供「相机」与相册/文件；其他类型保持系统默认选择器。 */
    private fun fileChooserIntent(params: WebChromeClient.FileChooserParams): Intent {
        val base = params.createIntent()
        val types = params.acceptTypes.filter { it.isNotBlank() }
        val imageOnly = types.isNotEmpty() && types.all { it.startsWith("image/") }
        cameraOutput?.delete()
        cameraOutput = null
        if (!imageOnly) return base
        val capture = Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE)
        if (capture.resolveActivity(packageManager) == null) return base
        val dir = java.io.File(cacheDir, "camera").apply { mkdirs() }
        // 清掉上次遗留的拍照文件，cache 目录不累积。
        dir.listFiles()?.forEach { it.delete() }
        val file = java.io.File(dir, "photo-${System.currentTimeMillis()}.jpg")
        val uri = androidx.core.content.FileProvider.getUriForFile(this, "$packageName.files", file)
        capture.putExtra(android.provider.MediaStore.EXTRA_OUTPUT, uri)
        capture.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        cameraOutput = file
        val gallery = Intent(Intent.ACTION_GET_CONTENT).apply {
            type = "image/*"
            addCategory(Intent.CATEGORY_OPENABLE)
        }
        return Intent.createChooser(gallery, getString(R.string.chooser_image)).apply {
            putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(capture))
        }
    }

    override fun onStart() {
        super.onStart()
        isForeground = true
        exitRequested = false
        root.removeCallbacks(releaseBgWebTask)
        PetOverlayService.stop(this)
        if (web == null) attachMainWeb()
        web?.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
    }

    override fun onResume() {
        super.onResume()
        web?.onResume()
        web?.evaluateJavascript("window.__pet?.onShellEvent('resume')", null)
        (pages.lastOrNull() ?: web)?.let {
            it.onResume()
            it.evaluateJavascript("window.dispatchEvent(new Event('focus'))", null)
        }
    }

    override fun onStop() {
        super.onStop()
        isForeground = false
        // 退后台时菜单直接收起（不播动画），回来不残留半透明遮罩。
        if (menuOpen) { menuSheet?.animate()?.cancel(); menuSheet?.translationY = (menuSheet?.height ?: 0).toFloat(); finishMenuHidden() }
        web?.evaluateJavascript("window.__pet?.onShellEvent('pause')", null)
        web?.onPause()
        web?.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_WAIVED, false)
        pages.forEach { it.onPause() }
        if (!exitRequested && !isChangingConfigurations && ShellPrefs.getOverlayOnExit(this) && Settings.canDrawOverlays(this)) {
            PetOverlayService.start(this)
            root.removeCallbacks(releaseBgWebTask)
            root.postDelayed(releaseBgWebTask, BG_WEB_RELEASE_MS)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.data?.scheme == "aliyapet" || intent.getBooleanExtra("openMain", false)) closeAllPages()
    }

    override fun onDestroy() {
        root.removeCallbacks(releaseBgWebTask)
        root.removeCallbacks(hideLoaderTask)
        fileCallback?.onReceiveValue(null)
        fileCallback = null
        pages.forEach { root.removeView(it); it.destroy() }
        pages.clear()
        web?.let {
            root.removeView(it)
            it.destroy()
        }
        web = null
        super.onDestroy()
    }

    /**
     * 子页面（设置/记录）从右侧滑入、返回时滑出（系统导航的标准方向）。
     * 新页先完全不透明盖住下层再开始位移，避免透明 WebView 首帧露出桌宠闪一下；
     * 下层页面在滑入结束后才隐藏，滑出开始前先恢复可见。
     */
    private fun openPage(url: String) {
        val current = pages.lastOrNull()
        if (current?.tag == url) return
        val page = createWebView()
        page.tag = url
        page.setBackgroundColor(ContextCompat.getColor(this, R.color.pet_background))
        pages.add(page)
        root.addView(page, FrameLayout.LayoutParams(-1, -1))
        page.loadUrl(url)
        hideMenuButton()
        val width = root.width.takeIf { it > 0 } ?: resources.displayMetrics.widthPixels
        page.translationX = width * 0.28f
        page.alpha = 0f
        page.animate()
            .translationX(0f).alpha(1f)
            .setDuration(PAGE_IN_MS)
            .setInterpolator(DecelerateInterpolator(2f))
            .withEndAction {
                if (pages.lastOrNull() !== page) return@withEndAction
                // 首个辅助页盖住的是桌宠：停掉它的渲染循环，否则 WebGL 在不可见的页面下继续 30fps 空转。
                if (current == null) web?.evaluateJavascript("window.__pet?.onShellEvent('covered')", null)
                current?.visibility = View.INVISIBLE
                current?.onPause()
            }
            .start()
    }

    private fun closePage(animate: Boolean = true) {
        val page = pages.removeLastOrNull() ?: return
        val current = pages.lastOrNull() ?: web
        if (pages.isEmpty()) web?.evaluateJavascript("window.__pet?.onShellEvent('uncovered')", null)
        current?.visibility = View.VISIBLE
        current?.onResume()
        current?.requestFocus()
        current?.evaluateJavascript("window.dispatchEvent(new Event('focus'))", null)
        if (pages.isEmpty()) showMenuButton()
        val finish = { root.removeView(page); page.destroy() }
        if (!animate) { page.animate().cancel(); finish(); return }
        page.animate().cancel()
        page.animate()
            .translationX(page.width * 0.22f).alpha(0f)
            .setDuration(PAGE_OUT_MS)
            .setInterpolator(AccelerateInterpolator(1.5f))
            .withEndAction(finish)
            .start()
    }

    private fun closeAllPages() {
        // 多层一起关：只给最上层播滑出，其余直接移除，避免层层叠播。
        while (pages.size > 1) closePage(animate = false)
        closePage()
    }

    private fun hideMenuButton() {
        menuBtn.animate().cancel()
        menuBtn.animate().alpha(0f).setDuration(PAGE_OUT_MS).withEndAction { menuBtn.visibility = View.GONE }.start()
    }

    private fun showMenuButton() {
        menuBtn.animate().cancel()
        menuBtn.visibility = View.VISIBLE
        menuBtn.animate().alpha(1f).setDuration(PAGE_IN_MS).start()
    }

    /**
     * 底部菜单：启动时一次建好、常驻在本窗口顶层（INVISIBLE 也参与布局，首开即知高度）。
     * 不再每次新建 Dialog 窗口：新窗口要 inflate、建 surface、走合成器窗口动画与 dim，
     * 在 WebGL 页面同时出帧时首帧掉帧明显。现在只动 translationY/alpha，动画期间开硬件层。
     */
    private fun buildMenuSheet() {
        val density = resources.displayMetrics.density
        val host = FrameLayout(this).apply { visibility = View.INVISIBLE }
        val scrim = View(this).apply {
            setBackgroundColor(Color.argb((255 * MENU_SCRIM_ALPHA).roundToInt(), 0, 0, 0))
            alpha = 0f
            isClickable = true
            setOnClickListener { hideMenuSheet() }
        }
        val sheet = layoutInflater.inflate(R.layout.menu_sheet, host, false) as MenuSheetLayout
        host.addView(scrim, FrameLayout.LayoutParams(-1, -1))
        host.addView(sheet, FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM))
        // 盖在 decor 上而非 root 内：root 的系统栏 padding 不影响它，面板一直铺到导航栏下面。
        (window.decorView as ViewGroup).addView(host, ViewGroup.LayoutParams(-1, -1))
        ViewCompat.setOnApplyWindowInsetsListener(sheet) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            v.setPadding(v.paddingLeft, v.paddingTop, v.paddingRight, (12 * density).roundToInt() + bars.bottom)
            insets
        }
        sheet.onDragProgress = { p -> scrim.alpha = (1f - p).coerceIn(0f, 1f) }
        sheet.onDismissed = { finishMenuHidden() }
        mapOf(
            R.id.menu_settings to "open-settings",
            R.id.menu_chat to "open-chat",
            R.id.menu_records to "open-records",
            R.id.menu_overlay to "enter-overlay",
            R.id.menu_about to "open-about",
            R.id.menu_quit to "exit"
        ).forEach { (id, action) ->
            sheet.findViewById<View>(id).setOnClickListener { hideMenuSheet(); shellAction(action) }
        }
        menuHost = host
        menuScrim = scrim
        menuSheet = sheet
    }

    private fun showMenuSheet() {
        val host = menuHost ?: return
        val sheet = menuSheet ?: return
        val scrim = menuScrim ?: return
        if (menuOpen) return
        menuOpen = true
        sheet.resetState()
        scrim.animate().cancel()
        val from = sheet.height.takeIf { it > 0 }?.toFloat() ?: resources.displayMetrics.heightPixels.toFloat()
        if (host.visibility != View.VISIBLE) sheet.translationY = from
        host.visibility = View.VISIBLE
        scrim.animate().alpha(1f).setDuration(MENU_IN_MS).setInterpolator(DecelerateInterpolator(1.5f)).start()
        sheet.animate().translationY(0f).setDuration(MENU_IN_MS)
            .setInterpolator(DecelerateInterpolator(2.2f)).setUpdateListener(null).withLayer().start()
    }

    private fun hideMenuSheet() {
        val sheet = menuSheet ?: return
        val scrim = menuScrim ?: return
        if (!menuOpen) return
        menuOpen = false
        scrim.animate().cancel()
        scrim.animate().alpha(0f).setDuration(MENU_OUT_MS).setInterpolator(AccelerateInterpolator(1.2f)).start()
        sheet.animate().translationY(sheet.height.toFloat()).setDuration(MENU_OUT_MS)
            .setInterpolator(AccelerateInterpolator(1.5f)).setUpdateListener(null).withLayer()
            .withEndAction { if (!menuOpen) menuHost?.visibility = View.INVISIBLE }
            .start()
    }

    /** 下拉关闭：面板自己已滑出，这里只收尾遮罩与可见性。 */
    private fun finishMenuHidden() {
        menuOpen = false
        menuScrim?.animate()?.cancel()
        menuScrim?.alpha = 0f
        menuHost?.visibility = View.INVISIBLE
    }

    private fun enterOverlay() {
        if (Settings.canDrawOverlays(this)) {
            ShellPrefs.setOverlayOnExit(this, true)
            moveTaskToBack(true)
        } else {
            pendingOverlay = true
            Toast.makeText(this, R.string.toast_need_overlay_permission, Toast.LENGTH_LONG).show()
            try {
                overlayPermission.launch(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
            } catch (_: android.content.ActivityNotFoundException) {
                pendingOverlay = false
                Toast.makeText(this, R.string.toast_need_overlay_permission, Toast.LENGTH_LONG).show()
            }
        }
    }

    override fun metricsJson(): String {
        val dm = resources.displayMetrics
        val d = dm.density
        val w = dm.widthPixels / d
        val h = dm.heightPixels / d
        return "{\"density\":$d,\"screenW\":$w,\"screenH\":$h,\"winX\":0,\"winY\":0,\"winW\":$w,\"winH\":$h}"
    }

    override fun openUrl(url: String) = ShellBridgeHostDefaults.openUrl(this, url)
    override fun vibrate(durationMs: Int, amplitude: Int) {
        if (isForeground) ShellBridgeHostDefaults.vibrate(this, durationMs, amplitude)
    }
    override fun isOverlayGranted(): Boolean = Settings.canDrawOverlays(this)
    override fun setAutoStart(on: Boolean) = ShellPrefs.setAutoStart(this, on)
    override fun isAutoStart(): Boolean = ShellPrefs.getAutoStart(this)
    override fun setPref(key: String, value: String) = ShellPrefs.setPref(this, key, value)
    override fun getPref(key: String): String = ShellPrefs.getPref(this, key)
    override fun setPetDisplay(opacity: Float, fullClickThrough: Boolean) {
        // Activity remains interactive: only remember settings for the next overlay service.
        ShellPrefs.setPetDisplay(this, PetDisplaySettings.normalized(opacity, fullClickThrough))
    }
    override fun notifySettings(json: String) {
        web?.evaluateJavascript("window.__applySettingsFromAndroid?.(($json))", null)
    }
    override fun notifyPetAction(json: String) {
        web?.evaluateJavascript("window.__pet?.onShellAction($json)", null)
    }

    override fun saveDownload(name: String, mime: String, base64: String) {
        if (downloadBytes != null) return
        try {
            downloadBytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
            saveFile.launch(Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(mime.substringBefore(';').ifBlank { "application/octet-stream" })
                .putExtra(Intent.EXTRA_TITLE, name.substringAfterLast('/').ifBlank { "aliya-export.json" }))
        } catch (_: Exception) {
            downloadBytes = null
            Toast.makeText(this, R.string.toast_file_failed, Toast.LENGTH_LONG).show()
        }
    }

    override fun shellAction(action: String) {
        when (action) {
            "pet-ready" -> hideLoader()
            "back" -> closePage()
            "open-main" -> closeAllPages()
            "open-chat" -> {
                closeAllPages()
                web?.evaluateJavascript("window.__pet?.onShellAction({action:'open-chat'})", null)
            }
            "open-records" -> openPage(PetWebViewFactory.RECORDS_URL)
            "open-settings" -> openPage(PetWebViewFactory.SETTINGS_URL)
            "open-session-control" -> openPage("${PetWebViewFactory.SETTINGS_URL}#session-control")
            "open-about" -> openPage("${PetWebViewFactory.SETTINGS_URL}#about")
            "enter-overlay" -> enterOverlay()
            "exit" -> {
                exitRequested = true
                PetOverlayService.stop(this)
                finishAndRemoveTask()
            }
            "open-overlay-settings" -> ShellBridgeHostDefaults.openOverlaySettings(this)
        }
    }
}

private const val PAGE_IN_MS = 240L
private const val PAGE_OUT_MS = 180L
private const val MENU_IN_MS = 280L
private const val MENU_OUT_MS = 200L
private const val MENU_SCRIM_ALPHA = 0.35f
private const val LOADER_TIMEOUT_MS = 15_000L
private const val BG_WEB_RELEASE_MS = 1_500L

object ShellBridgeHostDefaults {
    fun openUrl(ctx: android.content.Context, url: String) {
        val uri = Uri.parse(url)
        if (uri.scheme !in listOf("http", "https")) return
        try {
            val intent = Intent(Intent.ACTION_VIEW, uri)
            if (ctx !is android.app.Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(intent)
        } catch (_: android.content.ActivityNotFoundException) {
            Toast.makeText(ctx, R.string.toast_no_browser, Toast.LENGTH_LONG).show()
        }
    }

    fun openOverlaySettings(ctx: android.content.Context) {
        try {
            ctx.startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${ctx.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: android.content.ActivityNotFoundException) {
            Toast.makeText(ctx, R.string.toast_need_overlay_permission, Toast.LENGTH_LONG).show()
        }
    }

    fun vibrate(ctx: android.content.Context, durationMs: Int, amplitude: Int) {
        val vibrator = if (Build.VERSION.SDK_INT >= 31) {
            ctx.getSystemService(android.os.VibratorManager::class.java)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            ctx.getSystemService(android.os.Vibrator::class.java)
        } ?: return
        if (!vibrator.hasVibrator()) return
        val hasAmp = vibrator.hasAmplitudeControl()
        val ms = durationMs.coerceIn(1, 200).toLong().let { if (hasAmp) it else it.coerceAtLeast(12L) }
        val amp = if (amplitude > 0 && hasAmp) {
            amplitude.coerceIn(1, 255)
        } else {
            android.os.VibrationEffect.DEFAULT_AMPLITUDE
        }
        val effect = android.os.VibrationEffect.createOneShot(ms, amp)
        runCatching {
            if (Build.VERSION.SDK_INT >= 33) {
                val attrs = android.os.VibrationAttributes.Builder()
                    .setUsage(android.os.VibrationAttributes.USAGE_TOUCH)
                    .build()
                vibrator.vibrate(effect, attrs)
            } else {
                @Suppress("DEPRECATION")
                val audioAttrs = android.media.AudioAttributes.Builder()
                    .setUsage(android.media.AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
                    .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                @Suppress("DEPRECATION")
                vibrator.vibrate(effect, audioAttrs)
            }
        }
    }
}
