// Sentry decision: one pure function from (car reading, remembered parking, config) to an action.
//
// A "parking" starts when the car is first seen parked (in P), and ends when it is seen in another
// gear or found more than NEW_PARKING_M from where the parking started; a reading without a gear
// changes nothing. Within one parking:
//   - inside a geofence            -> leave sentry alone
//   - sentry seen on at any point  -> done; if it later goes off (owner or car turned it off), respect that
//   - in use, Parking Comfort or Camp Mode on, a door open -> wait, without using an attempt
//   - otherwise                    -> turn it on, up to MAX_ATTEMPTS times, once the preconditions hold

export const NEW_PARKING_M = 300;
export const MAX_ATTEMPTS = 6;
export const MIN_BATTERY = 20; // %

// Usage modes in which the car is switched on and in use, and does not take the remote sentry
// command: 4 ready to drive, 13 active (seen with someone in the car in P). Names from the Home
// Assistant integration; any other mode (0 asleep, 1 parked, 2 unlocked, ...) gets the command.
const IN_USE = new Set(["4", "13"]);

// Doors and tailgate, "1" being open.
const DOORS = ["doorOpenStatusDriver", "doorOpenStatusPassenger", "doorOpenStatusDriverRear", "doorOpenStatusPassengerRear", "trunkOpenStatus"];

const num = (v) => (v === undefined || v === null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));

// Field meanings follow the Home Assistant integration (sensor.py, switch.py); the gear is the
// automatic gear position in drivingBehaviourStatus, 0 being P (as a parked car reports it).
// Parked means in P: the gear follows the car at once, and a car in P cannot move. The speed is
// shown only, as a parked car now and then reports one (7 km/h while charging at home). The engine
// status is not used: it lags behind the car by minutes ("engine-off" well into a drive). The
// usage mode is the car's power state (see IN_USE).
// parkingComfortState is 2 while Parking Comfort or Camp Mode is on and 1 while off (read by wysie
// on a car in Singapore). In either mode the car takes the sentry command and does nothing. Comfort and
// doors hold the command back only when they say so: another model may not report them.
export function readCar(status, remoteState) {
  const basic = status.basicVehicleStatus ?? {};
  const extra = status.additionalVehicleStatus ?? {};
  const lat = num(basic.position?.latitude);
  const lon = num(basic.position?.longitude);
  const sentry = remoteState?.vstdModeState;
  const gear = num(extra.drivingBehaviourStatus?.gearAutoStatus);
  const speed = num(basic.speed);
  const usage = basic.usageMode;
  return {
    gear: gear === null ? null : gear === 0 ? "P" : String(gear),
    speed,
    usage: usage === undefined || usage === null || usage === "" ? null : String(usage),
    position: lat !== null && lon !== null && !(lat === 0 && lon === 0) ? { lat, lon } : null,
    battery: num(extra.electricVehicleStatus?.chargeLevel),
    sentry: sentry === undefined || sentry === null ? null : ["1", "true"].includes(String(sentry).toLowerCase()),
    comfort: String(remoteState?.parkingComfortState) === "2",
    doorOpen: DOORS.some((door) => String(extra.drivingSafetyStatus?.[door]) === "1"),
  };
}

export function distanceM(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

export function insideFence(position, fences) {
  return fences.find((f) => distanceM(position, f) <= f.radius_m) ?? null;
}

export const MAX_FENCES = 10;
const DEFAULT_RADIUS_M = 600;

// Text typed with a Chinese or Japanese keyboard: full-width forms (，；．－, digits, letters)
// become ASCII, and 、。−, the ideographic space count as , . - and a space.
const NARROW = { "、": ",", "。": ".", "−": "-", "　": " " };
const narrow = (text) =>
  text.replace(/[！-～、。−　]/g, (c) => NARROW[c] ?? String.fromCharCode(c.charCodeAt(0) - 0xfee0));

// One place per line (or separated by ";"): "Home, 1.3521, 103.8198, 600".
// The name and the radius in metres are optional: "1.3521, 103.8198" is a 600 m fence.
// "none" means no geofences.
export function parseGeofences(text) {
  text = narrow(String(text ?? ""));
  if (text.trim().toLowerCase() === "none") return [];
  const places = text
    .split(/[\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  // Only separators must not mean "no geofences" (and sentry turned on at home).
  if (!places.length && text.trim()) throw new Error(`GEOFENCES has no places; write none for no geofences`);
  if (places.length > MAX_FENCES) throw new Error(`at most ${MAX_FENCES} geofences, got ${places.length}`);
  return places.map((place, i) => {
    const parts = place.split(",").map((s) => s.trim());
    const name = parts[0] !== "" && Number.isFinite(Number(parts[0])) ? `place ${i + 1}` : parts.shift();
    const [lat, lon, radius = DEFAULT_RADIUS_M] = parts.map(Number);
    const valid =
      (parts.length === 2 || parts.length === 3) &&
      parts.every((p) => p !== "") &&
      [lat, lon, radius].every(Number.isFinite) &&
      Math.abs(lat) <= 90 &&
      Math.abs(lon) <= 180 &&
      radius > 0;
    // The place itself is not repeated: this message is also shown on the Worker's own URL.
    if (!valid) throw new Error(`geofence ${i + 1} should look like "Home, 1.3521, 103.8198, 600"`);
    return { name, lat, lon, radius_m: radius };
  });
}

// Returns { parking, action: "enable" | "none", reason }. `parking` is what to remember (null when driving).
export function decide(car, parking, { fences }) {
  if (car.gear === null) {
    // Still note sentry seen on, so the owner's later "off" is respected.
    const seen = parking && car.sentry === true && !parking.seenOn ? { ...parking, seenOn: true } : parking;
    return { parking: seen, action: "none", reason: "gear unknown" };
  }
  if (car.gear !== "P") return { parking: null, action: "none", reason: `not parked (gear ${car.gear})` };

  const moved = parking?.position && car.position && distanceM(parking.position, car.position) > NEW_PARKING_M;
  const p = !parking || moved ? { position: car.position, attempts: 0, seenOn: false } : { ...parking };
  if (!p.position && car.position) p.position = car.position;
  // The attempts made while someone was in the car do not count against the time after they leave.
  if (car.comfort) p.attempts = 0;

  if (car.sentry === true) {
    p.seenOn = true;
    return { parking: p, action: "none", reason: "sentry on" };
  }
  if (p.seenOn) return { parking: p, action: "none", reason: "sentry turned off during this parking, respecting it" };
  if (car.sentry === null) return { parking: p, action: "none", reason: "sentry state unknown" };

  if (fences.length) {
    if (!car.position) return { parking: p, action: "none", reason: "no position, cannot check geofence" };
    const fence = insideFence(car.position, fences);
    if (fence) return { parking: p, action: "none", reason: `inside geofence "${fence.name}"` };
  }
  if (car.battery !== null && car.battery < MIN_BATTERY) {
    return { parking: p, action: "none", reason: `battery ${car.battery}% below ${MIN_BATTERY}%` };
  }
  if (IN_USE.has(car.usage)) return { parking: p, action: "none", reason: `car in use (usage ${car.usage})` };
  if (car.comfort) return { parking: p, action: "none", reason: "Parking Comfort or Camp Mode is on" };
  if (car.doorOpen) return { parking: p, action: "none", reason: "a door or the tailgate is open" };
  if (p.attempts >= MAX_ATTEMPTS) return { parking: p, action: "none", reason: `gave up after ${MAX_ATTEMPTS} attempts` };

  p.attempts += 1;
  return { parking: p, action: "enable", reason: `attempt ${p.attempts}/${MAX_ATTEMPTS}` };
}
