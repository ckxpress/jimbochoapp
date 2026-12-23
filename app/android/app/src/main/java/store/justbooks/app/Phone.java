package store.justbooks.app;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.Window;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.WebViewListener;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.mlkit.vision.barcode.BarcodeScanner;
import com.google.mlkit.vision.barcode.BarcodeScannerOptions;
import com.google.mlkit.vision.barcode.BarcodeScanning;
import com.google.mlkit.vision.barcode.common.Barcode;
import com.google.mlkit.vision.common.InputImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;

/** What the site cannot do for itself inside a WebView. Called from www/app.js. */
@CapacitorPlugin(name = "Phone")
public class Phone extends Plugin {

    private static final String SITE = "https://justbooks.store";

    /** As the page is now. The launch screen is dark in either theme. */
    private boolean dark = true;

    /** Before the first page is loaded, so that the page never runs without it. */
    @Override
    public void load() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return;
        WebViewCompat.addDocumentStartJavaScript(getBridge().getWebView(), script(), Collections.singleton(SITE));
    }

    // app.js runs only on the site itself, not in the offline page, so what it does is done here.
    private final WebViewListener offline = new WebViewListener() {
        @Override
        public void onPageCommitVisible(WebView web, String url) {
            if (!isOffline(getBridge())) return;
            int night = getContext().getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
            dark = night == Configuration.UI_MODE_NIGHT_YES;
            paintBars();
            ((MainActivity) getActivity()).endLaunch();
        }
    };

    /** Capacitor serves the page from https://localhost, not from the site's address. */
    static boolean isOffline(Bridge bridge) {
        String at = bridge.getWebView().getUrl();
        return at != null && at.equals(bridge.getErrorUrl());
    }

    private String script() {
        try (InputStream in = getContext().getAssets().open("public/app.js")) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            for (int n; (n = in.read(buffer)) > 0; ) out.write(buffer, 0, n);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        } catch (IOException e) {
            throw new IllegalStateException("public/app.js is missing: run npm run sync", e);
        }
    }

    @PluginMethod
    public void ready(PluginCall call) {
        getActivity().runOnUiThread(() -> ((MainActivity) getActivity()).endLaunch());
        call.resolve();
    }

    /** Colors the strips behind the clock and the navigation buttons like the page. */
    @PluginMethod
    public void bars(PluginCall call) {
        dark = call.getBoolean("dark", false);
        getActivity().runOnUiThread(this::paintBars);
        call.resolve();
    }

    private void paintBars() {
        Window window = getActivity().getWindow();
        int color = getContext().getColor(dark ? R.color.ink : R.color.paper);
        window.getDecorView().setBackgroundColor(color);
        getBridge().getWebView().setBackgroundColor(color); // seen while a page loads
        WindowInsetsControllerCompat icons = WindowCompat.getInsetsController(window, window.getDecorView());
        icons.setAppearanceLightStatusBars(!dark);
        icons.setAppearanceLightNavigationBars(!dark);
    }

    /* Capacitor's SystemBars repaints them from the phone's theme when the app
       starts and at every rotation, in tasks it posts just before these. */
    private void paintBarsLater() {
        getActivity().getWindow().getDecorView().post(this::paintBars);
    }

    @Override
    protected void handleOnStart() {
        // Not in load(): Capacitor replaces its list of listeners after that.
        getBridge().removeWebViewListener(offline);
        getBridge().addWebViewListener(offline);
        paintBarsLater();
    }

    @Override
    protected void handleOnConfigurationChanged(Configuration newConfig) {
        paintBarsLater();
    }

    /** EAN-13 barcodes in a photo, read on the phone: the photo is not sent anywhere. */
    @PluginMethod
    public void barcodes(PluginCall call) {
        byte[] jpeg = Base64.decode(call.getString("image", ""), Base64.DEFAULT);
        Bitmap photo = BitmapFactory.decodeByteArray(jpeg, 0, jpeg.length);
        if (photo == null) {
            call.reject("not an image");
            return;
        }
        BarcodeScanner scanner = BarcodeScanning.getClient(
            new BarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_EAN_13).build()
        );
        scanner
            .process(InputImage.fromBitmap(photo, 0))
            .addOnSuccessListener(found -> {
                JSArray codes = new JSArray();
                for (Barcode code : found) codes.put(code.getRawValue());
                JSObject result = new JSObject();
                result.put("codes", codes);
                call.resolve(result);
            })
            .addOnFailureListener(e -> call.reject(e.getMessage(), e))
            .addOnCompleteListener(done -> scanner.close());
    }

    /** Pictures go to the photo album, anything else to Downloads. */
    @PluginMethod
    public void save(PluginCall call) {
        String name = call.getString("name", "justbooks");
        String type = call.getString("type", "application/octet-stream");
        byte[] data = Base64.decode(call.getString("data", ""), Base64.DEFAULT);
        boolean picture = type.startsWith("image/");

        // The FPS code is drawn as a GIF, which some albums and bank apps pass over.
        if ("image/gif".equals(type)) {
            Bitmap image = BitmapFactory.decodeByteArray(data, 0, data.length);
            if (image == null) {
                call.reject("not an image");
                return;
            }
            ByteArrayOutputStream png = new ByteArrayOutputStream();
            image.compress(Bitmap.CompressFormat.PNG, 100, png);
            data = png.toByteArray();
            type = "image/png";
            name = name.replaceFirst("(?i)\\.gif$", "") + ".png";
        }

        ContentValues file = new ContentValues();
        file.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        file.put(MediaStore.MediaColumns.MIME_TYPE, type);
        if (picture) file.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/義守書店");

        ContentResolver files = getContext().getContentResolver();
        Uri at = files.insert(picture ? MediaStore.Images.Media.EXTERNAL_CONTENT_URI : MediaStore.Downloads.EXTERNAL_CONTENT_URI, file);
        if (at == null) {
            call.reject("the phone refused the file");
            return;
        }
        try (OutputStream out = files.openOutputStream(at)) {
            out.write(data);
        } catch (IOException e) {
            files.delete(at, null, null);
            call.reject(e.getMessage(), e);
            return;
        }
        getActivity().runOnUiThread(() ->
            Toast.makeText(getContext(), picture ? R.string.saved_to_photos : R.string.saved_to_downloads, Toast.LENGTH_SHORT).show()
        );
        call.resolve();
    }
}
