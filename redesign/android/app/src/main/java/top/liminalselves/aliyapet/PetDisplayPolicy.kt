package top.liminalselves.aliyapet

/** Display settings affect only the character overlay, never Activity or dialogue windows. */
internal data class PetDisplaySettings(val opacity: Float = 100f, val fullClickThrough: Boolean = false) {
    val ignoresTouch: Boolean get() = fullClickThrough || opacity == 0f

    companion object {
        fun normalized(opacity: Float, fullClickThrough: Boolean) = PetDisplaySettings(
            if (opacity.isFinite()) opacity.coerceIn(0f, 100f) else 100f,
            fullClickThrough
        )
    }
}

internal object PetDisplayPolicy {
    fun notTouchable(settings: PetDisplaySettings, temporaryPassThrough: Boolean): Boolean =
        settings.ignoresTouch || temporaryPassThrough

    /**
     * Android 悬浮窗由原生 WINDOW alpha 承担透明度（避免与 CSS opacity 叠加二次变暗），
     * 同时不改动 WebGL 像素 alpha 掩码。
     *
     * 正常可交互模式下严格按用户设定的透明度渲染（默认 100% 保持 alpha = 1f，不强制变半透明）；
     * 仅在完全穿透 / 旧系统临时穿透（FLAG_NOT_TOUCHABLE）时，于 Android 12+ (API 31+)
     * 钳制到系统允许的最大遮挡透明度（拿不到合法上限时 fail-closed 为 0，避免形成隐形触摸墙）。
     */
    fun windowAlpha(settings: PetDisplaySettings, temporaryPassThrough: Boolean,
                    sdkInt: Int, maximumObscuringOpacity: Float?): Float {
        if (settings.opacity == 0f) return 0f
        val userAlpha = (settings.opacity / 100f).coerceIn(0f, 1f)
        if (sdkInt < 31 || !notTouchable(settings, temporaryPassThrough)) return userAlpha
        val validLimit = maximumObscuringOpacity?.takeIf { it.isFinite() && it in 0f..1f }
        return if (validLimit != null) minOf(userAlpha, validLimit) else 0f
    }

    /** 独立不可触摸浮层（台词气泡、弹球计分浮标）在 Android 12+ 同样须满足遮挡透明度上限。 */
    fun passiveOverlayAlpha(sdkInt: Int, maximumObscuringOpacity: Float?): Float {
        if (sdkInt < 31) return 1f
        return maximumObscuringOpacity?.takeIf { it.isFinite() && it in 0f..1f } ?: 0f
    }
}
