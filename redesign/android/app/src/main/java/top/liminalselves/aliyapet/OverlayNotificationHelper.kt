package top.liminalselves.aliyapet

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Build
import androidx.core.app.NotificationCompat

/** 悬浮窗前台服务的通知渠道、图标位图与常驻通知构建。 */
internal class OverlayNotificationHelper(
    private val ctx: Context,
    private val channelId: String,
    private val quitAction: String,
) {
    private val appIconLarge: Bitmap by lazy { appIconBitmap() }

    fun createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            val ch = NotificationChannel(
                channelId,
                ctx.getString(R.string.overlay_channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply { description = ctx.getString(R.string.overlay_channel_desc) }
            (ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                .createNotificationChannel(ch)
        }
    }

    /** 从 Manifest 读取当前应用图标，与系统通知头部、桌面图标共用入口。 */
    private fun appIconBitmap(): Bitmap {
        // 自适应图标在 API 26+ 是 XML，只能先把 drawable 画到位图上。
        val drawable = ctx.packageManager.getApplicationIcon(ctx.applicationInfo)
        val size = 192
        val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        drawable.setBounds(0, 0, size, size)
        drawable.draw(Canvas(bitmap))
        return bitmap
    }

    fun build(): Notification {
        val openPi = PendingIntent.getActivity(
            ctx,
            0,
            Intent(ctx, MainActivity::class.java).putExtra("openMain", true),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val quitPi = PendingIntent.getService(
            ctx,
            1,
            Intent(ctx, PetOverlayService::class.java).setAction(quitAction),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val contentPi = PendingIntent.getActivity(
            ctx,
            2,
            Intent(ctx, MainActivity::class.java).putExtra("openMain", true),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(ctx, channelId)
            .setSmallIcon(R.drawable.ic_notification)
            // 展开态（以及部分 OEM 的折叠态）显示应用图标，和桌面图标保持一致；
            // 小图标仍用单色字形，交给系统着色是 Android 的既定画法。
            .setLargeIcon(appIconLarge)
            .setContentTitle(ctx.getString(R.string.overlay_notif_title))
            .setContentText(ctx.getString(R.string.overlay_notif_text))
            .setContentIntent(contentPi)
            .addAction(0, ctx.getString(R.string.act_open), openPi)
            .addAction(0, ctx.getString(R.string.act_quit), quitPi)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }
}
