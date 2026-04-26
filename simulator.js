import { EventEmitter } from 'events';
import { readFileSync } from 'fs';

const config = JSON.parse(readFileSync(new URL('./fleet-config.json', import.meta.url)));

const STATES = ['driving', 'driving_city', 'idling_delivery', 'idling_traffic', 'idling_ac', 'parked_off'];

const STATE_TRANSITIONS = {
  driving:          { driving: 0.55, driving_city: 0.15, idling_traffic: 0.10, idling_delivery: 0.05, idling_ac: 0.05, parked_off: 0.10 },
  driving_city:     { driving_city: 0.45, driving: 0.15, idling_traffic: 0.15, idling_delivery: 0.10, idling_ac: 0.05, parked_off: 0.10 },
  idling_delivery:  { idling_delivery: 0.60, driving_city: 0.10, driving: 0.10, idling_ac: 0.05, parked_off: 0.15, idling_traffic: 0.0 },
  idling_traffic:   { idling_traffic: 0.45, driving_city: 0.25, driving: 0.10, idling_ac: 0.05, parked_off: 0.15, idling_delivery: 0.0 },
  idling_ac:        { idling_ac: 0.50, driving: 0.15, driving_city: 0.10, idling_delivery: 0.05, parked_off: 0.20, idling_traffic: 0.0 },
  parked_off:       { parked_off: 0.45, driving: 0.30, driving_city: 0.15, idling_ac: 0.05, idling_delivery: 0.05, idling_traffic: 0.0 },
};

function weightedChoice(transitions) {
  const r = Math.random();
  let cumulative = 0;
  for (const [state, prob] of Object.entries(transitions)) {
    cumulative += prob;
    if (r <= cumulative) return state;
  }
  return STATES[0];
}

// Sinusoidal temperature model: ~13C at 4am, ~40C at 2pm Saudi time
export function getAmbientTemp() {
  const now = new Date();
  const saudiHour = (now.getUTCHours() + 3) % 24;
  const hourAngle = ((saudiHour - 10) / 24) * 2 * Math.PI; // min at ~4am, peak at ~16:00
  const base = 26.5; // midpoint of 13–40
  const amplitude = 13.5; // +/-13.5 -> 13 to 40
  return base + amplitude * Math.sin(hourAngle) + (Math.random() - 0.5) * 2;
}

function interpolateGPS(waypoints, progress) {
  const totalSegments = waypoints.length - 1;
  if (totalSegments <= 0) return { lat: waypoints[0].lat, lng: waypoints[0].lng };
  const segFloat = progress * totalSegments;
  const segIndex = Math.min(Math.floor(segFloat), totalSegments - 1);
  const segProgress = segFloat - segIndex;
  const from = waypoints[segIndex];
  const to = waypoints[segIndex + 1] || from;
  return {
    lat: from.lat + (to.lat - from.lat) * segProgress + (Math.random() - 0.5) * 0.005,
    lng: from.lng + (to.lng - from.lng) * segProgress + (Math.random() - 0.5) * 0.005,
  };
}

function isInLoadingZone(lat, lng) {
  for (const zone of config.loadingZones) {
    const dLat = lat - zone.lat;
    const dLng = lng - zone.lng;
    const distKm = Math.sqrt(dLat * dLat + dLng * dLng) * 111;
    if (distKm <= zone.radiusKm) return zone.name;
  }
  return null;
}

class TruckSimulator {
  constructor(truckConfig) {
    this.truck = truckConfig;
    this.state = Math.random() > 0.3 ? 'driving' : 'driving_city';
    this.routeProgress = Math.random();
    this.routeDirection = 1; // 1 = forward, -1 = return
    this.stateTimer = 0;

    // New: fuel level, odometer, trip tracking
    this.fuelLevel = 60 + Math.random() * 35; // 60-95%
    this.odometer = 10000 + Math.random() * 90000; // 10k-100k km

    // Trip tracking
    this.tripActive = false;
    this.tripStart = null;
    this.tripStartOdometer = 0;
    this.tripFuelConsumed = 0;
    this.parkDuration = 0; // sustained parking seconds to detect trip end
  }

  tick(intervalMs) {
    const ambientTemp = getAmbientTemp();
    const isHot = ambientTemp > config.settings.extremeHeatThreshold;

    // Increase AC idle probability when hot
    if (isHot && this.state === 'driving' && Math.random() < 0.03) {
      this.state = 'idling_ac';
      this.stateTimer = 0;
    }

    // State transition every ~10-30 seconds
    this.stateTimer += intervalMs;
    const transitionChance = this.stateTimer > 10000 ? 0.08 : 0.02;
    if (Math.random() < transitionChance) {
      const transitions = { ...STATE_TRANSITIONS[this.state] };
      if (isHot) {
        transitions.idling_ac = (transitions.idling_ac || 0) + 0.15;
        const total = Object.values(transitions).reduce((a, b) => a + b, 0);
        for (const k of Object.keys(transitions)) transitions[k] /= total;
      }
      const newState = weightedChoice(transitions);
      if (newState !== this.state) {
        this.state = newState;
        this.stateTimer = 0;
      }
    }

    // Update route progress
    const isDriving = this.state === 'driving' || this.state === 'driving_city';
    if (isDriving) {
      const speed = this.state === 'driving' ? 0.0003 : 0.0001;
      this.routeProgress += speed * this.routeDirection * (intervalMs / 1000);
      if (this.routeProgress >= 1) { this.routeProgress = 1; this.routeDirection = -1; }
      if (this.routeProgress <= 0) { this.routeProgress = 0; this.routeDirection = 1; }
    }

    const gps = interpolateGPS(this.truck.route.waypoints, this.routeProgress);
    const loadingZone = isInLoadingZone(gps.lat, gps.lng);

    // Generate telemetry based on state
    let rpm, speed, fuelRate, coolantTemp;
    switch (this.state) {
      case 'driving':
        speed = 80 + Math.random() * 40; // 80-120 km/h
        rpm = 1400 + Math.random() * 800;
        fuelRate = 8 + Math.random() * 5; // L/h highway (optimized)
        coolantTemp = 85 + Math.random() * 10;
        break;
      case 'driving_city':
        speed = 20 + Math.random() * 40; // 20-60 km/h
        rpm = 1000 + Math.random() * 1000;
        fuelRate = 9 + Math.random() * 6; // L/h city (optimized)
        coolantTemp = 88 + Math.random() * 12;
        break;
      case 'idling_delivery':
        speed = 0;
        rpm = 650 + Math.random() * 100;
        fuelRate = 1.5 + Math.random() * 1;
        coolantTemp = 80 + Math.random() * 8;
        break;
      case 'idling_traffic':
        speed = 0;
        rpm = 600 + Math.random() * 150;
        fuelRate = 1.8 + Math.random() * 0.8;
        coolantTemp = 90 + Math.random() * 10;
        break;
      case 'idling_ac':
        speed = 0;
        rpm = 700 + Math.random() * 200;
        fuelRate = 2 + Math.random() * 1.5; // AC load
        coolantTemp = 82 + Math.random() * 8;
        break;
      case 'parked_off':
        speed = 0;
        rpm = 0;
        fuelRate = 0;
        coolantTemp = ambientTemp + Math.random() * 5;
        break;
    }

    // Update odometer (speed in km/h, interval in ms)
    const distanceKm = (speed * intervalMs) / 3600000;
    this.odometer += distanceKm;

    // Update fuel level (fuelRate in L/h, tank ~400L for heavy trucks)
    const fuelConsumedL = (fuelRate * intervalMs) / 3600000;
    this.fuelLevel -= (fuelConsumedL / 400) * 100;
    if (this.fuelLevel < 10) this.fuelLevel = 70 + Math.random() * 25; // simulate refuel

    // Trip tracking
    let tripCompleted = null;
    const ignitionOn = rpm > 0;

    if (isDriving && !this.tripActive) {
      // Start a new trip
      this.tripActive = true;
      this.tripStart = new Date().toISOString();
      this.tripStartOdometer = this.odometer;
      this.tripFuelConsumed = 0;
      this.parkDuration = 0;
    }

    if (this.tripActive) {
      this.tripFuelConsumed += fuelConsumedL;

      if (this.state === 'parked_off') {
        this.parkDuration += intervalMs / 1000;
        // Trip ends after 15s of sustained parking (accelerated for demo)
        if (this.parkDuration >= 15) {
          const distance = Math.round((this.odometer - this.tripStartOdometer) * 100) / 100;
          if (distance > 0.3) { // only emit meaningful trips
            tripCompleted = {
              truckId: this.truck.id,
              vehicle_class: this.truck.vehicle_class,
              tripStart: this.tripStart,
              tripEnd: new Date().toISOString(),
              distanceKm: distance,
              fuelConsumedL: Math.round(this.tripFuelConsumed * 100) / 100,
              route: this.truck.route.name,
            };
          }
          this.tripActive = false;
          this.parkDuration = 0;
        }
      } else {
        this.parkDuration = 0;
      }
    }

    const telemetry = {
      truckId: this.truck.id,
      timestamp: new Date().toISOString(),
      state: this.state,
      rpm: Math.round(rpm),
      speed: Math.round(speed * 10) / 10,
      fuelRate: Math.round(fuelRate * 100) / 100,
      ambientTemp: Math.round(ambientTemp * 10) / 10,
      coolantTemp: Math.round(coolantTemp * 10) / 10,
      gps: { lat: Math.round(gps.lat * 10000) / 10000, lng: Math.round(gps.lng * 10000) / 10000 },
      loadingZone,
      driver: this.truck.driver,
      driverEn: this.truck.driverEn,
      plate: this.truck.plate,
      route: this.truck.route.name,
      // New fields
      fuelLevel: Math.round(this.fuelLevel * 10) / 10,
      odometer: Math.round(this.odometer * 10) / 10,
      ignitionStatus: ignitionOn ? 'ON' : 'OFF',
      vehicle_class: this.truck.vehicle_class,
    };

    return { telemetry, tripCompleted };
  }
}

export class FleetSimulator extends EventEmitter {
  constructor() {
    super();
    this.trucks = config.trucks.map(t => new TruckSimulator(t));
    this.interval = null;
  }

  start() {
    const intervalMs = config.settings.telemetryIntervalMs;
    this.interval = setInterval(() => {
      for (const truck of this.trucks) {
        const { telemetry, tripCompleted } = truck.tick(intervalMs);
        this.emit('telemetry', telemetry);
        if (tripCompleted) {
          this.emit('trip_completed', tripCompleted);
        }
      }
    }, intervalMs);
    console.log(`[Simulator] Started — ${this.trucks.length} trucks, ${intervalMs}ms interval`);
  }

  stop() {
    if (this.interval) clearInterval(this.interval);
    console.log('[Simulator] Stopped');
  }
}
