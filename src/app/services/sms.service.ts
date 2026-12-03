import { Injectable } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { firstValueFrom, timeout } from 'rxjs';
import { registerPlugin } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';

export interface ReceivedSms {
  id: string;
  from: string;
  text: string;
  timestamp: number;
}

export interface QueuedSms {
  id: number;
  to: string;
  message: string;
  kind: 'reminder' | 'confirmation';
}

export interface SmsQueueResponse {
  response: string;
  messages: QueuedSms[];
}

interface SmsPlugin {
  requestPermissions(): Promise<void>;

  checkPermissions(): Promise<{ sms: string }>;

  sendSms(options: {
    to: string;
    message: string;
  }): Promise<{
    success: boolean;
    message: string;
  }>;

  getReceivedMessages(): Promise<{
    messages: ReceivedSms[];
  }>;

  ackReceivedMessages(options: { ids: string[] }): Promise<void>;
}

const Sms = registerPlugin<SmsPlugin>('Sms');

@Injectable({
  providedIn: 'root'
})
export class SmsService {

  // CHANGE THESE TWO VALUES
  private readonly apiUrl = 'https://YOUR-MEDIPED-DOMAIN.COM/api';
  private readonly apiToken = 'YOUR_API_TOKEN';

  // Every HTTP call gives up after 15 seconds.
  private readonly REQUEST_TIMEOUT = 15000;

  // Token must be 20-100 characters.
  get isTokenValid(): boolean {
    return this.apiToken.length >= 20 && this.apiToken.length <= 100;
  }

  private get headers(): HttpHeaders {
    return new HttpHeaders({
      'Authorization': `Bearer ${this.apiToken}`,
      'Content-Type': 'application/json'
    });
  }

  constructor(private http: HttpClient) {}

  // ==========================================
  // PHONE NUMBERS (Croatian numbers -> +385...)
  // ==========================================

  normalizePhone(raw: string): string {
    const n = (raw || '').replace(/[\s\-().\/]/g, '');

    if (n.startsWith('+')) return n;
    if (n.startsWith('00')) return '+' + n.slice(2);
    if (n.startsWith('385')) return '+' + n;
    if (n.startsWith('0')) return '+385' + n.slice(1);

    return n;
  }

  // ==========================================
  // LOCAL STORAGE (survives app restart)
  // ==========================================

  async loadJson<T>(key: string, fallback: T): Promise<T> {
    try {
      const { value } = await Preferences.get({ key });
      return value ? (JSON.parse(value) as T) : fallback;
    } catch {
      return fallback;
    }
  }

  async saveJson(key: string, value: unknown): Promise<void> {
    try {
      await Preferences.set({ key, value: JSON.stringify(value) });
    } catch (error) {
      console.error('Failed to save state:', key, error);
    }
  }

  // ==========================================
  // ANDROID SMS FUNCTIONS
  // ==========================================

  requestPermissions() {
    return Sms.requestPermissions();
  }

  async hasPermissions(): Promise<boolean> {
    try {
      const status = await Sms.checkPermissions();
      return status.sms === 'granted';
    } catch {
      return false;
    }
  }

  sendSms(to: string, message: string) {
    return Sms.sendSms({ to, message });
  }

  getReceivedMessages() {
    return Sms.getReceivedMessages();
  }

  ackReceivedMessages(ids: string[]) {
    return Sms.ackReceivedMessages({ ids });
  }

  // ==========================================
  // MEDIPED API FUNCTIONS
  // ==========================================

  // 1. Retrieve messages waiting to be sent (also the "phone is alive" signal).

  getSmsQueue(): Promise<SmsQueueResponse> {

    return firstValueFrom(
      this.http.get<SmsQueueResponse>(
        `${this.apiUrl}/sms-queue.php`,
        { headers: this.headers }
      ).pipe(timeout(this.REQUEST_TIMEOUT))
    );
  }

  // 2. Report the result of an SMS sending attempt.

  reportSms(
    id: number,
    result: 'sent' | 'failed',
    error?: string
  ): Promise<any> {

    const body: any = {
      id,
      result
    };

    if (error) {
      body.error = error.substring(0, 250);
    }

    return firstValueFrom(
      this.http.post(
        `${this.apiUrl}/sms-report.php`,
        body,
        { headers: this.headers }
      ).pipe(timeout(this.REQUEST_TIMEOUT))
    );
  }

  // 3. Forward an incoming client response to Mediped.

  forwardIncomingSms(
    from: string,
    text: string
  ): Promise<any> {

    return firstValueFrom(
      this.http.post(
        `${this.apiUrl}/sms-inbound.php`,
        {
          from,
          text: text.trim()
        },
        { headers: this.headers }
      ).pipe(timeout(this.REQUEST_TIMEOUT))
    );
  }
}
