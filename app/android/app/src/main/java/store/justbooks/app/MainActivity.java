package store.justbooks.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.BridgeActivity;

/** The one screen: justbooks.store, with LaunchView over it until it has drawn. */
public class MainActivity extends BridgeActivity {

    private LaunchView launch;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        registerPlugin(Phone.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        if (bridge == null) return; // no WebView on this phone; Capacitor says so on screen

        launch = new LaunchView(this);
        addContentView(launch, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // A page that never gets as far as saying so must not leave it up.
        launch.postDelayed(this::endLaunch, 10_000);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView web = bridge.getWebView();
                // Back from the offline page is the page that failed, which
                // would only lead here again.
                if (web.canGoBack() && !Phone.isOffline(bridge)) web.goBack();
                else moveTaskToBack(true);
            }
        });
    }

    /** The page has drawn its own copy of the launch screen. */
    void endLaunch() {
        if (launch == null) return;
        ((ViewGroup) launch.getParent()).removeView(launch);
        launch = null;
    }

    /** Also called with the intent that started the app. */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (bridge == null || intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        // Reopened from the recent apps list, the intent is the old one again,
        // and a sign-in link only works once.
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        Uri link = intent.getData();
        // Another app can send this activity any address by naming it directly.
        if (link == null || !"https".equals(link.getScheme()) || !"justbooks.store".equals(link.getHost())) return;
        intent.setData(null);
        bridge.getWebView().loadUrl(link.toString());
    }
}
