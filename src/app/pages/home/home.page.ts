import { Component } from '@angular/core';
import { AlertController } from '@ionic/angular';
import { SmsService, QueuedSms, ReceivedSms } from 'src/app/services/sms.service';

interface SmsLog {
  type: 'sent' | 'received';
  number: string;
  text: string;
  timestamp: Date;
  status: string;
}

// "log" is optional: reports/messages restored after an app restart have none.
interface PendingReport {
  id: number;
  result: 'sent' | 'failed';
  error?: string;
  log?: SmsLog;
}

interface PendingInbound {
  message: ReceivedSms;
  log?: SmsLog;
}

const MAX_LOGS = 200;

@Component({
  selector: 'app-home',
  templateUrl: 'home.page.html',
  styleUrls: ['home.page.scss'],
})
export class HomePage {
  public showTestTools = true;

  public text = '';
  public to = '';

  public logs: SmsLog[] = [];

  // Mediped connection status
  public medipedConnected = false;
  public medipedStatus = 'Čeka se prva provjera';
  public lastCheckAt: Date | null = null;

  // Activity counters
  public sentCount = 0;
  public failedCount = 0;
  public receivedCount = 0;
  public forwardedCount = 0;

  // Pending messages
  get pendingReportCount() {
    return this.pendingReports.size;
  }

  get pendingInboundCount() {
    return this.pendingInbound.length;
  }

  // Tracks API communication errors during a polling cycle.
  private apiErrorOccurred = false;
  private authErrorOccurred = false;

  private stateLoaded = false;

  // Check Mediped every 45 seconds.
  private readonly POLLING_INTERVAL = 45000;

  private pollingInterval: ReturnType<typeof setInterval> | undefined;

  // Prevent multiple polling cycles from running simultaneously.
  private isPolling = false;

  // Keep reports until Mediped confirms receiving them.
  private pendingReports = new Map<number, PendingReport>();

  // Keep incoming messages until Mediped processes them.
  private pendingInbound: PendingInbound[] = [];

  constructor(
    private sms: SmsService,
    private alert: AlertController
  ) {}

  // ==========================================
  // APPLICATION STARTUP
  // ==========================================

  async ionViewDidEnter() {

    if (!this.stateLoaded) {
      await this.loadState();
    }

    try {
      await this.sms.requestPermissions();
    } catch (error: any) {
      // Don't stop here: polling (heartbeat) must still run.
      this.showAlert(error?.message || 'SMS permissions are required.');
    }

    // Start automatic polling.
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
    }

    this.pollingInterval = setInterval(() => {
      this.processCycle();
    }, this.POLLING_INTERVAL);

    // Process messages immediately.
    await this.processCycle();
  }

  ionViewWillLeave() {

    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = undefined;
    }

  }

  // ==========================================
  // SAVED STATE (survives app restart)
  // ==========================================

  private async loadState() {

    const reports = await this.sms.loadJson<PendingReport[]>('pendingReports', []);
    const inbound = await this.sms.loadJson<PendingInbound[]>('pendingInbound', []);

    if (Array.isArray(reports)) {
      for (const report of reports) {
        this.pendingReports.set(report.id, report);
      }
    }

    if (Array.isArray(inbound)) {
      this.pendingInbound = inbound;
    }

    this.stateLoaded = true;
  }

  private async persistState() {

    await this.sms.saveJson(
      'pendingReports',
      Array.from(this.pendingReports.values()).map(({ id, result, error }) => ({ id, result, error }))
    );

    await this.sms.saveJson(
      'pendingInbound',
      this.pendingInbound.map(({ message }) => ({ message }))
    );
  }

  // ==========================================
  // HELPERS
  // ==========================================

  private addLog(log: SmsLog) {
    this.logs.unshift(log);

    if (this.logs.length > MAX_LOGS) {
      this.logs.length = MAX_LOGS;
    }
  }

  private markApiError(error: any) {
    this.apiErrorOccurred = true;

    if (error?.status === 401) {
      this.authErrorOccurred = true;
    }
  }

  // ==========================================
  // MAIN PROCESSING CYCLE
  // ==========================================

  async processCycle() {

    if (this.isPolling) {
      return;
    }

    this.isPolling = true;
    this.apiErrorOccurred = false;
    this.authErrorOccurred = false;
    this.medipedStatus = 'Provjera veze...';

    try {

      if (!this.sms.isTokenValid) {
        // Token must be 20-100 characters.
        this.apiErrorOccurred = true;
        this.authErrorOccurred = true;
        return;
      }

      // 1. Fetch the queue FIRST: this call is also the "phone is alive" signal.
      const queue = await this.fetchQueue();

      // Messages whose report is still pending must not be sent again.
      const skipIds = new Set(this.pendingReports.keys());

      // 2. Retry reports that previously failed.
      await this.retryPendingReports();

      // 3. Retrieve incoming SMS messages.
      await this.collectIncomingMessages();

      // 4. Forward incoming replies to Mediped.
      await this.forwardPendingMessages();

      // 5. Send the queued SMS messages.
      await this.sendQueuedMessages(queue, skipIds);

    } catch (error) {

      console.error('Processing cycle failed:', error);

    } finally {

      this.lastCheckAt = new Date();
      this.medipedConnected = !this.apiErrorOccurred;

      if (this.authErrorOccurred) {
        this.medipedStatus = 'Neispravan token - provjerite postavke';
      } else if (this.medipedConnected) {
        this.medipedStatus = 'Povezano';
      } else {
        this.medipedStatus = 'Nedostupno - provjerite vezu';
      }

      this.isPolling = false;
    }
  }

  // ==========================================
  // OUTGOING SMS
  // ==========================================

  private async fetchQueue(): Promise<QueuedSms[]> {

    try {

      const result = await this.sms.getSmsQueue();

      if (result?.response !== 'Success' || !Array.isArray(result.messages)) {
        console.error('Mediped returned an unsuccessful response.');
        return [];
      }

      return result.messages;

    } catch (error) {

      this.markApiError(error);
      console.error('Failed to retrieve SMS queue:', error);
      return [];

    }
  }

  private async sendQueuedMessages(messages: QueuedSms[], skipIds: Set<number>) {

    if (messages.length === 0) {
      return;
    }

    if (!(await this.sms.hasPermissions())) {
      console.warn('SMS permissions are missing - not sending.');
      return;
    }

    for (const message of messages) {

      if (skipIds.has(message.id)) {
        continue;
      }

      await this.processQueuedSms(message);
    }
  }

  async processQueuedSms(message: QueuedSms) {

    // Don't send a message again while its report is pending.
    if (this.pendingReports.has(message.id)) {
      return;
    }

    const to = this.sms.normalizePhone(message.to);

    let report: PendingReport;

    try {

      // Resolves only when Android confirms the SMS was really sent.
      await this.sms.sendSms(to, message.message);

      const log: SmsLog = {
        type: 'sent',
        number: to,
        text: message.message,
        timestamp: new Date(),
        status: 'SMS sent by Android'
      };

      this.addLog(log);

      report = {
        id: message.id,
        result: 'sent',
        log
      };

    } catch (error: any) {

      const errorMessage = (
        error?.message || 'Unknown SMS sending error'
      ).substring(0, 250);

      const log: SmsLog = {
        type: 'sent',
        number: to,
        text: message.message,
        timestamp: new Date(),
        status: 'SMS sending failed'
      };

      this.addLog(log);

      report = {
        id: message.id,
        result: 'failed',
        error: errorMessage,
        log
      };

    }

    // Save the result BEFORE reporting it, so an app restart can't cause a duplicate SMS.
    this.pendingReports.set(report.id, report);
    await this.persistState();

    await this.submitReport(report);
  }

  // ==========================================
  // REPORT SMS RESULT
  // ==========================================

  async submitReport(report: PendingReport) {

    try {

      await this.sms.reportSms(
        report.id,
        report.result,
        report.error
      );

      if (report.result === 'sent') {
        this.sentCount++;
      } else {
        this.failedCount++;
      }

      if (report.log) {
        report.log.status = report.result === 'sent'
          ? 'SMS sent - reported to Mediped'
          : 'SMS failed - reported to Mediped';
      }

      this.pendingReports.delete(report.id);
      await this.persistState();

    } catch (error: any) {

      console.error(
        'Failed to report SMS result:',
        report.id,
        error
      );

      const status = error?.status;

      // These errors won't become valid by retrying.
      if (status === 404 || status === 422) {

        if (report.log) {
          report.log.status = `Report rejected by Mediped (HTTP ${status})`;
        }

        this.pendingReports.delete(report.id);
        await this.persistState();

        return;
      }

      this.markApiError(error);

      // Keep the report (already stored) for another attempt.
      if (report.log) {
        report.log.status = 'Waiting to report result to Mediped';
      }

    }

  }

  async retryPendingReports() {

    for (const report of Array.from(this.pendingReports.values())) {

      await this.submitReport(report);

    }

  }

  // ==========================================
  // INCOMING SMS
  // ==========================================

  async collectIncomingMessages() {

    try {

      const result = await this.sms.getReceivedMessages();
      const received = result?.messages ?? [];

      if (received.length === 0) {
        return;
      }

      const knownIds = new Set(this.pendingInbound.map(item => item.message.id));
      const handledIds: string[] = [];

      for (const message of received) {

        handledIds.push(message.id);

        // Already stored (e.g. app restarted before the acknowledgement).
        if (knownIds.has(message.id)) {
          continue;
        }

        const normalizedText = (message.text || '').trim().toUpperCase();

        const log: SmsLog = {
          type: 'received',
          number: message.from,
          text: message.text,
          timestamp: new Date(message.timestamp),
          status: ''
        };

        this.addLog(log);
        this.receivedCount++;

        // Mediped accepts only DA or NE.
        if (normalizedText !== 'DA' && normalizedText !== 'NE') {

          log.status = 'Ignored - not a DA/NE response';

          continue;
        }

        log.status = 'Waiting to forward to Mediped';

        this.pendingInbound.push({
          message: {
            ...message,
            from: this.sms.normalizePhone(message.from),
            text: normalizedText
          },
          log
        });

        knownIds.add(message.id);

      }

      // Save first, THEN acknowledge. If the app dies in between,
      // the messages are read again and skipped by id above.
      await this.persistState();
      await this.sms.ackReceivedMessages(handledIds);

    } catch (error) {

      console.error(
        'Failed to retrieve incoming SMS:',
        error
      );

    }

  }

  // ==========================================
  // FORWARD INCOMING SMS TO MEDIPED
  // ==========================================

  async forwardPendingMessages() {

    const remaining: PendingInbound[] = [];

    for (const item of this.pendingInbound) {

      try {

        await this.sms.forwardIncomingSms(
          item.message.from,
          item.message.text
        );

        if (item.log) {
          item.log.status = 'Forwarded to Mediped';
        }

        this.forwardedCount++;

      } catch (error: any) {

        const status = error?.status;

        console.error(
          'Failed to forward incoming SMS:',
          error
        );

        // These are permanent responses, not connection errors.
        if (status === 404 || status === 409 || status === 422) {

          if (item.log) {
            item.log.status = `Mediped rejected response (HTTP ${status})`;
          }

          continue;
        }

        this.markApiError(error);

        // Keep the message for another attempt.
        if (item.log) {
          item.log.status = 'Waiting for connection to Mediped';
        }

        remaining.push(item);

      }

    }

    const changed = remaining.length !== this.pendingInbound.length;

    this.pendingInbound = remaining;

    if (changed) {
      await this.persistState();
    }

  }

  // ==========================================
  // MANUAL SMS (FOR TESTING - remove in production)
  // ==========================================

  async sendSms() {

    if (!this.to.trim() || !this.text.trim()) {

      this.showAlert(
        'Molim Vas unesite broj telefona i poruku.'
      );

      return;
    }

    try {

      const to = this.sms.normalizePhone(this.to);

      const result = await this.sms.sendSms(
        to,
        this.text
      );

      this.addLog({
        type: 'sent',
        number: to,
        text: this.text,
        timestamp: new Date(),
        status: 'Manual SMS - sent'
      });

      this.text = '';

      this.showAlert(result.message);

    } catch (error: any) {

      this.showAlert(
        error?.message || 'Neuspjelo slanje SMS-a.'
      );

    }

  }

  // ==========================================
  // ALERT
  // ==========================================

  private async showAlert(message: string) {

    const alert = await this.alert.create({
      message,
      buttons: ['OK']
    });

    await alert.present();

  }

}
