package com.mingleo.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Message
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var pendingWebResources: Array<String> = emptyArray()

    private val requestMediaPermissionsLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
            val req = pendingWebPermissionRequest
            val requestedResources = pendingWebResources
            pendingWebPermissionRequest = null
            pendingWebResources = emptyArray()

            if (req == null) return@registerForActivityResult

            val cameraOk = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED
            val micOk = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED

            val granted = requestedResources.filter { res ->
                when (res) {
                    PermissionRequest.RESOURCE_VIDEO_CAPTURE -> cameraOk || grants[Manifest.permission.CAMERA] == true
                    PermissionRequest.RESOURCE_AUDIO_CAPTURE -> micOk || grants[Manifest.permission.RECORD_AUDIO] == true
                    else -> true
                }
            }.toTypedArray()

            if (granted.isNotEmpty()) {
                req.grant(granted)
            } else {
                req.deny()
            }
        }

    private val requestNotificationLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ ->
            launchScreenCaptureDialog()
        }

    private val screenCaptureLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            if (result.resultCode == Activity.RESULT_OK && result.data != null) {
                val serviceIntent = Intent(this, ScreenShareForegroundService::class.java).apply {
                    action = ScreenShareForegroundService.ACTION_START
                    putExtra(ScreenShareForegroundService.EXTRA_RESULT_CODE, result.resultCode)
                    putExtra(ScreenShareForegroundService.EXTRA_DATA, result.data)
                }
                ContextCompat.startForegroundService(this, serviceIntent)
            } else {
                evaluateJs(
                    "window.__mingleoNativeScreenShareError && " +
                        "window.__mingleoNativeScreenShareError('CANCELLED', 'Screen sharing permission was cancelled.');"
                )
            }
        }

    private val screenShareReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                ScreenShareForegroundService.BROADCAST_READY -> {
                    val port = intent.getIntExtra(ScreenShareForegroundService.EXTRA_PORT, 0)
                    val token = intent.getStringExtra(ScreenShareForegroundService.EXTRA_TOKEN) ?: ""
                    val safeToken = JSONObject.quote(token)
                    evaluateJs(
                        "window.__mingleoNativeScreenShareReady && " +
                            "window.__mingleoNativeScreenShareReady($port, $safeToken);"
                    )
                }
                ScreenShareForegroundService.BROADCAST_STOPPED -> {
                    evaluateJs(
                        "window.__mingleoNativeScreenShareStopped && " +
                            "window.__mingleoNativeScreenShareStopped();"
                    )
                }
                ScreenShareForegroundService.BROADCAST_ERROR -> {
                    val msg = intent.getStringExtra(ScreenShareForegroundService.EXTRA_ERROR_MSG)
                        ?: "Screen sharing failed."
                    val safeMsg = JSONObject.quote(msg)
                    evaluateJs(
                        "window.__mingleoNativeScreenShareError && " +
                            "window.__mingleoNativeScreenShareError('FAILED', $safeMsg);"
                    )
                }
            }
        }
    }

    inner class MingleoNativeBridge {
        @get:JavascriptInterface
        val platform: String = "android-native"

        @JavascriptInterface
        fun isScreenShareAvailable(): Boolean = true

        @JavascriptInterface
        fun startScreenShare() {
            runOnUiThread {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                    ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.POST_NOTIFICATIONS
                    ) != PackageManager.PERMISSION_GRANTED
                ) {
                    requestNotificationLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                } else {
                    launchScreenCaptureDialog()
                }
            }
        }

        @JavascriptInterface
        fun stopScreenShare() {
            runOnUiThread {
                val stopIntent = Intent(this@MainActivity, ScreenShareForegroundService::class.java).apply {
                    action = ScreenShareForegroundService.ACTION_STOP
                }
                startService(stopIntent)
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(0xFF070B14.toInt())
        }
        setContentView(webView)

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            databaseEnabled = true
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            // Avoid default "; wv" token which causes Google Sign-In popup rejections
            userAgentString = userAgentString.replace("; wv", "")
        }

        webView.addJavascriptInterface(MingleoNativeBridge(), "MingleoNative")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                return false
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                runOnUiThread {
                    handleWebRtcPermissionRequest(request)
                }
            }

            override fun onCreateWindow(
                view: WebView?,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message?
            ): Boolean {
                val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                val popupDialog = Dialog(this@MainActivity, android.R.style.Theme_Black_NoTitleBar_Fullscreen)
                val popupWebView = WebView(this@MainActivity).apply {
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = true
                    settings.userAgentString = webView.settings.userAgentString
                }
                CookieManager.getInstance().setAcceptThirdPartyCookies(popupWebView, true)
                popupWebView.webChromeClient = object : WebChromeClient() {
                    override fun onCloseWindow(window: WebView?) {
                        popupDialog.dismiss()
                        popupWebView.destroy()
                    }
                }
                popupWebView.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(v: WebView?, req: WebResourceRequest?): Boolean {
                        return false
                    }
                }
                popupDialog.setContentView(popupWebView)
                popupDialog.setOnDismissListener { popupWebView.destroy() }
                popupDialog.show()
                transport.webView = popupWebView
                resultMsg.sendToTarget()
                return true
            }
        }

        registerScreenShareReceiver()
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (::webView.isInitialized && webView.canGoBack()) {
                    webView.goBack()
                } else {
                    // Minimize instead of closing active call / screen-share foreground service
                    moveTaskToBack(true)
                }
            }
        })
        webView.loadUrl(BuildConfig.MINGLEO_APP_URL)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
    }

    private fun handleWebRtcPermissionRequest(request: PermissionRequest) {
        val neededPermissions = mutableListOf<String>()
        for (res in request.resources) {
            when (res) {
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> {
                    if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) !=
                        PackageManager.PERMISSION_GRANTED
                    ) {
                        neededPermissions.add(Manifest.permission.CAMERA)
                    }
                }
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> {
                    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) !=
                        PackageManager.PERMISSION_GRANTED
                    ) {
                        neededPermissions.add(Manifest.permission.RECORD_AUDIO)
                    }
                }
            }
        }

        if (neededPermissions.isEmpty()) {
            request.grant(request.resources)
        } else {
            pendingWebPermissionRequest = request
            pendingWebResources = request.resources
            requestMediaPermissionsLauncher.launch(neededPermissions.toTypedArray())
        }
    }

    private fun launchScreenCaptureDialog() {
        val projectionManager =
            getSystemService(Context.MEDIA_PROJECTION_SERVICE) as? MediaProjectionManager
        if (projectionManager == null) {
            evaluateJs(
                "window.__mingleoNativeScreenShareError && " +
                    "window.__mingleoNativeScreenShareError('UNSUPPORTED', 'MediaProjection is unavailable.');"
            )
            return
        }
        screenCaptureLauncher.launch(projectionManager.createScreenCaptureIntent())
    }

    private fun evaluateJs(script: String) {
        runOnUiThread {
            if (::webView.isInitialized) {
                webView.evaluateJavascript(script, null)
            }
        }
    }

    private fun registerScreenShareReceiver() {
        val filter = IntentFilter().apply {
            addAction(ScreenShareForegroundService.BROADCAST_READY)
            addAction(ScreenShareForegroundService.BROADCAST_STOPPED)
            addAction(ScreenShareForegroundService.BROADCAST_ERROR)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(screenShareReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("DEPRECATION")
            registerReceiver(screenShareReceiver, filter)
        }
    }

    override fun onPause() {
        // Keep WebView JS/WebRTC active in background while MediaProjection foreground service is sharing (e.g. switching to Instagram)
        if (!ScreenShareForegroundService.isRunning) {
            super.onPause()
        } else {
            super.onPause()
            webView.resumeTimers()
        }
    }

    override fun onDestroy() {
        try {
            unregisterReceiver(screenShareReceiver)
        } catch (_: Throwable) {
        }
        if (ScreenShareForegroundService.isRunning) {
            startService(
                Intent(this, ScreenShareForegroundService::class.java).apply {
                    action = ScreenShareForegroundService.ACTION_STOP
                }
            )
        }
        webView.destroy()
        super.onDestroy()
    }
}
