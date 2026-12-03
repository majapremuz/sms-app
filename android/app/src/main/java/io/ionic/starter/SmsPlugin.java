package io.ionic.starter;

import android.Manifest;
import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.telephony.SmsManager;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

@CapacitorPlugin(
    name = "Sms",
    permissions = {
        @Permission(
            alias = "sms",
            strings = {
                Manifest.permission.SEND_SMS,
                Manifest.permission.RECEIVE_SMS
            }
        )
    }
)
public class SmsPlugin extends Plugin {

    // How long to wait for Android to report the result of a send.
    private static final long SEND_TIMEOUT_MS = 60000;

    // ==========================================
    // PERMISSIONS
    // ==========================================

    @PluginMethod
    public void requestPermissions(PluginCall call) {
        requestPermissionForAlias("sms", call, "permissionCallback");
    }

    @PermissionCallback
    private void permissionCallback(PluginCall call) {
        if (getPermissionState("sms") == PermissionState.GRANTED) {
            call.resolve();
        } else {
            call.reject("SMS permissions were not granted.");
        }
    }

    // ==========================================
    // SENDING
    // ==========================================

    @PluginMethod
    public void sendSms(PluginCall call) {

        String to = call.getString("to");
        String message = call.getString("message");

        if (to == null || to.trim().isEmpty()) {
            call.reject("Phone number is required.");
            return;
        }

        if (message == null || message.trim().isEmpty()) {
            call.reject("Message is required.");
            return;
        }

        if (getPermissionState("sms") != PermissionState.GRANTED) {
            call.reject("SMS permissions are missing.");
            return;
        }

        final Context ctx = getContext();

        try {
            SmsManager smsManager = getSmsManager(ctx);
            ArrayList<String> parts = smsManager.divideMessage(message);

            // Unique action per send, so results never get mixed up.
            String action = "io.ionic.starter.SMS_SENT." + System.nanoTime();

            SendTracker tracker = new SendTracker(ctx, call, parts.size());

            ContextCompat.registerReceiver(
                ctx,
                tracker,
                new IntentFilter(action),
                ContextCompat.RECEIVER_NOT_EXPORTED
            );

            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                flags |= PendingIntent.FLAG_IMMUTABLE;
            }

            ArrayList<PendingIntent> sentIntents = new ArrayList<>();
            for (int i = 0; i < parts.size(); i++) {
                Intent intent = new Intent(action).setPackage(ctx.getPackageName());
                sentIntents.add(PendingIntent.getBroadcast(ctx, i, intent, flags));
            }

            tracker.startTimeout(SEND_TIMEOUT_MS);

            try {
                // Works for one part and for many parts.
                smsManager.sendMultipartTextMessage(
                    to.trim(),
                    null,
                    parts,
                    sentIntents,
                    null
                );
            } catch (Exception e) {
                tracker.finish("Failed to send SMS: " + e.getMessage());
            }

        } catch (Exception e) {
            call.reject("Failed to send SMS: " + e.getMessage());
        }
    }

    private SmsManager getSmsManager(Context ctx) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return ctx.getSystemService(SmsManager.class);
        }
        // Dual SIM: use SmsManager.getSmsManagerForSubscriptionId(id) if you need a specific SIM.
        return SmsManager.getDefault();
    }

    private static String errorName(int code) {
        switch (code) {
            case SmsManager.RESULT_ERROR_RADIO_OFF:
                return "Radio off";
            case SmsManager.RESULT_ERROR_NO_SERVICE:
                return "No service";
            case SmsManager.RESULT_ERROR_NULL_PDU:
                return "Null PDU";
            case SmsManager.RESULT_ERROR_GENERIC_FAILURE:
                return "Generic failure";
            default:
                return "SMS error (" + code + ")";
        }
    }

    /**
     * Waits until Android reports the result for every part of the message,
     * then resolves (all OK) or rejects (first error). Has a timeout.
     */
    private static class SendTracker extends BroadcastReceiver {

        private final Context ctx;
        private final PluginCall call;
        private final AtomicInteger remaining;
        private final AtomicBoolean finished = new AtomicBoolean(false);
        private final AtomicReference<String> firstError = new AtomicReference<>(null);
        private final Handler handler = new Handler(Looper.getMainLooper());

        private final Runnable timeoutTask = new Runnable() {
            @Override
            public void run() {
                finish("Timeout waiting for SMS result");
            }
        };

        SendTracker(Context ctx, PluginCall call, int parts) {
            this.ctx = ctx;
            this.call = call;
            this.remaining = new AtomicInteger(parts);
        }

        void startTimeout(long ms) {
            handler.postDelayed(timeoutTask, ms);
        }

        @Override
        public void onReceive(Context c, Intent intent) {
            int code = getResultCode();

            if (code != Activity.RESULT_OK) {
                firstError.compareAndSet(null, errorName(code));
            }

            if (remaining.decrementAndGet() <= 0) {
                finish(null);
            }
        }

        void finish(String errorOverride) {
            if (!finished.compareAndSet(false, true)) {
                return;
            }

            handler.removeCallbacks(timeoutTask);

            try {
                ctx.unregisterReceiver(this);
            } catch (Exception ignored) {
                // already unregistered
            }

            String error = errorOverride != null ? errorOverride : firstError.get();

            if (error == null) {
                JSObject result = new JSObject();
                result.put("success", true);
                result.put("message", "SMS sent.");
                call.resolve(result);
            } else {
                call.reject(error);
            }
        }
    }

    // ==========================================
    // INCOMING
    // ==========================================

    // Returns stored messages WITHOUT deleting them.
    // JS must call ackReceivedMessages() once it has safely stored them.
    @PluginMethod
    public void getReceivedMessages(PluginCall call) {
        try {
            JSObject result = new JSObject();
            result.put("messages", SmsStore.getAll(getContext()));
            call.resolve(result);
        } catch (Exception e) {
            call.reject("Failed to retrieve received messages.");
        }
    }

    @PluginMethod
    public void ackReceivedMessages(PluginCall call) {
        try {
            JSArray idsArray = call.getArray("ids");
            Set<String> ids = new HashSet<>();

            if (idsArray != null) {
                for (int i = 0; i < idsArray.length(); i++) {
                    ids.add(idsArray.getString(i));
                }
            }

            SmsStore.remove(getContext(), ids);
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to acknowledge messages.");
        }
    }
}
