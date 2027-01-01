package com.aksminimart.app;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

public class MainActivity extends Activity {
    private static final int REQ_CAMERA = 101;
    private static final int REQ_FILE = 102;
    private static final String PREFS = "aks_prefs";
    private static final String KEY_URL = "server_url";
    private static final String DEFAULT_URL = "https://aksminimart.vercel.app";

    private WebView webView;
    private ValueCallback<Uri[]> fileCallback;
    private PermissionRequest pendingWebPerm;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.WHITE);

        // Compact AKS MiniMart green top bar with Server URL & Admin quick switch
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setBackgroundColor(Color.parseColor("#15803D"));
        bar.setPadding(24, 16, 24, 16);
        bar.setGravity(Gravity.CENTER_VERTICAL);

        TextView title = new TextView(this);
        title.setText("AKS MiniMart");
        title.setTextColor(Color.WHITE);
        title.setTextSize(17);
        LinearLayout.LayoutParams tp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        bar.addView(title, tp);

        Button adminBtn = new Button(this);
        adminBtn.setText("Admin");
        adminBtn.setTextSize(12);
        adminBtn.setOnClickListener(v -> webView.loadUrl(getServerUrl() + "/admin"));
        bar.addView(adminBtn);

        Button cfgBtn = new Button(this);
        cfgBtn.setText("Server URL");
        cfgBtn.setTextSize(12);
        cfgBtn.setOnClickListener(v -> showServerUrlDialog());
        bar.addView(cfgBtn);

        root.addView(bar);

        webView = new WebView(this);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setAllowFileAccess(true);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                String html = "<html><body style='font-family:sans-serif;padding:24px;text-align:center;'>"
                        + "<h2 style='color:#15803d;'>AKS MiniMart</h2>"
                        + "<p>Could not connect to: <b>" + getServerUrl() + "</b></p>"
                        + "<p style='color:#64748b;'>Tap <b>Server URL</b> above to enter your live website URL or PC IP (e.g. http://192.168.1.10:3000).</p>"
                        + "</body></html>";
                view.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(request.getResources());
                    } else {
                        pendingWebPerm = request;
                        requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA);
                    }
                });
            }

            @Override
            public boolean onShowFileChooser(WebView vw, ValueCallback<Uri[]> cb, FileChooserParams params) {
                fileCallback = cb;
                Intent intent = params.createIntent();
                startActivityForResult(intent, REQ_FILE);
                return true;
            }
        });

        root.addView(webView, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));

        TextView footerCredit = new TextView(this);
        footerCredit.setText("AKS MiniMart  •  Developed by BHUVANESH RAJESH");
        footerCredit.setTextColor(Color.parseColor("#14532D"));
        footerCredit.setBackgroundColor(Color.parseColor("#F0FDF4"));
        footerCredit.setTextSize(12);
        footerCredit.setGravity(Gravity.CENTER);
        footerCredit.setPadding(16, 10, 16, 10);
        root.addView(footerCredit, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        setContentView(root);

        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA);
        }

        webView.loadUrl(getServerUrl());
    }

    private String getServerUrl() {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        return prefs.getString(KEY_URL, DEFAULT_URL);
    }

    private void showServerUrlDialog() {
        EditText input = new EditText(this);
        input.setText(getServerUrl());
        new AlertDialog.Builder(this)
                .setTitle("AKS MiniMart Server URL")
                .setMessage("Enter your live website URL or local PC IP (e.g. http://192.168.1.10:3000):")
                .setView(input)
                .setPositiveButton("Connect", (d, w) -> {
                    String url = input.getText().toString().trim();
                    if (url.endsWith("/")) url = url.substring(0, url.length() - 1);
                    getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, url).apply();
                    webView.loadUrl(url);
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode == REQ_CAMERA && pendingWebPerm != null) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                pendingWebPerm.grant(pendingWebPerm.getResources());
            } else {
                pendingWebPerm.deny();
            }
            pendingWebPerm = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE && fileCallback != null) {
            Uri[] results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            fileCallback.onReceiveValue(results);
            fileCallback = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
