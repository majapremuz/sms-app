package io.ionic.starter;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.provider.Telephony;
import android.telephony.SmsMessage;
import android.util.Log;

public class SmsReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {

        if (!Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction())) {
            return;
        }

        try {
            SmsMessage[] messages = Telephony.Sms.Intents.getMessagesFromIntent(intent);

            if (messages == null || messages.length == 0) {
                return;
            }

            StringBuilder body = new StringBuilder();
            String sender = null;

            for (SmsMessage sms : messages) {
                if (sms == null) continue;

                if (sms.getOriginatingAddress() != null) {
                    sender = sms.getOriginatingAddress();
                }
                if (sms.getMessageBody() != null) {
                    body.append(sms.getMessageBody());
                }
            }

            // No sender or no text = nothing we can forward.
            if (sender == null || sender.isEmpty() || body.length() == 0) {
                return;
            }

            SmsStore.add(context, sender, body.toString(), System.currentTimeMillis());

        } catch (Exception e) {
            Log.e("SmsReceiver", "Error processing SMS", e);
        }
    }
}
