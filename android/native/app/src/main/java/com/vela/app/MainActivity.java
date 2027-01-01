package com.vela.app;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;
import com.vela.app.media.VelaMediaPlugin;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Our own plugins are registered before the bridge starts.
        registerPlugin(VelaMediaPlugin.class);
        registerPlugin(com.vela.app.http.VelaHttpPlugin.class);
        registerPlugin(com.vela.app.secure.VelaSecurePlugin.class);
        registerPlugin(com.vela.app.system.VelaSystemPlugin.class);
        registerPlugin(com.vela.app.subtitles.VelaSubsPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
