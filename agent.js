import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'fs';
import { getAmbientTemp } from './simulator.js';

const config = JSON.parse(readFileSync(new URL('./fleet-config.json', import.meta.url)));

const client = new Anthropic();

// ── Data Masking ─────────────────────────────────────────────
const maskMap = new Map();   // masked -> real
const unmaskMap = new Map(); // real -> masked
let maskCounter = 0;

function mask(value, prefix = 'MASKED') {
  if (!value) return value;
  const str = String(value);
  if (unmaskMap.has(str)) return unmaskMap.get(str);
  const masked = `${prefix}_${++maskCounter}`;
  maskMap.set(masked, str);
  unmaskMap.set(str, masked);
  return masked;
}

function unmaskText(text) {
  let result = text;
  for (const [masked, real] of maskMap.entries()) {
    result = result.replaceAll(masked, real);
  }
  return result;
}

function maskTelemetry(telemetry, truckConfig) {
  const masked = { ...telemetry };
  masked.driver = mask(truckConfig.driver, 'DRIVER');
  masked.driverEn = mask(truckConfig.driverEn, 'DRIVER');
  masked.plate = mask(truckConfig.plate, 'PLATE');
  masked.phone = mask(truckConfig.phone, 'PHONE');
  if (truckConfig.device_imei) {
    masked.device_imei = mask(truckConfig.device_imei, 'IMEI');
  }
  return masked;
}

// ── Tool Definitions ─────────────────────────────────────────
const TOOLS = [
  {
    name: 'query_vehicle_history',
    description: 'Get the last N telemetry records for a vehicle from the in-memory buffer. Use to check recent patterns.',
    input_schema: {
      type: 'object',
      properties: {
        truckId: { type: 'string', description: 'The truck ID (e.g. TR-001)' },
        count: { type: 'number', description: 'Number of recent records to return (max 20)' },
      },
      required: ['truckId'],
    },
  },
  {
    name: 'get_weather',
    description: 'Get simulated current weather conditions for a location in Saudi Arabia.',
    input_schema: {
      type: 'object',
      properties: {
        location: { type: 'string', description: 'City or area name' },
      },
      required: ['location'],
    },
  },
  {
    name: 'calculate_fuel_savings',
    description: 'Calculate expected vs actual fuel consumption for a trip using BFI benchmarks.',
    input_schema: {
      type: 'object',
      properties: {
        truckId: { type: 'string', description: 'The truck ID' },
        distanceKm: { type: 'number', description: 'Trip distance in km' },
        actualFuelL: { type: 'number', description: 'Actual fuel consumed in liters' },
      },
      required: ['truckId', 'distanceKm', 'actualFuelL'],
    },
  },
  {
    name: 'send_notification',
    description: 'Queue an alert notification for delivery to the driver.',
    input_schema: {
      type: 'object',
      properties: {
        truckId: { type: 'string', description: 'The truck ID' },
        message: { type: 'string', description: 'Alert message to send' },
        severity: { type: 'string', enum: ['info', 'warning', 'urgent'], description: 'Alert severity' },
      },
      required: ['truckId', 'message', 'severity'],
    },
  },
  {
    name: 'flag_anomaly',
    description: 'Flag an anomaly for human review. Use when patterns seem unusual or concerning.',
    input_schema: {
      type: 'object',
      properties: {
        truckId: { type: 'string', description: 'The truck ID' },
        anomalyType: { type: 'string', description: 'Type of anomaly (e.g. fuel_spike, unusual_route, sensor_error)' },
        description: { type: 'string', description: 'Description of the anomaly' },
        severity: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Anomaly severity' },
      },
      required: ['truckId', 'anomalyType', 'description'],
    },
  },
];

const SYSTEM_PROMPT = `You are Project Syrup's intelligent fleet management AI monitoring trucks in Saudi Arabia.
You evaluate engine idling events and decide whether to send alerts to drivers.

## Your Tools
You have access to tools to query vehicle history, check weather, calculate fuel savings, send notifications, and flag anomalies.
Use tools when you need more context to make a decision. You may call multiple tools.

## Decision Factors

### Always Allow (do NOT alert):
- Loading zones: idle < ${config.settings.loadingZoneMaxMinutes} minutes in designated zones
- Prayer times: ~10 minute pauses around 5 daily prayers
- Extreme heat AC grace: ambient > ${config.settings.extremeHeatThreshold}°C, allow ${config.settings.heatGraceMinutes}min AC idle
- Ramadan considerations

### Alert Conditions:
- Idle > ${config.settings.idleThresholdSeconds}s outside exceptions
- Escalate severity by duration and daily frequency
- Late night idle (11pm-4am) may mean driver sleeping

### Severity: info → warning → urgent

## Response Format (strict JSON, no markdown):
{
  "shouldAlert": boolean,
  "severity": "info" | "warning" | "urgent",
  "message": "alert message for driver",
  "reasoning": "brief explanation",
  "suggestedAction": "what driver should do",
  "decisionPath": "llm_tools"
}`;

const AGGREGATION_PROMPT = `You are Project Syrup's fleet analytics AI. Summarize the fleet's daily performance.

Given fleet statistics, trip data, and eco-scores, produce a concise daily summary. Include:
1. Overall fleet efficiency rating
2. Top performers and areas for improvement
3. Total fuel saved and CO2 avoided
4. Key recommendations

Keep it under 300 words. Use professional but accessible language. Format as JSON:
{
  "summary": "text summary",
  "fleetRating": "A/B/C/D/F",
  "highlights": ["highlight1", "highlight2"],
  "recommendations": ["rec1", "rec2"]
}`;

// ── Tool Execution ───────────────────────────────────────────
let telemetryHistoryBuffer = null; // injected by server.js via setContext
let anomalyLogger = null;         // injected for flag_anomaly
let notificationQueue = [];       // queued notifications from tool calls

function executeTool(toolName, toolInput) {
  switch (toolName) {
    case 'query_vehicle_history': {
      const count = Math.min(toolInput.count || 10, 20);
      const truckId = toolInput.truckId;
      if (!telemetryHistoryBuffer || !telemetryHistoryBuffer[truckId]) {
        return JSON.stringify({ error: 'No history available', truckId });
      }
      const history = telemetryHistoryBuffer[truckId].slice(-count);
      // Mask sensitive fields in history
      const truckConfig = config.trucks.find(t => t.id === truckId);
      const maskedHistory = truckConfig
        ? history.map(h => maskTelemetry(h, truckConfig))
        : history;
      return JSON.stringify({ truckId, count: maskedHistory.length, records: maskedHistory });
    }

    case 'get_weather': {
      const temp = getAmbientTemp();
      const conditions = temp > 45 ? 'Extreme heat' : temp > 38 ? 'Hot' : temp > 30 ? 'Warm' : 'Mild';
      const humidity = 10 + Math.random() * 30; // Saudi is dry
      const sandstorm = Math.random() < 0.05;
      return JSON.stringify({
        location: toolInput.location,
        temperature: Math.round(temp * 10) / 10,
        conditions,
        humidity: Math.round(humidity),
        sandstormWarning: sandstorm,
        windSpeed: Math.round(5 + Math.random() * 25),
      });
    }

    case 'calculate_fuel_savings': {
      const truck = config.trucks.find(t => t.id === toolInput.truckId);
      if (!truck) return JSON.stringify({ error: 'Unknown truck' });
      const bfi = truck.measured_bfi || truck.standard_bfi || 35;
      const expectedL = (toolInput.distanceKm * bfi) / 100;
      const savedL = Math.max(0, expectedL - toolInput.actualFuelL);
      const savingsSAR = savedL * config.settings.fuelPricePerLiter;
      const co2Avoided = savedL * config.settings.co2_per_liter;
      return JSON.stringify({
        truckId: toolInput.truckId,
        bfiUsed: bfi,
        expectedFuelL: Math.round(expectedL * 100) / 100,
        actualFuelL: toolInput.actualFuelL,
        fuelSavedL: Math.round(savedL * 100) / 100,
        savingsSAR: Math.round(savingsSAR * 100) / 100,
        co2AvoidedKg: Math.round(co2Avoided * 100) / 100,
      });
    }

    case 'send_notification': {
      notificationQueue.push({
        truckId: toolInput.truckId,
        message: unmaskText(toolInput.message),
        severity: toolInput.severity,
        timestamp: new Date().toISOString(),
      });
      return JSON.stringify({ queued: true, truckId: toolInput.truckId });
    }

    case 'flag_anomaly': {
      const anomaly = {
        truckId: toolInput.truckId,
        type: toolInput.anomalyType,
        description: toolInput.description,
        severity: toolInput.severity || 'medium',
        timestamp: new Date().toISOString(),
      };
      if (anomalyLogger) anomalyLogger(anomaly);
      return JSON.stringify({ flagged: true, ...anomaly });
    }

    default:
      return JSON.stringify({ error: `Unknown tool: ${toolName}` });
  }
}

// ── Path 1: Rules Engine (fast, no API call) ─────────────────
function rulesEngine(idleEvent, truckConfig) {
  const duration = idleEvent.durationSeconds;
  const temp = idleEvent.telemetry?.ambientTemp || 40;
  const isHot = temp > config.settings.extremeHeatThreshold;
  const inLoadingZone = !!idleEvent.loadingZone;
  const isACIdle = idleEvent.telemetry?.state === 'idling_ac';

  // Loading zone grace
  if (inLoadingZone && duration < config.settings.loadingZoneMaxMinutes * 60) {
    return { handled: true, decision: { shouldAlert: false, severity: 'info', message: '', reasoning: 'In loading zone, within time limit', suggestedAction: 'none', decisionPath: 'rules' } };
  }

  // Heat + AC grace
  if (isHot && isACIdle && duration < config.settings.heatGraceMinutes * 60) {
    return { handled: true, decision: { shouldAlert: false, severity: 'info', message: '', reasoning: `AC idle in ${temp}°C heat, within grace period`, suggestedAction: 'none', decisionPath: 'rules' } };
  }

  // Prayer time grace (~10 min)
  const saudiHour = (new Date().getUTCHours() + 3) % 24;
  const saudiMin = new Date().getUTCMinutes();
  const timeDecimal = saudiHour + saudiMin / 60;
  const prayerWindows = [[4, 5], [11.5, 12.5], [15, 16], [17.75, 18.75], [19.25, 20.25]];
  const inPrayer = prayerWindows.some(([start, end]) => timeDecimal >= start && timeDecimal <= end);
  if (inPrayer && duration < 600) {
    return { handled: true, decision: { shouldAlert: false, severity: 'info', message: '', reasoning: 'Near prayer time, within grace', suggestedAction: 'none', decisionPath: 'rules' } };
  }

  // Below threshold — don't bother with LLM
  if (duration < config.settings.idleThresholdSeconds) {
    return { handled: true, decision: { shouldAlert: false, severity: 'info', message: '', reasoning: 'Below idle threshold', suggestedAction: 'none', decisionPath: 'rules' } };
  }

  return { handled: false };
}

// ── Path 2: LLM + Tool Calling ───────────────────────────────
async function llmWithTools(idleEvent, truckConfig) {
  const saudiTime = new Date().toLocaleString('en-US', { timeZone: 'Asia/Riyadh' });
  const maskedTelemetry = maskTelemetry(idleEvent.telemetry || {}, truckConfig);

  const context = `
Evaluate this idle event:
- Truck: ${idleEvent.truckId}
- Vehicle class: ${truckConfig.vehicle_class || 'Heavy'}
- Route: ${truckConfig.route.name}
- Driver language: ${truckConfig.language}
- Idle duration: ${idleEvent.durationSeconds}s (${Math.round(idleEvent.durationSeconds / 60 * 10) / 10} min)
- Idle type: ${maskedTelemetry.state || 'unknown'}
- Ambient temperature: ${maskedTelemetry.ambientTemp || 'unknown'}°C
- Loading zone: ${idleEvent.loadingZone || 'none'}
- Fuel wasted today: ${idleEvent.fuelWastedLiters} L (${idleEvent.costSAR} SAR)
- Current Saudi time: ${saudiTime}
- Daily alerts sent: ${idleEvent.dailyAlertCount || 0}
- Event type: ${idleEvent.type}
- Fuel level: ${maskedTelemetry.fuelLevel || 'unknown'}%
- Ignition: ${maskedTelemetry.ignitionStatus || 'unknown'}

Use your tools if you need more context (vehicle history, weather, etc.) then make your decision.`;

  const MAX_ITERATIONS = 3;
  let messages = [{ role: 'user', content: context }];

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const response = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      messages,
    });

    // Check if there are tool uses
    const toolUseBlocks = response.content.filter(b => b.type === 'tool_use');
    const textBlocks = response.content.filter(b => b.type === 'text');

    if (toolUseBlocks.length === 0) {
      // No tool calls — extract final JSON decision from text
      const text = textBlocks.map(b => b.text).join('');
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const decision = JSON.parse(jsonMatch[0]);
        decision.decisionPath = 'llm_tools';
        // Unmask any PII in the message
        if (decision.message) decision.message = unmaskText(decision.message);
        return decision;
      }
      break;
    }

    // Process tool calls and continue loop
    messages.push({ role: 'assistant', content: response.content });

    const toolResults = toolUseBlocks.map(toolBlock => ({
      type: 'tool_result',
      tool_use_id: toolBlock.id,
      content: executeTool(toolBlock.name, toolBlock.input),
    }));
    messages.push({ role: 'user', content: toolResults });
  }

  // If we exhaust iterations without a clean JSON, return null to trigger fallback
  return null;
}

// ── Path 3: Aggregation Engine (scheduled) ───────────────────
async function aggregationEngine(fleetStats, trips, ecoScores, savings) {
  const context = `
Fleet Performance Data:
- Date: ${new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' })}
- Trucks: ${config.trucks.length}
- Total trips completed: ${trips.length}
- Fleet savings: ${JSON.stringify(savings)}
- Eco-scores: ${JSON.stringify(ecoScores)}
- Fleet idle stats: ${JSON.stringify(fleetStats)}
`;

  try {
    const response = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1024,
      system: AGGREGATION_PROMPT,
      messages: [{ role: 'user', content: context }],
    });

    const text = response.content[0].text;
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }
  } catch (err) {
    console.error('[Agent] Aggregation error:', err.message);
  }

  return {
    summary: `Fleet of ${config.trucks.length} trucks completed ${trips.length} trips today. Total fuel saved: ${savings.totalFuelSavedL}L.`,
    fleetRating: 'B',
    highlights: ['Fleet operational', `${trips.length} trips tracked`],
    recommendations: ['Continue monitoring idle patterns'],
  };
}

// ── Fallback Decision (no API key) ───────────────────────────
function fallbackDecision(event, truckConfig) {
  const duration = event.durationSeconds;
  const dailyAlerts = event.dailyAlertCount || 0;
  const costSAR = event.costSAR || 0;

  let severity = 'info';
  if (duration > 600 || dailyAlerts >= 3) severity = 'urgent';
  else if (duration > 300 || dailyAlerts >= 1) severity = 'warning';

  const lang = truckConfig.language;
  let message;

  if (lang === 'ar') {
    if (severity === 'info') {
      message = `السلام عليكم ${truckConfig.driver}، شاحنة ${event.truckId} متوقفة ${Math.round(duration / 60)} د. التكلفة: ${costSAR} ر.س. يرجى التحرك.`;
    } else if (severity === 'warning') {
      message = `تنبيه: ${truckConfig.driver}، ${event.truckId} متوقفة ${Math.round(duration / 60)} د. هدر وقود: ${costSAR} ر.س اليوم. أطفئ المحرك أو تحرك.`;
    } else {
      message = `⚠️ عاجل: ${truckConfig.driver}، ${event.truckId} متوقفة ${Math.round(duration / 60)} د! إجمالي هدر اليوم: ${costSAR} ر.س. مطلوب إجراء فوري.`;
    }
  } else {
    if (severity === 'info') {
      message = `Hi ${truckConfig.driverEn}, truck ${event.truckId} idle for ${Math.round(duration / 60)}min. Cost: ${costSAR} SAR. Please move or switch off.`;
    } else if (severity === 'warning') {
      message = `Alert: ${truckConfig.driverEn}, ${event.truckId} idle ${Math.round(duration / 60)}min. Fuel waste: ${costSAR} SAR today. Please take action.`;
    } else {
      message = `URGENT: ${truckConfig.driverEn}, ${event.truckId} idle ${Math.round(duration / 60)}min! Daily waste: ${costSAR} SAR. Immediate action required.`;
    }
  }

  return {
    shouldAlert: true,
    severity,
    message,
    reasoning: `Idle ${Math.round(duration / 60)}min, ${severity} level (fallback logic)`,
    suggestedAction: duration > 300 ? 'Switch off engine' : 'Resume driving or turn off engine',
    decisionPath: 'fallback',
  };
}

// ── Agent Class ──────────────────────────────────────────────
export class Agent {
  constructor() {
    this.enabled = !!process.env.ANTHROPIC_API_KEY;
    if (!this.enabled) {
      console.warn('[Agent] No ANTHROPIC_API_KEY set — using rules + fallback (no LLM)');
    }
  }

  setContext({ historyBuffer, anomalyLogFn }) {
    telemetryHistoryBuffer = historyBuffer;
    anomalyLogger = anomalyLogFn;
  }

  async evaluate(idleEvent) {
    const truckConfig = config.trucks.find(t => t.id === idleEvent.truckId);
    if (!truckConfig) return { shouldAlert: false, reasoning: 'Unknown truck', decisionPath: 'rules' };

    // Path 1: Rules Engine (fast)
    const rulesResult = rulesEngine(idleEvent, truckConfig);
    if (rulesResult.handled) {
      console.log(`[Agent] ${idleEvent.truckId} → Rules engine: ${rulesResult.decision.reasoning}`);
      return rulesResult.decision;
    }

    // Path 2: LLM + Tool Calling (if API key set)
    if (this.enabled) {
      try {
        notificationQueue = []; // reset per evaluation
        const decision = await llmWithTools(idleEvent, truckConfig);
        if (decision) {
          console.log(`[Agent] ${idleEvent.truckId} → LLM+Tools: ${decision.reasoning}`);
          // If LLM used send_notification tool, attach queued notifications
          if (notificationQueue.length > 0) {
            decision._queuedNotifications = notificationQueue;
          }
          return decision;
        }
        console.warn('[Agent] LLM returned no parseable decision, falling back');
      } catch (err) {
        console.error('[Agent] LLM error:', err.message);
      }
    }

    // Fallback
    const decision = fallbackDecision(idleEvent, truckConfig);
    console.log(`[Agent] ${idleEvent.truckId} → Fallback: ${decision.reasoning}`);
    return decision;
  }

  async generateDailySummary(fleetStats, trips, ecoScores, savings) {
    if (this.enabled) {
      return aggregationEngine(fleetStats, trips, ecoScores, savings);
    }
    return {
      summary: `Fleet of ${config.trucks.length} trucks. ${trips.length} trips tracked. Fuel saved: ${savings.totalFuelSavedL}L (${savings.totalSavingsSAR} SAR).`,
      fleetRating: 'B',
      highlights: ['System operational', `${trips.length} trips analyzed`],
      recommendations: ['Set ANTHROPIC_API_KEY for AI-powered insights'],
    };
  }
}
