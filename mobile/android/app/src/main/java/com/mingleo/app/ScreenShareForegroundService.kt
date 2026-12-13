package com.mingleo.app

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Base64
import android.util.DisplayMetrics
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.roundToInt

class ScreenShareForegroundService : Service() {

    companion object {
        const val ACTION_START = "com.mingleo.app.action.START_SCREEN_SHARE"
        const val ACTION_STOP = "com.mingleo.app.action.STOP_SCREEN_SHARE"
        const val EXTRA_RESULT_CODE = "extra_result_code"
        const val EXTRA_DATA = "extra_data"

        const val BROADCAST_READY = "com.mingleo.app.SCREEN_SHARE_READY"
        const val BROADCAST_STOPPED = "com.mingleo.app.SCREEN_SHARE_STOPPED"
        const val BROADCAST_ERROR = "com.mingleo.app.SCREEN_SHARE_ERROR"
        const val EXTRA_PORT = "extra_port"
        const val EXTRA_TOKEN = "extra_token"
        const val EXTRA_ERROR_MSG = "extra_error_msg"

        private const val CHANNEL_ID = "mingleo_screen_share"
        private const val NOTIFICATION_ID = 4102
        private const val MAX_CAPTURE_DIMENSION = 720
        private const val TARGET_FRAME_INTERVAL_MS = 66L // ~15 fps

        @Volatile
        var isRunning: Boolean = false
            private set
    }

    private var mediaProjection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var handlerThread: HandlerThread? = null
    private var captureHandler: Handler? = null
    private var wakeLock: PowerManager.WakeLock? = null

    private var serverSocket: ServerSocket? = null
    private var wsThread: Thread? = null
    private val clients = CopyOnWriteArrayList<Socket>()
    private val stopping = AtomicBoolean(false)
    private var sessionToken: String = ""
    private var lastFrameSentAt = 0L

    private val projectionCallback = object : MediaProjection.Callback() {
        override fun onStop() {
            stopAndNotify()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopAndNotify()
                return START_NOT_STICKY
            }
            ACTION_START -> {
                val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
                val resultData: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(EXTRA_DATA, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(EXTRA_DATA)
                }

                if (resultCode != Activity.RESULT_OK || resultData == null) {
                    notifyError("Screen capture permission was not granted.")
                    stopSelf()
                    return START_NOT_STICKY
                }

                startForegroundWithNotification()
                startProjectionCapture(resultCode, resultData)
            }
        }
        return START_NOT_STICKY
    }

    private fun startForegroundWithNotification() {
        createNotificationChannel()

        val openAppIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPendingIntent = PendingIntent.getActivity(
            this,
            0,
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = Intent(this, ScreenShareForegroundService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPendingIntent = PendingIntent.getService(
            this,
            1,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Mingleo Screen Sharing Active")
            .setContentText("Your screen is being shared with the stranger even across apps.")
            .setSmallIcon(android.R.drawable.ic_menu_share)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(openPendingIntent)
            .addAction(android.R.drawable.ic_media_pause, "Stop Sharing", stopPendingIntent)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            }
            startForeground(NOTIFICATION_ID, notification, fgType)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }

        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Mingleo::ScreenShareWakeLock")
            ?.apply {
                setReferenceCounted(false)
                acquire(60 * 60 * 1000L) // Safety 60-minute cap
            }
    }

    private fun startProjectionCapture(resultCode: Int, resultData: Intent) {
        stopping.set(false)
        val projectionManager =
            getSystemService(Context.MEDIA_PROJECTION_SERVICE) as? MediaProjectionManager
        if (projectionManager == null) {
            notifyError("MediaProjection service is unavailable on this device.")
            stopSelf()
            return
        }

        val projection = try {
            projectionManager.getMediaProjection(resultCode, resultData)
        } catch (e: Exception) {
            notifyError(e.message ?: "Failed to initialize screen capture.")
            stopSelf()
            return
        }

        if (projection == null) {
            notifyError("MediaProjection returned null.")
            stopSelf()
            return
        }

        mediaProjection = projection
        isRunning = true

        val thread = HandlerThread("MingleoScreenCapture").apply { start() }
        handlerThread = thread
        val handler = Handler(thread.looper)
        captureHandler = handler

        projection.registerCallback(projectionCallback, Handler(Looper.getMainLooper()))

        val (capWidth, capHeight, densityDpi) = resolveCaptureGeometry()
        startLoopbackWebSocketServer()

        val reader = ImageReader.newInstance(capWidth, capHeight, PixelFormat.RGBA_8888, 2)
        imageReader = reader
        reader.setOnImageAvailableListener({ r ->
            if (stopping.get()) return@setOnImageAvailableListener
            val now = System.currentTimeMillis()
            val image = r.acquireLatestImage() ?: return@setOnImageAvailableListener
            try {
                if (now - lastFrameSentAt < TARGET_FRAME_INTERVAL_MS || clients.isEmpty()) {
                    return@setOnImageAvailableListener
                }
                val plane = image.planes[0]
                val buffer = plane.buffer
                val pixelStride = plane.pixelStride
                val rowStride = plane.rowStride
                val rowPadding = rowStride - pixelStride * capWidth
                val paddedWidth = capWidth + (if (pixelStride > 0) rowPadding / pixelStride else 0)

                val outputBitmap: Bitmap = if (rowPadding == 0) {
                    Bitmap.createBitmap(capWidth, capHeight, Bitmap.Config.ARGB_8888).apply {
                        copyPixelsFromBuffer(buffer)
                    }
                } else if (buffer.remaining() >= paddedWidth * capHeight * pixelStride) {
                    val paddedBitmap = Bitmap.createBitmap(paddedWidth, capHeight, Bitmap.Config.ARGB_8888)
                    paddedBitmap.copyPixelsFromBuffer(buffer)
                    val cropped = Bitmap.createBitmap(paddedBitmap, 0, 0, capWidth, capHeight)
                    paddedBitmap.recycle()
                    cropped
                } else {
                    val tightStride = capWidth * pixelStride
                    val tightBytes = ByteArray(tightStride * capHeight)
                    val rowBuf = ByteArray(rowStride)
                    for (y in 0 until capHeight) {
                        val toRead = minOf(rowStride, buffer.remaining())
                        if (toRead <= 0) break
                        buffer.get(rowBuf, 0, toRead)
                        System.arraycopy(rowBuf, 0, tightBytes, y * tightStride, minOf(tightStride, toRead))
                    }
                    Bitmap.createBitmap(capWidth, capHeight, Bitmap.Config.ARGB_8888).apply {
                        copyPixelsFromBuffer(java.nio.ByteBuffer.wrap(tightBytes))
                    }
                }

                val baos = ByteArrayOutputStream(32 * 1024)
                outputBitmap.compress(Bitmap.CompressFormat.JPEG, 60, baos)
                outputBitmap.recycle()

                lastFrameSentAt = now
                broadcastBinaryFrame(baos.toByteArray())
            } catch (_: Throwable) {
                // Skip isolated frame conversion errors safely
            } finally {
                image.close()
            }
        }, handler)

        virtualDisplay = projection.createVirtualDisplay(
            "MingleoScreenShare",
            capWidth,
            capHeight,
            densityDpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            reader.surface,
            null,
            handler
        )

        val port = serverSocket?.localPort ?: 0
        if (port > 0 && sessionToken.isNotEmpty()) {
            sendBroadcast(
                Intent(BROADCAST_READY).apply {
                    setPackage(packageName)
                    putExtra(EXTRA_PORT, port)
                    putExtra(EXTRA_TOKEN, sessionToken)
                }
            )
        } else {
            notifyError("Failed to start local screen capture socket.")
            stopAndNotify()
        }
    }

    private fun resolveCaptureGeometry(): Triple<Int, Int, Int> {
        val metrics = DisplayMetrics()
        val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        val densityDpi: Int
        val rawW: Int
        val rawH: Int

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val bounds = wm.currentWindowMetrics.bounds
            rawW = bounds.width().coerceAtLeast(360)
            rawH = bounds.height().coerceAtLeast(640)
            densityDpi = resources.configuration.densityDpi.coerceAtLeast(160)
        } else {
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealMetrics(metrics)
            rawW = metrics.widthPixels.coerceAtLeast(360)
            rawH = metrics.heightPixels.coerceAtLeast(640)
            densityDpi = metrics.densityDpi.coerceAtLeast(160)
        }

        val maxSide = max(rawW, rawH).toFloat()
        val scale = if (maxSide > MAX_CAPTURE_DIMENSION * 1.6f) {
            (MAX_CAPTURE_DIMENSION * 1.6f) / maxSide
        } else if (rawW > MAX_CAPTURE_DIMENSION && rawH > MAX_CAPTURE_DIMENSION) {
            MAX_CAPTURE_DIMENSION.toFloat() / minOf(rawW, rawH).toFloat()
        } else {
            1.0f
        }

        // Align dimensions to even integers for hardware encoders
        val w = ((rawW * scale).roundToInt().coerceAtLeast(240) / 2) * 2
        val h = ((rawH * scale).roundToInt().coerceAtLeast(240) / 2) * 2
        return Triple(w, h, densityDpi)
    }

    private fun startLoopbackWebSocketServer() {
        val randomBytes = ByteArray(24)
        SecureRandom().nextBytes(randomBytes)
        sessionToken = randomBytes.joinToString("") { "%02x".format(it) }

        val socket = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        serverSocket = socket

        wsThread = Thread {
            while (!stopping.get() && !socket.isClosed) {
                try {
                    val client = socket.accept()
                    handleWebSocketHandshake(client)
                } catch (_: Throwable) {
                    if (stopping.get()) break
                }
            }
        }.apply {
            isDaemon = true
            start()
        }
    }

    private fun handleWebSocketHandshake(socket: Socket) {
        try {
            socket.tcpNoDelay = true
            val input = BufferedInputStream(socket.getInputStream())
            val reqBuilder = StringBuilder()
            val buf = ByteArray(4096)
            var total = 0
            while (total < 8192) {
                val read = input.read(buf)
                if (read <= 0) break
                total += read
                reqBuilder.append(String(buf, 0, read, Charsets.UTF_8))
                if (reqBuilder.contains("\r\n\r\n")) break
            }

            val reqText = reqBuilder.toString()
            val firstLine = reqText.lineSequence().firstOrNull() ?: ""
            val reqPath = firstLine.split(" ").getOrNull(1) ?: ""
            val queryToken = reqPath.substringAfter("token=", "").substringBefore("&")
            if (queryToken != sessionToken) {
                socket.close()
                return
            }

            val secKey = reqText
                .lineSequence()
                .firstOrNull { it.startsWith("Sec-WebSocket-Key:", ignoreCase = true) }
                ?.substringAfter(":")
                ?.trim()
            if (secKey.isNullOrEmpty()) {
                socket.close()
                return
            }

            val acceptSeed = secKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
            val sha1 = MessageDigest.getInstance("SHA-1").digest(acceptSeed.toByteArray(Charsets.UTF_8))
            val acceptKey = Base64.encodeToString(sha1, Base64.NO_WRAP)

            val responseHeaders = (
                "HTTP/1.1 101 Switching Protocols\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Accept: $acceptKey\r\n\r\n"
                ).toByteArray(Charsets.UTF_8)

            socket.getOutputStream().write(responseHeaders)
            socket.getOutputStream().flush()
            clients.add(socket)
        } catch (_: Throwable) {
            try {
                socket.close()
            } catch (_: Throwable) {
            }
        }
    }

    private fun broadcastBinaryFrame(jpegBytes: ByteArray) {
        val len = jpegBytes.size
        val header = ByteArray(if (len < 126) 2 else if (len <= 65535) 4 else 10)
        header[0] = 0x82.toByte() // FIN + Binary frame
        if (len < 126) {
            header[1] = len.toByte()
        } else if (len <= 65535) {
            header[1] = 126.toByte()
            header[2] = ((len ushr 8) and 0xFF).toByte()
            header[3] = (len and 0xFF).toByte()
        } else {
            header[1] = 127.toByte()
            for (i in 0 until 8) {
                header[2 + i] = ((len.toLong() ushr ((7 - i) * 8)) and 0xFF).toByte()
            }
        }

        for (client in clients) {
            try {
                val out: OutputStream = client.getOutputStream()
                synchronized(client) {
                    out.write(header)
                    out.write(jpegBytes)
                    out.flush()
                }
            } catch (_: Throwable) {
                clients.remove(client)
                try {
                    client.close()
                } catch (_: Throwable) {
                }
            }
        }
    }

    private fun notifyError(message: String) {
        sendBroadcast(
            Intent(BROADCAST_ERROR).apply {
                setPackage(packageName)
                putExtra(EXTRA_ERROR_MSG, message)
            }
        )
    }

    private fun stopAndNotify() {
        if (!stopping.compareAndSet(false, true)) return
        releaseCaptureResources()
        sendBroadcast(Intent(BROADCAST_STOPPED).setPackage(packageName))
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun releaseCaptureResources() {
        isRunning = false
        for (c in clients) {
            try {
                c.close()
            } catch (_: Throwable) {
            }
        }
        clients.clear()

        try {
            serverSocket?.close()
        } catch (_: Throwable) {
        }
        serverSocket = null

        try {
            virtualDisplay?.release()
        } catch (_: Throwable) {
        }
        virtualDisplay = null

        try {
            imageReader?.setOnImageAvailableListener(null, null)
            imageReader?.close()
        } catch (_: Throwable) {
        }
        imageReader = null

        try {
            mediaProjection?.unregisterCallback(projectionCallback)
            mediaProjection?.stop()
        } catch (_: Throwable) {
        }
        mediaProjection = null

        handlerThread?.quitSafely()
        handlerThread = null
        captureHandler = null

        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Throwable) {
        }
        wakeLock = null
    }

    override fun onDestroy() {
        stopping.set(true)
        releaseCaptureResources()
        super.onDestroy()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)
            if (manager?.getNotificationChannel(CHANNEL_ID) == null) {
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    "Mingleo Screen Sharing",
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    description = "Displayed while sharing your screen during a Mingleo video call."
                }
                manager?.createNotificationChannel(channel)
            }
        }
    }
}
