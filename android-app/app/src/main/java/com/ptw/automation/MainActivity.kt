package com.ptw.automation

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.text.InputType
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileOutputStream

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var progressBar: ProgressBar
    private lateinit var serverLabel: TextView
    private lateinit var btnChangeServer: Button

    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var cameraImageUri: Uri? = null
    private var activeServerUrl: String = BuildConfig.DEFAULT_URL

    private val prefs by lazy { getSharedPreferences("ptw_app_prefs", MODE_PRIVATE) }

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = fileUploadCallback
        fileUploadCallback = null
        if (callback == null) return@registerForActivityResult

        if (result.resultCode != Activity.RESULT_OK) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }

        val data = result.data
        val uris = mutableListOf<Uri>()
        if (data?.clipData != null) {
            for (i in 0 until data.clipData!!.itemCount) {
                uris.add(data.clipData!!.getItemAt(i).uri)
            }
        } else if (data?.data != null) {
            uris.add(data.data!!)
        } else if (cameraImageUri != null) {
            uris.add(cameraImageUri!!)
        }

        callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        webView = findViewById(R.id.webView)
        progressBar = findViewById(R.id.progressBar)
        serverLabel = findViewById(R.id.serverLabel)
        btnChangeServer = findViewById(R.id.btnChangeServer)

        findViewById<Button>(R.id.btnReload).setOnClickListener { loadServerUrl(activeServerUrl) }

        if (BuildConfig.FIELD_LOCKED) {
            btnChangeServer.visibility = View.GONE
            serverLabel.text = "Indus Africa PTW — Field Monitor"
        } else {
            serverLabel.text = "Indus Africa PTW — Admin"
            btnChangeServer.setOnClickListener { promptServerUrl() }
        }

        configureWebView()
        requestStartupPermissions()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    finish()
                }
            }
        })

        val savedUrl = if (BuildConfig.FIELD_LOCKED) "" else prefs.getString("server_url", "")?.trim().orEmpty()
        activeServerUrl = savedUrl.ifEmpty { BuildConfig.DEFAULT_URL }
        loadServerUrl(activeServerUrl)
    }

    private fun requestStartupPermissions() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            permissionLauncher.launch(arrayOf(Manifest.permission.CAMERA))
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.allowFileAccess = true
        settings.allowContentAccess = true
        settings.javaScriptCanOpenWindowsAutomatically = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        webView.addJavascriptInterface(AndroidBridge(), "AndroidBridge")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                val scheme = uri.scheme?.lowercase() ?: ""
                if (scheme == "whatsapp" || uri.host == "wa.me") {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (_: Exception) {}
                    return true
                }
                val path = uri.path ?: ""
                if (path.endsWith(".apk", ignoreCase = true) || uri.host == "github.com") {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (_: Exception) {}
                    return true
                }
                if (path.contains("/api/field/ptws/") && path.endsWith("/pdf")) {
                    downloadUrl(uri.toString(), "PTW_Report.pdf", "application/pdf")
                    return true
                }
                if (BuildConfig.FIELD_LOCKED) {
                    val allowed = path.startsWith("/field") || path.startsWith("/api/field") || path.startsWith("/static")
                    if (!allowed) {
                        Toast.makeText(this@MainActivity, "Read-only Field View", Toast.LENGTH_SHORT).show()
                        return true
                    }
                }
                return false
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    val desc = error?.description?.toString() ?: "Connection failed"
                    showConnectionErrorPage(desc)
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                progressBar.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
                progressBar.progress = newProgress
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                fileUploadCallback?.onReceiveValue(null)
                fileUploadCallback = filePathCallback

                val hasCamera = ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.CAMERA
                ) == PackageManager.PERMISSION_GRANTED
                val cameraIntent = if (hasCamera) createCameraIntent() else null
                if (!hasCamera) {
                    permissionLauncher.launch(arrayOf(Manifest.permission.CAMERA))
                }

                val contentIntent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "image/*"
                }

                val chooser = Intent(Intent.ACTION_CHOOSER).apply {
                    putExtra(Intent.EXTRA_INTENT, contentIntent)
                    putExtra(Intent.EXTRA_TITLE, "Capture or Select Site Photo")
                    if (cameraIntent != null) {
                        putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(cameraIntent))
                    }
                }
                try {
                    fileChooserLauncher.launch(chooser)
                } catch (_: Exception) {
                    fileUploadCallback?.onReceiveValue(null)
                    fileUploadCallback = null
                }
                return true
            }
        }

        webView.setDownloadListener { url, _, contentDisposition, mimeType, _ ->
            val fallbackName = guessFilename(contentDisposition, mimeType, url)
            val safeMime = mimeType?.takeIf { it.isNotBlank() }
                ?: if (fallbackName.endsWith(".xlsx")) "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" else "application/pdf"
            downloadUrl(url, fallbackName, safeMime)
        }
    }

    private fun showConnectionErrorPage(reason: String) {
        val safeUrl = activeServerUrl.replace("<", "&lt;")
        val safeReason = reason.replace("<", "&lt;")
        val html = """
            <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"/>
            <style>
              body{font-family:sans-serif;background:#0b1220;color:#f1f5f9;padding:24px;margin:0;}
              .card{background:#121c2f;border:1px solid #253656;border-radius:14px;padding:20px;max-width:460px;margin:24px auto;}
              h2{margin:0 0 8px;font-size:18px;color:#93c5fd;}
              p{color:#94a3b8;font-size:14px;line-height:1.5;}
              code{background:#18253d;color:#e2e8f0;padding:2px 6px;border-radius:4px;word-break:break-all;}
              .btn{display:block;width:100%;padding:12px;margin-top:10px;border:0;border-radius:8px;font-size:15px;font-weight:700;cursor:pointer;}
              .primary{background:#3b82f6;color:#fff;}
            </style></head><body>
              <div class="card">
                <h2>Unable to Reach PTW Server</h2>
                <p>Server URL:<br/><code>$safeUrl</code></p>
                <p>Details: <code>$safeReason</code></p>
                <p>Check your internet connection (try Mobile Data if office Wi-Fi blocks onrender.com) and retry.</p>
                <button class="btn primary" onclick="AndroidBridge.retryConnection()">Retry Connection</button>
              </div>
            </body></html>
        """.trimIndent()
        webView.loadDataWithBaseURL(null, html, "text/html", "utf-8", null)
    }

    private fun createCameraIntent(): Intent? {
        return try {
            val photoFile = File.createTempFile("ptw_photo_", ".jpg", cacheDir)
            val uri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", photoFile)
            cameraImageUri = uri
            Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, uri)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun downloadUrl(url: String, fallbackName: String, mimeType: String) {
        Toast.makeText(this, "Downloading $fallbackName...", Toast.LENGTH_SHORT).show()
        Thread {
            try {
                val conn = java.net.URL(url).openConnection() as java.net.HttpURLConnection
                conn.instanceFollowRedirects = true
                conn.connect()
                val headerName = guessFilename(conn.getHeaderField("Content-Disposition"), mimeType, url)
                val finalName = if (headerName.isNotBlank()) headerName else fallbackName
                val bytes = conn.inputStream.readBytes()
                runOnUiThread {
                    saveBytesToDownloads(bytes, finalName, mimeType)
                }
            } catch (e: Exception) {
                runOnUiThread {
                    Toast.makeText(this, "Download failed: ${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }.start()
    }

    private fun guessFilename(contentDisposition: String?, mimeType: String?, url: String): String {
        val match = Regex("filename\\*?=(?:UTF-8'')?\"?([^\";]+)\"?").find(contentDisposition ?: "")
        if (match != null) {
            return Uri.decode(match.groupValues[1])
        }
        if ((mimeType ?: "").contains("spreadsheet") || url.contains("excel")) {
            return "PTW_Workflow_Summary_Report.xlsx"
        }
        return "PTW_Report.pdf"
    }

    private fun saveBytesToDownloads(bytes: ByteArray, filename: String, mimeType: String) {
        try {
            val cleanName = filename.replace(Regex("[^a-zA-Z0-9._ -]+"), "_")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, cleanName)
                    put(MediaStore.Downloads.MIME_TYPE, mimeType)
                    put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                }
                val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                if (uri != null) {
                    contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                    Toast.makeText(this, "Saved to Downloads: $cleanName", Toast.LENGTH_LONG).show()
                    try {
                        val openIntent = Intent(Intent.ACTION_VIEW).apply {
                            setDataAndType(uri, mimeType)
                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        }
                        startActivity(Intent.createChooser(openIntent, "Open File"))
                    } catch (_: Exception) {}
                }
            } else {
                @Suppress("DEPRECATION")
                val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                dir.mkdirs()
                val out = File(dir, cleanName)
                FileOutputStream(out).use { it.write(bytes) }
                Toast.makeText(this, "Saved to Downloads: $cleanName", Toast.LENGTH_LONG).show()
            }
        } catch (e: Exception) {
            Toast.makeText(this, "Could not save file: ${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    private fun promptServerUrl() {
        val input = EditText(this).apply {
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            setText(activeServerUrl)
            setSelection(text.length)
        }
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 24, 48, 8)
            addView(input)
        }
        AlertDialog.Builder(this)
            .setTitle("PTW Server URL")
            .setView(container)
            .setPositiveButton("Connect") { _, _ ->
                var raw = input.text.toString().trim()
                if (raw.isNotEmpty() && !raw.startsWith("http://") && !raw.startsWith("https://")) {
                    raw = "https://$raw"
                }
                if (raw.isNotEmpty()) {
                    activeServerUrl = raw
                    prefs.edit().putString("server_url", raw).apply()
                    loadServerUrl(raw)
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun loadServerUrl(url: String) {
        activeServerUrl = url
        webView.loadUrl(url)
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun retryConnection() {
            runOnUiThread { loadServerUrl(activeServerUrl) }
        }
    }
}
