package io.ionic.starter;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Set;
import java.util.UUID;

/**
 * Shared storage for incoming SMS. Used by SmsReceiver and SmsPlugin.
 * Every read/write goes through LOCK so nothing is lost between them.
 */
final class SmsStore {

    static final Object LOCK = new Object();

    private static final String PREFS = "sms_store";
    private static final String KEY = "incoming";

    private SmsStore() {}

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext()
            .getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static void add(Context ctx, String from, String text, long timestamp) throws Exception {
        synchronized (LOCK) {
            SharedPreferences p = prefs(ctx);
            JSONArray arr = new JSONArray(p.getString(KEY, "[]"));

            JSONObject m = new JSONObject();
            m.put("id", UUID.randomUUID().toString());
            m.put("from", from);
            m.put("text", text);
            m.put("timestamp", timestamp);
            arr.put(m);

            // commit() = synchronous, the process may be killed right after onReceive.
            p.edit().putString(KEY, arr.toString()).commit();
        }
    }

    static JSONArray getAll(Context ctx) throws Exception {
        synchronized (LOCK) {
            SharedPreferences p = prefs(ctx);
            JSONArray arr = new JSONArray(p.getString(KEY, "[]"));

            // Old messages saved before this change have no id.
            boolean changed = false;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject m = arr.getJSONObject(i);
                if (!m.has("id")) {
                    m.put("id", UUID.randomUUID().toString());
                    changed = true;
                }
            }
            if (changed) {
                p.edit().putString(KEY, arr.toString()).commit();
            }

            return arr;
        }
    }

    static void remove(Context ctx, Set<String> ids) throws Exception {
        synchronized (LOCK) {
            SharedPreferences p = prefs(ctx);
            JSONArray arr = new JSONArray(p.getString(KEY, "[]"));
            JSONArray kept = new JSONArray();

            for (int i = 0; i < arr.length(); i++) {
                JSONObject m = arr.getJSONObject(i);
                if (!ids.contains(m.optString("id"))) {
                    kept.put(m);
                }
            }

            p.edit().putString(KEY, kept.toString()).commit();
        }
    }
}
