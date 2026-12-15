package top.liminalselves.aliyapet

/** Dependency-free local JVM regression checks. Run with :app:testPetDisplayPolicy. */
object PetDisplayPolicyTest {
    @JvmStatic
    fun main(args: Array<String>) {
        val smart = PetDisplaySettings.normalized(100f, false)
        check(!PetDisplayPolicy.notTouchable(smart, false))
        // Normal interactive mode must keep 100% opacity (never forced semi-transparent).
        check(PetDisplayPolicy.windowAlpha(smart, false, 36, 0.8f) == 1f)
        check(PetDisplayPolicy.windowAlpha(smart, false, 33, 0.65f) == 1f)
        check(PetDisplayPolicy.windowAlpha(smart, false, 33, null) == 1f)
        // Below 100%, user opacity applies directly to window alpha without double-dimming.
        check(PetDisplayPolicy.windowAlpha(PetDisplaySettings.normalized(75f, false), false, 36, 0.8f) == 0.75f)
        check(PetDisplayPolicy.windowAlpha(PetDisplaySettings.normalized(50f, false), false, 36, 0.8f) == 0.5f)
        check(PetDisplayPolicy.windowAlpha(PetDisplaySettings.normalized(25f, false), false, 36, 0.8f) == 0.25f)
        check(PetDisplayPolicy.windowAlpha(PetDisplaySettings.normalized(50f, false), false, 33, null) == 0.5f)
        // Android 11 and below have no untrusted-touch opacity cap.
        check(PetDisplayPolicy.windowAlpha(smart, false, 30, null) == 1f)
        check(PetDisplayPolicy.windowAlpha(PetDisplaySettings.normalized(50f, false), false, 30, null) == 0.5f)

        // 0% must never intercept, including smart mode before any JS alpha mask arrives.
        for (sdk in listOf(26, 30, 31, 32, 33, 36)) {
            for (full in listOf(false, true)) {
                val invisible = PetDisplaySettings.normalized(0f, full)
                check(PetDisplayPolicy.notTouchable(invisible, false))
                check(PetDisplayPolicy.windowAlpha(invisible, false, sdk, null) == 0f)
            }
        }

        val passive = PetDisplaySettings.normalized(100f, true)
        check(PetDisplayPolicy.notTouchable(passive, false))
        // Window-level alpha satisfies Android 12+'s untrusted-touch security policy.
        check(PetDisplayPolicy.windowAlpha(passive, false, 30, null) == 1f)
        check(PetDisplayPolicy.windowAlpha(passive, false, 31, 0.8f) == 0.8f)
        check(PetDisplayPolicy.windowAlpha(passive, false, 36, 0.65f) == 0.65f)
        check(PetDisplayPolicy.windowAlpha(PetDisplaySettings.normalized(50f, true), false, 36, 0.8f) == 0.5f)
        check(PetDisplayPolicy.windowAlpha(PetDisplaySettings.normalized(90f, true), false, 36, 0.8f) == 0.8f)

        // A legacy transparent-DOWN timer expiring cannot cancel persistent full pass-through.
        for (temporary in listOf(true, false)) {
            check(PetDisplayPolicy.notTouchable(passive, temporary))
            check(PetDisplayPolicy.windowAlpha(passive, temporary, 32, 0.8f) == 0.8f)
        }
        check(PetDisplayPolicy.notTouchable(smart, true))
        check(PetDisplayPolicy.windowAlpha(smart, true, 32, 0.8f) == 0.8f)
        check(!PetDisplayPolicy.notTouchable(smart, false))
        check(PetDisplayPolicy.windowAlpha(smart, false, 32, 0.8f) == 1f)

        // Missing, malformed, or vendor-invalid limits hide the passive overlay safely.
        for (limit in listOf(null, Float.NaN, Float.POSITIVE_INFINITY, -0.1f, 1.1f)) {
            check(PetDisplayPolicy.windowAlpha(passive, false, 31, limit) == 0f)
            check(PetDisplayPolicy.passiveOverlayAlpha(31, limit) == 0f)
        }
        check(PetDisplayPolicy.windowAlpha(passive, false, 31, 0f) == 0f)
        check(PetDisplayPolicy.windowAlpha(passive, false, 31, 1f) == 1f)
        check(PetDisplayPolicy.passiveOverlayAlpha(30, null) == 1f)
        check(PetDisplayPolicy.passiveOverlayAlpha(31, 0.8f) == 0.8f)
        check(PetDisplayPolicy.passiveOverlayAlpha(36, 0.65f) == 0.65f)

        check(PetDisplaySettings.normalized(-1f, false).opacity == 0f)
        check(PetDisplaySettings.normalized(101f, true).opacity == 100f)
        check(PetDisplaySettings.normalized(Float.NaN, false).opacity == 100f)
        check(PetDisplaySettings.normalized(Float.NEGATIVE_INFINITY, false).opacity == 100f)
        check(PetDisplaySettings.normalized(42.5f, false).opacity == 42.5f)
        // OverlayHitRegionController 维度边界与 32 位乘法溢出防护
        check(OverlayHitRegionController.isValidMaskDimensions(50, 67, 3350))
        check(!OverlayHitRegionController.isValidMaskDimensions(0, 10, 0))
        check(!OverlayHitRegionController.isValidMaskDimensions(513, 1, 513))
        check(!OverlayHitRegionController.isValidMaskDimensions(65536, 65536, 0))
        check(!OverlayHitRegionController.isValidMaskDimensions(65537, 65537, 131073))
        println("PetDisplayPolicyTest: all local JVM regression checks passed")
    }
}
