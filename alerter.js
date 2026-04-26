import pkg from 'whatsapp-web.js';
const { Client, LocalAuth } = pkg;
import qrcode from 'qrcode-terminal';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(__dirname, 'fleet-config.json')));
const ALERTS_PATH = join(__dirname, 'data', 'alerts.json');

function ensureDataDir() {
  const dir = join(__dirname, 'data');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

export class Alerter {
  constructor() {
    this.client = null;
    this.ready = false;
    this.connectionState = 'disconnected';
    this.cooldowns = {}; // truckId → last alert timestamp
    this.alerts = [];
    this.anomalies = [];
    this.onStatusChange = null;
    ensureDataDir();
    this.loadAlerts();
  }

  loadAlerts() {
    try {
      if (existsSync(ALERTS_PATH)) {
        this.alerts = JSON.parse(readFileSync(ALERTS_PATH, 'utf-8'));
      }
    } catch { this.alerts = []; }
  }

  saveAlerts() {
    try {
      writeFileSync(ALERTS_PATH, JSON.stringify(this.alerts.slice(-500), null, 2));
    } catch (err) {
      console.error('[Alerter] Failed to save alerts:', err.message);
    }
  }

  async initialize() {
    console.log('[Alerter] Initializing WhatsApp client...');
    this.connectionState = 'initializing';

    try {
      this.client = new Client({
        authStrategy: new LocalAuth({ dataPath: join(__dirname, '.wwebjs_auth') }),
        puppeteer: {
          headless: true,
          args: ['--no-sandbox', '--disable-setuid-sandbox'],
        },
      });

      this.client.on('qr', (qr) => {
        this.connectionState = 'qr_pending';
        console.log('\n[Alerter] Scan this QR code with WhatsApp:');
        qrcode.generate(qr, { small: true });
        this.notifyStatus();
      });

      this.client.on('ready', () => {
        this.ready = true;
        this.connectionState = 'connected';
        console.log('[Alerter] WhatsApp client ready!');
        this.notifyStatus();
      });

      this.client.on('authenticated', () => {
        this.connectionState = 'authenticated';
        console.log('[Alerter] WhatsApp authenticated');
        this.notifyStatus();
      });

      this.client.on('auth_failure', (msg) => {
        this.connectionState = 'auth_failed';
        console.error('[Alerter] WhatsApp auth failed:', msg);
        this.notifyStatus();
      });

      this.client.on('disconnected', (reason) => {
        this.ready = false;
        this.connectionState = 'disconnected';
        console.warn('[Alerter] WhatsApp disconnected:', reason);
        this.notifyStatus();
      });

      await this.client.initialize();
    } catch (err) {
      this.connectionState = 'disconnected';
      console.error('[Alerter] WhatsApp initialization error:', err.message);
      console.log('[Alerter] Running in log-only mode (alerts logged but not sent via WhatsApp)');
      this.notifyStatus();
    }
  }

  notifyStatus() {
    if (this.onStatusChange) this.onStatusChange(this.connectionState);
  }

  isOnCooldown(truckId) {
    const lastAlert = this.cooldowns[truckId];
    if (!lastAlert) return false;
    const cooldownMs = config.settings.cooldownMinutes * 60 * 1000;
    return (Date.now() - lastAlert) < cooldownMs;
  }

  async sendAlert(truckId, decision) {
    if (this.isOnCooldown(truckId)) {
      console.log(`[Alerter] ${truckId} on cooldown, skipping alert`);
      return { sent: false, reason: 'cooldown' };
    }

    const truck = config.trucks.find(t => t.id === truckId);
    if (!truck) return { sent: false, reason: 'unknown truck' };

    const alertRecord = {
      id: `alert-${Date.now()}-${truckId}`,
      truckId,
      driver: truck.driver,
      driverEn: truck.driverEn,
      phone: truck.phone,
      severity: decision.severity,
      message: decision.message,
      reasoning: decision.reasoning,
      suggestedAction: decision.suggestedAction,
      timestamp: new Date().toISOString(),
      delivered: false,
      method: 'log',
    };

    // Try sending via WhatsApp
    if (this.ready && this.client) {
      try {
        const chatId = truck.phone.replace('+', '') + '@c.us';
        await this.client.sendMessage(chatId, decision.message);
        alertRecord.delivered = true;
        alertRecord.method = 'whatsapp';
        console.log(`[Alerter] WhatsApp sent to ${truck.driverEn} (${truckId}): ${decision.message}`);
      } catch (err) {
        console.error(`[Alerter] WhatsApp send failed for ${truckId}:`, err.message);
        alertRecord.method = 'whatsapp_failed';
      }
    } else {
      console.log(`[Alerter] [LOG-ONLY] ${truckId} → ${truck.driverEn}: ${decision.message}`);
    }

    this.cooldowns[truckId] = Date.now();
    this.alerts.push(alertRecord);
    this.saveAlerts();

    return { sent: true, alert: alertRecord };
  }

  getAlerts(limit = 50) {
    return this.alerts.slice(-limit).reverse();
  }

  logAnomaly(anomaly) {
    const record = {
      id: `anomaly-${Date.now()}-${anomaly.truckId}`,
      ...anomaly,
      timestamp: anomaly.timestamp || new Date().toISOString(),
    };
    this.anomalies.push(record);
    if (this.anomalies.length > 200) this.anomalies = this.anomalies.slice(-200);
    console.log(`[Alerter] Anomaly flagged: ${anomaly.truckId} — ${anomaly.type}: ${anomaly.description}`);
    return record;
  }

  getAnomalies(limit = 50) {
    return this.anomalies.slice(-limit).reverse();
  }

  getConnectionState() {
    return this.connectionState;
  }
}
