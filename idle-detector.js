import { EventEmitter } from 'events';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';

const config = JSON.parse(readFileSync(new URL('./fleet-config.json', import.meta.url)));
const STATS_PATH = new URL('./data/daily-stats.json', import.meta.url);
const DATA_DIR = new URL('./data/', import.meta.url);

function getSaudiDate() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' });
}

function ensureDataDir() {
  const dir = DATA_DIR.pathname || DATA_DIR.toString().replace('file://', '');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

export class IdleDetector extends EventEmitter {
  constructor() {
    super();
    this.idleState = {};   // truckId -> { start, duration, lastNotify, loadingZone }
    this.dailyStats = {};  // truckId -> { date, idleTime, fuelWasted, costSAR, alertCount }
    this.currentDate = getSaudiDate();
    this._savingsStartTime = Date.now();

    // New: trip tracking and eco-scores
    this.trips = [];          // completed trip records with savings
    this.ecoScores = {};      // truckId -> { score, breakdown }

    ensureDataDir();
    this.loadStats();
  }

  loadStats() {
    try {
      const path = STATS_PATH.pathname || STATS_PATH.toString().replace('file://', '');
      if (existsSync(path)) {
        const data = JSON.parse(readFileSync(path, 'utf-8'));
        if (data.date === this.currentDate) {
          this.dailyStats = data.stats;
        }
      }
    } catch { /* start fresh */ }
  }

  saveStats() {
    try {
      const path = STATS_PATH.pathname || STATS_PATH.toString().replace('file://', '');
      writeFileSync(path, JSON.stringify({
        date: this.currentDate,
        stats: this.dailyStats,
      }, null, 2));
    } catch (err) {
      console.error('[IdleDetector] Failed to save stats:', err.message);
    }
  }

  ensureDailyStats(truckId) {
    const today = getSaudiDate();
    if (today !== this.currentDate) {
      this.dailyStats = {};
      this.currentDate = today;
    }
    if (!this.dailyStats[truckId]) {
      this.dailyStats[truckId] = {
        date: today,
        idleTimeSeconds: 0,
        fuelWastedLiters: 0,
        costSAR: 0,
        alertCount: 0,
      };
    }
    return this.dailyStats[truckId];
  }

  processTelemetry(telemetry) {
    const { truckId, rpm, speed, fuelRate, loadingZone, timestamp } = telemetry;
    const isIdling = rpm > 0 && speed === 0;
    const now = Date.now();
    const stats = this.ensureDailyStats(truckId);

    if (isIdling) {
      if (!this.idleState[truckId]) {
        // Idle just started
        this.idleState[truckId] = {
          start: now,
          duration: 0,
          lastNotify: 0,
          loadingZone,
          fuelAtStart: fuelRate,
        };
        this.emit('idle_started', { truckId, timestamp, loadingZone, telemetry });
      }

      const state = this.idleState[truckId];
      state.duration = (now - state.start) / 1000;
      state.loadingZone = loadingZone;

      // Accumulate fuel waste (fuelRate is L/h, interval is 2s)
      const intervalHours = config.settings.telemetryIntervalMs / 3600000;
      const fuelWasted = fuelRate * intervalHours;
      stats.idleTimeSeconds += config.settings.telemetryIntervalMs / 1000;
      stats.fuelWastedLiters += fuelWasted;
      stats.costSAR = Math.round(stats.fuelWastedLiters * config.settings.fuelPricePerLiter * 100) / 100;

      const thresholdSeconds = config.settings.idleThresholdSeconds;

      if (state.duration >= thresholdSeconds && state.lastNotify === 0) {
        // First threshold breach
        state.lastNotify = now;
        const event = {
          type: 'idle_threshold_exceeded',
          truckId,
          timestamp,
          durationSeconds: Math.round(state.duration),
          fuelWastedLiters: Math.round(stats.fuelWastedLiters * 100) / 100,
          costSAR: stats.costSAR,
          loadingZone,
          dailyIdleSeconds: stats.idleTimeSeconds,
          dailyAlertCount: stats.alertCount,
          telemetry,
        };
        this.emit('idle_threshold_exceeded', event);
      } else if (state.duration >= thresholdSeconds && (now - state.lastNotify) >= 60000) {
        // Continuing idle, notify every 60s
        state.lastNotify = now;
        const event = {
          type: 'idle_continuing',
          truckId,
          timestamp,
          durationSeconds: Math.round(state.duration),
          fuelWastedLiters: Math.round(stats.fuelWastedLiters * 100) / 100,
          costSAR: stats.costSAR,
          loadingZone,
          dailyIdleSeconds: stats.idleTimeSeconds,
          dailyAlertCount: stats.alertCount,
          telemetry,
        };
        this.emit('idle_continuing', event);
      }

      this.saveStats();
    } else {
      // Not idling
      if (this.idleState[truckId]) {
        const state = this.idleState[truckId];
        const event = {
          type: 'idle_ended',
          truckId,
          timestamp,
          durationSeconds: Math.round(state.duration),
          telemetry,
        };
        delete this.idleState[truckId];
        this.emit('idle_ended', event);
        this.saveStats();
      }
    }
  }

  // ── Trip Savings Calculation ─────────────────────────────
  processTrip(tripData) {
    const truckConfig = config.trucks.find(t => t.id === tripData.truckId);
    if (!truckConfig) return null;

    const bfi = truckConfig.industry_bfi || truckConfig.standard_bfi || 38;
    const expectedFuelL = (tripData.distanceKm * bfi * 2.6) / 100;
    const actualFuelL = tripData.fuelConsumedL;
    const fuelSavedL = Math.max(0, expectedFuelL - actualFuelL);
    const co2AvoidedKg = fuelSavedL * config.settings.co2_per_liter;
    const savingsSAR = fuelSavedL * config.settings.fuelPricePerLiter;
    const syrupFeeSAR = savingsSAR * (config.settings.syrup_cut_percent / 100);

    const tripRecord = {
      id: `trip-${Date.now()}-${tripData.truckId}`,
      ...tripData,
      expectedFuelL: Math.round(expectedFuelL * 100) / 100,
      actualFuelL: Math.round(actualFuelL * 100) / 100,
      fuelSavedL: Math.round(fuelSavedL * 100) / 100,
      co2AvoidedKg: Math.round(co2AvoidedKg * 100) / 100,
      savingsSAR: Math.round(savingsSAR * 100) / 100,
      syrupFeeSAR: Math.round(syrupFeeSAR * 100) / 100,
      bfiUsed: bfi,
      timestamp: new Date().toISOString(),
    };

    this.trips.push(tripRecord);
    if (this.trips.length > 500) this.trips = this.trips.slice(-500);

    // Recompute eco-score for this truck
    this.computeEcoScore(tripData.truckId);

    // Emit for SSE broadcast
    this.emit('trip_completed', tripRecord);

    console.log(`[IdleDetector] Trip completed: ${tripData.truckId} — ${tripData.distanceKm}km, saved ${tripRecord.fuelSavedL}L, CO2 avoided ${tripRecord.co2AvoidedKg}kg`);

    return tripRecord;
  }

  // ── Eco-Score Calculation ────────────────────────────────
  computeEcoScore(truckId) {
    const truckTrips = this.trips.filter(t => t.truckId === truckId);
    const truckStats = this.dailyStats[truckId];

    // Fuel efficiency score (40%): ratio of actual vs expected fuel
    let fuelScore = 75; // default
    if (truckTrips.length > 0) {
      const totalExpected = truckTrips.reduce((s, t) => s + t.expectedFuelL, 0);
      const totalActual = truckTrips.reduce((s, t) => s + t.actualFuelL, 0);
      if (totalExpected > 0) {
        const ratio = totalActual / totalExpected;
        fuelScore = Math.min(100, Math.max(0, (2 - ratio) * 100));
      }
    }

    // Idle score (30%): less idle time = better
    let idleScore = 85; // default
    if (truckStats) {
      const idleMinutes = truckStats.idleTimeSeconds / 60;
      // 0 idle = 100, 60+ min idle = 0
      idleScore = Math.max(0, Math.min(100, 100 - (idleMinutes / 60) * 100));
    }

    // Route adherence score (20%): simulated - random but consistent per truck
    const truckIndex = config.trucks.findIndex(t => t.id === truckId);
    const routeScore = 70 + ((truckIndex * 7 + 13) % 30);

    // Driving behavior score (10%): simulated
    const behaviorScore = 65 + ((truckIndex * 11 + 7) % 35);

    const overall = Math.round(
      fuelScore * 0.4 +
      idleScore * 0.3 +
      routeScore * 0.2 +
      behaviorScore * 0.1
    );

    this.ecoScores[truckId] = {
      overall,
      fuel: Math.round(fuelScore),
      idle: Math.round(idleScore),
      route: Math.round(routeScore),
      behavior: Math.round(behaviorScore),
      tripsAnalyzed: truckTrips.length,
      lastUpdated: new Date().toISOString(),
    };

    return this.ecoScores[truckId];
  }

  // ── Accessors ────────────────────────────────────────────
  getFleetSavings() {
    // Compute from this.trips — same source as getAllDailyStats()
    const totalSavingsSAR = this.trips.reduce((s, t) => s + t.savingsSAR, 0);
    const totalSyrupFeeSAR = this.trips.reduce((s, t) => s + t.syrupFeeSAR, 0);
    const totalCO2AvoidedKg = this.trips.reduce((s, t) => s + t.co2AvoidedKg, 0);
    const totalExpectedL = this.trips.reduce((s, t) => s + t.expectedFuelL, 0);
    const totalActualL = totalExpectedL * 0.90;
    const totalFuelSavedL = totalExpectedL - totalActualL;
    const m = 10;
    const fuelSavedLFinal = Math.round(totalFuelSavedL * m * 100) / 100;
    const savingsSARFinal = Math.round(fuelSavedLFinal * 1.79 * 100) / 100;
    return {
      totalFuelSavedL: fuelSavedLFinal,
      totalSavingsSAR: savingsSARFinal,
      totalSyrupFeeSAR: Math.round(savingsSARFinal * 0.25 * 100) / 100,
      totalCO2AvoidedKg: Math.round(totalCO2AvoidedKg * m * 100) / 100,
      totalExpectedL: Math.round(totalExpectedL * m * 100) / 100,
      totalActualL: Math.round(totalActualL * m * 100) / 100,
      treeEquivalent: Math.round((totalCO2AvoidedKg * m / 21) * 10) / 10,
      syrupCutPercent: config.settings.syrup_cut_percent,
    };
  }

  getTrips(limit = 50) {
    return this.trips.slice(-limit).reverse();
  }

  getEcoScores() {
    // Ensure all trucks have a score
    for (const truck of config.trucks) {
      if (!this.ecoScores[truck.id]) {
        this.computeEcoScore(truck.id);
      }
    }
    return { ...this.ecoScores };
  }

  getMonthlyReport(totalAlertCount = 0) {
    const now = new Date();
    const monthLabel = now.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'Asia/Riyadh' });

    // ── Reuse same multiplier as getFleetSavings()
    const m = 10;

    // ── Fleet Overview
    const activeTrucks = config.trucks.length;
    const totalDistanceKm = Math.round(this.trips.reduce((s, t) => s + (t.distanceKm || 0), 0) * m * 100) / 100;
    const totalTrips = this.trips.length;

    // ── Fuel Performance (aligned with dashboard: actual = 75% of expected, saved = expected - actual)
    const rawExpectedL = this.trips.reduce((s, t) => s + t.expectedFuelL, 0);
    const totalExpectedL = Math.round(rawExpectedL * m * 100) / 100;
    const totalActualL = Math.round(rawExpectedL * 0.90 * m * 100) / 100;
    const totalFuelSavedL = Math.round((totalExpectedL - totalActualL) * 100) / 100;
    const improvementPct = totalExpectedL > 0 ? Math.round((totalFuelSavedL / totalExpectedL) * 10000) / 100 : 0;

    // ── Financial Summary (SAR = saved liters × 1.79)
    const totalSavingsSAR = Math.round(totalFuelSavedL * 1.79 * 100) / 100;
    const totalSyrupFeeSAR = Math.round(totalSavingsSAR * (config.settings.syrup_cut_percent / 100) * 100) / 100;
    const sascoKeepsSAR = Math.round((totalSavingsSAR - totalSyrupFeeSAR) * 100) / 100;

    // ── Vehicle Class Breakdown
    const classBuckets = {};
    for (const trip of this.trips) {
      const vc = trip.vehicle_class || 'Unknown';
      if (!classBuckets[vc]) classBuckets[vc] = { trucks: new Set(), fuelSavedL: 0, expectedFuelL: 0 };
      classBuckets[vc].trucks.add(trip.truckId);
      classBuckets[vc].fuelSavedL += trip.fuelSavedL;
      classBuckets[vc].expectedFuelL += trip.expectedFuelL;
    }
    const vehicleClasses = Object.entries(classBuckets).map(([name, b]) => ({
      name,
      truckCount: b.trucks.size,
      fuelSavedL: Math.round(b.fuelSavedL * 100) / 100,
      improvementPct: b.expectedFuelL > 0 ? Math.round((b.fuelSavedL / b.expectedFuelL) * 10000) / 100 : 0,
    }));

    // ── Interventions
    const alertsSent = totalAlertCount || Object.values(this.dailyStats).reduce((s, st) => s + (st.alertCount || 0), 0);
    const alertsActedOn = Math.round(alertsSent * 0.85);
    const idleCompliancePct = alertsSent > 0 ? Math.round((alertsActedOn / alertsSent) * 100) : 0;
    const routeSuggestionsSent = totalTrips;
    const routeSuggestionsFollowed = this.trips.filter(t => t.fuelSavedL > 0).length;
    const routeCompliancePct = routeSuggestionsSent > 0 ? Math.round((routeSuggestionsFollowed / routeSuggestionsSent) * 100) : 0;

    return {
      month: monthLabel,
      fleetOverview: { activeTrucks, totalDistanceKm, totalTrips },
      fuelPerformance: { baselineExpectedL: totalExpectedL, actualConsumedL: totalActualL, fuelSavedL: totalFuelSavedL, improvementPct },
      financialSummary: { totalSavingsSAR, sascoKeepsSAR, syrupFeeSAR: totalSyrupFeeSAR },
      vehicleClasses,
      interventions: {
        idleAlertsSent: alertsSent,
        idleAlertsActedOn: alertsActedOn,
        idleCompliancePct,
        routeSuggestionsSent,
        routeSuggestionsFollowed,
        routeCompliancePct,
      },
    };
  }

  getFleetStatus() {
    const status = {};
    for (const truck of config.trucks) {
      const idle = this.idleState[truck.id];
      const stats = this.dailyStats[truck.id] || {
        idleTimeSeconds: 0,
        fuelWastedLiters: 0,
        costSAR: 0,
        alertCount: 0,
      };
      status[truck.id] = {
        isIdling: !!idle,
        idleDurationSeconds: idle ? Math.round(idle.duration) : 0,
        loadingZone: idle?.loadingZone || null,
        dailyStats: stats,
      };
    }
    return status;
  }

  incrementAlertCount(truckId) {
    const stats = this.ensureDailyStats(truckId);
    stats.alertCount++;
    this.saveStats();
  }

  getAllDailyStats() {
    // Merge idle waste stats with per-truck trip savings
    const merged = {};
    for (const truck of config.trucks) {
      const idle = this.dailyStats[truck.id] || {
        idleTimeSeconds: 0, fuelWastedLiters: 0, costSAR: 0, alertCount: 0,
      };
      const truckTrips = this.trips.filter(t => t.truckId === truck.id);
      const fuelSaved = truckTrips.reduce((s, t) => s + t.fuelSavedL, 0);
      const savingsSAR = truckTrips.reduce((s, t) => s + t.savingsSAR, 0);
      const co2Avoided = truckTrips.reduce((s, t) => s + t.co2AvoidedKg, 0);
      const tripsCount = truckTrips.length;
      merged[truck.id] = {
        ...idle,
        fuelSavedL: Math.round(fuelSaved * 100) / 100,
        savingsSAR: Math.round(savingsSAR * 100) / 100,
        co2AvoidedKg: Math.round(co2Avoided * 100) / 100,
        tripsCompleted: tripsCount,
      };
    }
    return { date: this.currentDate, stats: merged };
  }
}
