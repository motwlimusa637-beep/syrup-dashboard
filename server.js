import express from 'express';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { FleetSimulator } from './simulator.js';
import { IdleDetector } from './idle-detector.js';
import { Agent } from './agent.js';
import { Alerter } from './alerter.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(__dirname, 'fleet-config.json')));

const app = express();
const PORT = process.env.PORT || 3000;

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET');
  next();
});

// Subsystems
const simulator = new FleetSimulator();
const detector = new IdleDetector();
const agent = new Agent();
const alerter = new Alerter();

// Latest telemetry per truck
const latestTelemetry = {};

// Telemetry history buffer (last 100 per truck) for agent tool calls
const telemetryHistory = {};

// SSE clients
const sseClients = new Set();

// Latest daily summary
let latestDailySummary = null;

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
}

// ── Inject context into agent ────────────────────────────────
agent.setContext({
  historyBuffer: telemetryHistory,
  anomalyLogFn: (anomaly) => alerter.logAnomaly(anomaly),
});

// ── Pipeline Wiring ──────────────────────────────────────────

simulator.on('telemetry', (telemetry) => {
  latestTelemetry[telemetry.truckId] = telemetry;

  // Add to history buffer (max 100 per truck)
  if (!telemetryHistory[telemetry.truckId]) telemetryHistory[telemetry.truckId] = [];
  telemetryHistory[telemetry.truckId].push(telemetry);
  if (telemetryHistory[telemetry.truckId].length > 100) {
    telemetryHistory[telemetry.truckId].shift();
  }

  detector.processTelemetry(telemetry);
  broadcast('telemetry', telemetry);
});

// Trip completed from simulator → process through detector for savings
simulator.on('trip_completed', (tripData) => {
  const tripRecord = detector.processTrip(tripData);
  if (tripRecord) {
    broadcast('trip_completed', tripRecord);
    // Also broadcast updated eco-scores
    const ecoScores = detector.getEcoScores();
    broadcast('eco_score', ecoScores);
  }
});

detector.on('idle_started', (event) => {
  broadcast('idle_event', { ...event, type: 'idle_started' });
});

detector.on('idle_ended', (event) => {
  broadcast('idle_event', { ...event, type: 'idle_ended' });
});

// Processing queue to avoid concurrent Claude calls
let processing = false;
const eventQueue = [];

async function processIdleEvent(event) {
  try {
    const decision = await agent.evaluate(event);
    broadcast('agent_decision', { truckId: event.truckId, decision, event });

    if (decision.shouldAlert) {
      const result = await alerter.sendAlert(event.truckId, decision);
      if (result.sent && result.alert) {
        detector.incrementAlertCount(event.truckId);
        broadcast('alert_sent', result.alert);
      }
    }
  } catch (err) {
    console.error(`[Pipeline] Error processing idle event for ${event.truckId}:`, err.message);
  }
}

async function drainQueue() {
  if (processing) return;
  processing = true;
  while (eventQueue.length > 0) {
    const event = eventQueue.shift();
    await processIdleEvent(event);
  }
  processing = false;
}

detector.on('idle_threshold_exceeded', (event) => {
  broadcast('idle_event', event);
  eventQueue.push(event);
  drainQueue();
});

detector.on('idle_continuing', (event) => {
  broadcast('idle_event', event);
  eventQueue.push(event);
  drainQueue();
});

// WhatsApp status changes
alerter.onStatusChange = (state) => {
  broadcast('whatsapp_status', { state });
};

// ── Periodic Aggregation (every 5 min) ───────────────────────
async function runAggregation() {
  try {
    const fleetStats = detector.getAllDailyStats();
    const trips = detector.getTrips(100);
    const ecoScores = detector.getEcoScores();
    const savings = detector.getFleetSavings();

    latestDailySummary = await agent.generateDailySummary(fleetStats, trips, ecoScores, savings);
    latestDailySummary.generatedAt = new Date().toISOString();
    broadcast('daily_summary', latestDailySummary);
    console.log('[Aggregation] Daily summary updated');
  } catch (err) {
    console.error('[Aggregation] Error:', err.message);
  }
}

// ── Express Routes ───────────────────────────────────────────

app.use(express.static(join(__dirname, 'public')));

app.get('/api/fleet', (req, res) => {
  const fleet = config.trucks.map(truck => {
    const telemetry = latestTelemetry[truck.id] || null;
    const idleStatus = detector.getFleetStatus()[truck.id];
    return {
      ...truck,
      telemetry,
      idle: idleStatus,
    };
  });
  res.json(fleet);
});

app.get('/api/alerts', (req, res) => {
  const limit = parseInt(req.query.limit) || 50;
  res.json(alerter.getAlerts(limit));
});

app.get('/api/stats', (req, res) => {
  res.json(detector.getAllDailyStats());
});

app.get('/api/status', (req, res) => {
  res.json({
    whatsapp: alerter.getConnectionState(),
    trucks: Object.keys(latestTelemetry).length,
    uptime: process.uptime(),
    agentEnabled: agent.enabled,
  });
});

// New endpoints
app.get('/api/trips', (req, res) => {
  const limit = parseInt(req.query.limit) || 50;
  res.json(detector.getTrips(limit));
});

app.get('/api/savings', (req, res) => {
  res.json(detector.getFleetSavings());
});

app.get('/api/eco-scores', (req, res) => {
  res.json(detector.getEcoScores());
});

app.get('/api/monthly-report', (req, res) => {
  const report = detector.getMonthlyReport(alerter.alerts.length);
  res.json(report);
});

app.get('/api/daily-summary', (req, res) => {
  res.json(latestDailySummary || { summary: 'No summary generated yet. Check back in a few minutes.', fleetRating: '-', highlights: [], recommendations: [] });
});

app.get('/api/anomalies', (req, res) => {
  const limit = parseInt(req.query.limit) || 50;
  res.json(alerter.getAnomalies(limit));
});

app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  res.write(`event: connected\ndata: ${JSON.stringify({ time: new Date().toISOString() })}\n\n`);
  sseClients.add(res);

  // Send current state
  for (const [truckId, telemetry] of Object.entries(latestTelemetry)) {
    res.write(`event: telemetry\ndata: ${JSON.stringify(telemetry)}\n\n`);
  }

  const heartbeat = setInterval(() => {
    try { res.write(`event: heartbeat\ndata: ${JSON.stringify({ time: new Date().toISOString() })}\n\n`); }
    catch { clearInterval(heartbeat); sseClients.delete(res); }
  }, config.settings.sseHeartbeatMs);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

// ── Start ────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n${'═'.repeat(54)}`);
  console.log(`  Project Syrup — AI Fleet Fuel Optimization`);
  console.log(`${'═'.repeat(54)}`);
  console.log(`  Dashboard:    http://localhost:${PORT}`);
  console.log(`  Fleet:        ${config.trucks.length} trucks`);
  console.log(`  Agent:        ${agent.enabled ? 'Claude AI (Rules + LLM + Tools)' : 'Rules + Fallback (set ANTHROPIC_API_KEY)'}`);
  console.log(`  Idle:         >${config.settings.idleThresholdSeconds}s threshold`);
  console.log(`  Cooldown:     ${config.settings.cooldownMinutes}min between alerts`);
  console.log(`  Syrup Fee:    ${config.settings.syrup_cut_percent}% of savings`);
  console.log(`  CO2 Factor:   ${config.settings.co2_per_liter} kg/L`);
  console.log(`${'═'.repeat(54)}\n`);

  simulator.start();
  alerter.initialize();

  // Run first aggregation after 30s, then every 5 min
  setTimeout(runAggregation, 30000);
  setInterval(runAggregation, 5 * 60 * 1000);
});

process.on('SIGINT', () => {
  console.log('\nShutting down Project Syrup...');
  simulator.stop();
  process.exit(0);
});
