// Whole tick against a fake Zeekr API: login (EM and European servers), reading the car, sending
// the command, token expiry, the login hold-back, and the daily new-version notice.

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { ABOUT } from "../src/about.js";
import { announceUpdate, run } from "../src/run.js";

const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SECRETS = {
  ZEEKR_EMAIL: "me@example.com",
  ZEEKR_PASSWORD: "pw",
  HMAC_ACCESS_KEY: "a".repeat(32),
  HMAC_SECRET_KEY: "b".repeat(32),
  PASSWORD_PUBLIC_KEY: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  PROD_SECRET: "c".repeat(32),
  VIN_KEY: "d".repeat(16),
  VIN_IV: "e".repeat(16),
};

// The keys of the European app, and Zeekr's two gateway families: each takes only its own keys
// and knows only its own accounts.
const EU_KEYS = { HMAC_ACCESS_KEY: "f".repeat(32), HMAC_SECRET_KEY: "g".repeat(32), PROD_SECRET: "h".repeat(32) };
const GATEWAYS = {
  "gateway-pub-hw-em-sg.zeekrlife.com": { key: SECRETS.HMAC_ACCESS_KEY, country: "AU", accounts: { [SECRETS.ZEEKR_EMAIL]: "SG" } },
  "gateway-pub-azure.zeekr.eu": { key: EU_KEYS.HMAC_ACCESS_KEY, country: "SE", accounts: { "eu@example.com": "NL" } },
};

// Cloudflare KV takes one write per key per second: `puts` lists the keys written, so a test can
// check that a tick writes each key once.
function kv() {
  const m = new Map();
  return {
    m,
    puts: [],
    async get(k, o) {
      const v = m.get(k);
      return v === undefined ? null : o?.type === "json" ? JSON.parse(v) : v;
    },
    async put(k, v) {
      this.puts.push(k);
      m.set(k, v);
    },
    async delete(k) {
      m.delete(k);
    },
  };
}

// What the TSP gateway answers once the bearer token is no longer valid.
const SESSION_LOST = {
  expiry: { success: false, msg: "Token expired" },
  "a login elsewhere": { success: false, code: "079021", msg: "The account is currently logged in elsewhere." },
};

let car;
let calls;
let logs;
let tokenValid;
let lostBy;
let projectId; // X-PROJECT-ID of the last sentry command
let published; // version in the public repository's package.json; null: unreachable
let vins; // the account's cars; null: the vehicle list fails
let refused; // the sentry command is refused
let lostAtCommand; // the next sentry command finds the session gone
let commands;

function fakeApi(url, init) {
  const u = new URL(url);
  const p = u.pathname;
  const headers = new Headers(init.headers);
  const auth = headers.get("authorization");
  calls.push(`${init.method} ${u.host}${p}`);
  if (u.host === "raw.githubusercontent.com") {
    if (published === null) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ name: "zeekr-shortcut-sentrymode-on", version: published }));
  }
  const ok = (data) => new Response(JSON.stringify({ success: true, code: "000000", data }));
  const gateway = GATEWAYS[u.host];
  if (gateway || u.host === "uc.test" || u.host === "app.test") {
    // Model the upstream-reported gateway rejection through the normal login flow.
    if (headers.get("device-name") === "sdk_gphone64_x86_64" ||
        headers.get("user-agent")?.includes("Device/GoogleAppName/com.zeekr.globalAppVersion/1.4.1")) {
      return new Response(JSON.stringify({ success: false, code: 1001 }));
    }
  }
  if (gateway && headers.get("x-hmac-access-key") !== gateway.key) {
    return new Response(JSON.stringify({ success: false, code: "0001", msg: "Invalid access key" }));
  }
  if (gateway) assert.equal(headers.get("country"), gateway.country);
  if (p.endsWith("/region/url")) {
    if (gateway?.country === "SE") return ok([{ countryCode: "NL" }, { countryCode: "SE" }]);
    return ok([{ countryCode: "SG", regionCode: "SEA", url: { appServerUrl: "https://app.test/", userCenterUrl: "https://uc.test" } }]);
  }
  if (p.endsWith("/auth/checkUserV2")) {
    // The gateway's refusal since December 2026 (Fryyyyy/zeekr_ev_api#48); the region list still answers.
    if (headers.get("device-name") === "sdk_gphone64_x86_64" || headers.get("user-agent").includes("com.zeekr.globalAppVersion/1.4.1")) {
      return new Response(JSON.stringify({ success: false, code: 1001 }));
    }
    const country = gateway?.accounts[JSON.parse(init.body).email];
    return ok(country ? { status: 1, registerCountry: country } : { status: 0, registerCountry: null });
  }
  if (p.endsWith("/auth/loginByEmailEncrypt")) return ok({ tokenName: "Authorization", tokenValue: "AUTH" });
  if (p.endsWith("/user/tspCode")) return ok({ code: "TSP", loginId: "L" });
  if (p.endsWith("/ms-user-auth/v1.0/auth/login")) {
    tokenValid = true;
    return ok({ accessToken: "BEARER" });
  }
  if (u.host.endsWith("-snc-tsp-api-gw.zeekrlife.com") && (!tokenValid || auth !== "BEARER")) {
    return new Response(JSON.stringify(SESSION_LOST[lostBy]));
  }
  if (p.endsWith("/vehicle-list")) {
    return vins ? ok(vins.map((vin) => ({ vin }))) : new Response(JSON.stringify({ success: false, code: "500", msg: "busy" }));
  }
  if (p.endsWith("/status/latest")) {
    return ok({
      basicVehicleStatus: {
        engineStatus: car.engine,
        speed: car.speed ?? "0.0",
        usageMode: car.usage ?? "1",
        position: { latitude: String(car.lat), longitude: String(car.lon) },
      },
      additionalVehicleStatus: {
        drivingBehaviourStatus: { gearAutoStatus: car.gear ?? "0" },
        electricVehicleStatus: { chargeLevel: car.battery === undefined ? "80" : car.battery },
        drivingSafetyStatus: {
          centralLockingStatus: car.locked === false ? "0" : "1",
          doorLockStatusDriver: car.locked === false ? "0" : "1",
          doorLockStatusPassenger: car.locked === false ? "0" : "1",
          doorLockStatusDriverRear: car.locked === false ? "0" : "1",
          doorLockStatusPassengerRear: car.locked === false ? "0" : "1",
          doorOpenStatusDriver: car.doorOpen ? "1" : "0",
          doorOpenStatusPassenger: "0", doorOpenStatusDriverRear: "0",
          doorOpenStatusPassengerRear: "0", trunkOpenStatus: "0", engineHoodOpenStatus: "0",
          ...car.safety,
        },
      },
      ...car.extraStatus,
    });
  }
  if (p.endsWith("/getVehicleState")) {
    if (car.remoteFails) return new Response(JSON.stringify({ success: false, code: "500", msg: "busy" }));
    return ok({ vstdModeState: car.sentry ? "1" : "0", parkingComfortState: "1", ...car.extraRemote });
  }
  if (p.endsWith("/remoteControl/control")) {
    const body = JSON.parse(init.body);
    commands.push(body);
    if (body.serviceId === "RDL") {
      assert.deepEqual(body, { command: "start", serviceId: "RDL", setting: { serviceParameters: [{ key: "door", value: "all" }] } });
      if (car.lockRefused) return new Response(JSON.stringify({ success: false, code: "4001", msg: "refused" }));
      if (!car.lockUnconfirmed) car.locked = true;
      car.afterLock?.();
      return ok(null);
    }
    if (lostAtCommand) {
      lostAtCommand = false;
      tokenValid = false;
      return new Response(JSON.stringify(SESSION_LOST[lostBy]));
    }
    assert.deepEqual(JSON.parse(init.body), { command: "start", serviceId: "RSM", setting: { serviceParameters: [{ key: "rsm", value: "6" }] } });
    assert.ok(headers.get("x-vin"));
    projectId = headers.get("x-project-id");
    if (!refused) {
      if (car.confirmSentry) car.sentry = true;
      car.afterSentry?.();
    }
    return refused ? new Response(JSON.stringify({ success: false, code: "4001", msg: "refused" })) : ok(null);
  }
  return ok({});
}

const env = (state, vars = {}) => ({ ...SECRETS, GEOFENCES: "Home, 1.3, 103.8, 200", DRY_RUN: false, STATE: state, ...vars });
const sent = () => {
  const recent = calls.filter((c) => c.endsWith("/remoteControl/control")).length;
  return recent ? commands.slice(-recent).filter((c) => c.serviceId === "RSM").length : 0;
};

beforeEach((t) => {
  t.mock.method(globalThis, "setTimeout", (callback) => { queueMicrotask(callback); return 0; });
  calls = [];
  commands = [];
  logs = [];
  tokenValid = false;
  lostBy = "expiry";
  published = ABOUT.version;
  vins = ["VIN0000000000ABC123"];
  refused = false;
  lostAtCommand = false;
  car = { engine: "engine-off", lat: 1.35, lon: 103.85, sentry: false };
  globalThis.fetch = async (url, init) => fakeApi(url, init);
  console.log = (line) => logs.push(line);
});

test("first tick logs in once and turns sentry on away from home", async () => {
  const state = kv();
  await run(env(state));
  assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 1);
  assert.equal(sent(), 1);
  assert.equal(JSON.parse(state.m.get("session")).bearerToken, "BEARER");
  assert.equal(JSON.parse(state.m.get("parking:VIN0000000000ABC123")).attempts, 1);

  calls = [];
  car.sentry = true;
  await run(env(state));
  assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 0);
  assert.equal(sent(), 0);
});

test("at home nothing is sent", async () => {
  car = { engine: "engine-off", lat: 1.3005, lon: 103.8, sentry: false };
  await run(env(kv()));
  assert.equal(sent(), 0);
});

test("a persisted exhausted counter recovers after comfort on, unknown, then off", async () => {
  const state = kv();
  refused = true;
  for (let tick = 0; tick < 6; tick++) await run(env(state));
  const key = "parking:VIN0000000000ABC123";
  assert.equal(JSON.parse(state.m.get(key)).attempts, 6);
  car.extraRemote = { parkingComfortState: "2" };
  await run(env(state));
  assert.equal(JSON.parse(state.m.get(key)).comfortWasOn, true);
  car.extraRemote = { parkingComfortState: null };
  await run(env(state));
  assert.equal(JSON.parse(state.m.get(key)).attempts, 6);
  assert.equal(sent(), 6);
  refused = false;
  car.extraRemote = { parkingComfortState: "1" };
  await run(env(state));
  assert.equal(sent(), 7);
  assert.equal(JSON.parse(state.m.get(key)).attempts, 1);
  assert.ok(logs.some((l) => /Parking Comfort\/Camp Mode ended, sentry attempt counter reset/.test(l)));
  await run(env(state));
  assert.equal(JSON.parse(state.m.get(key)).attempts, 2);
});

test("automatic locking is off by default, and an unlocked car uses no attempt", async () => {
  const state = kv();
  car.locked = false;
  await run(env(state));
  assert.deepEqual(commands, []);
  assert.equal(JSON.parse(state.m.get("parking:VIN0000000000ABC123")).attempts, 0);
  assert.ok(logs.some((l) => /automatic locking is off/.test(l)));
});

test("opt-in locks first, confirms the locks, then starts and verifies sentry", async () => {
  const state = kv();
  car.locked = false;
  car.confirmSentry = true;
  await run(env(state, { LOCK_BEFORE_SENTRY: "true" }));
  assert.deepEqual(commands.map((c) => c.serviceId), ["RDL", "RSM"]);
  assert.equal(JSON.parse(state.m.get("parking:VIN0000000000ABC123")).attempts, 1);
  const lock = calls.findIndex((c) => c.endsWith("/remoteControl/control"));
  const nextCommand = calls.findIndex((c, i) => i > lock && c.endsWith("/remoteControl/control"));
  assert.ok(calls.slice(lock + 1, nextCommand).some((c) => c.endsWith("/status/latest")));
  assert.ok(calls.slice(lock + 1, nextCommand).some((c) => c.endsWith("/getVehicleState")));
  assert.ok(logs.some((l) => /sentry verification: on/.test(l)));
});

for (const scenario of ["refused", "unconfirmed", "one door still unlocked"]) {
  test(`automatic locking ${scenario}: no sentry command or attempt`, async () => {
    const state = kv();
    car.locked = false;
    if (scenario === "refused") car.lockRefused = true;
    if (scenario === "unconfirmed") car.lockUnconfirmed = true;
    if (scenario === "one door still unlocked") car.safety = { doorLockStatusPassenger: "0" };
    await run(env(state, { LOCK_BEFORE_SENTRY: "true" }));
    assert.deepEqual(commands.map((c) => c.serviceId), ["RDL"]);
    assert.equal(JSON.parse(state.m.get("parking:VIN0000000000ABC123")).attempts, 0);
  });
}

for (const [name, change] of [
  ["Parking Comfort turns on", () => { car.extraRemote = { parkingComfortState: "2" }; }],
  ["a door opens", () => { car.doorOpen = true; }],
  ["car is inside Home", () => { car.lat = 1.3; car.lon = 103.8; }],
  ["lock state becomes unknown", () => { car.safety = { centralLockingStatus: null }; }],
]) {
  test(`rechecks after locking when ${name}`, async () => {
    const state = kv();
    car.locked = false;
    car.afterLock = change;
    await run(env(state, { LOCK_BEFORE_SENTRY: "true" }));
    assert.deepEqual(commands.map((c) => c.serviceId), ["RDL"]);
    assert.equal(JSON.parse(state.m.get("parking:VIN0000000000ABC123")).attempts, 0);
  });
}

test("dry run does not lock an eligible unlocked car", async () => {
  const state = kv();
  car.locked = false;
  await run(env(state, { LOCK_BEFORE_SENTRY: "true", DRY_RUN: "true" }));
  assert.deepEqual(commands, []);
  assert.equal(state.m.has("parking:VIN0000000000ABC123"), false);
});

test("verification failure after sending sentry still counts one attempt without resending", async () => {
  const state = kv();
  car.afterSentry = () => { car.remoteFails = true; };
  await run(env(state));
  assert.deepEqual(commands.map((c) => c.serviceId), ["RSM"]);
  assert.equal(JSON.parse(state.m.get("parking:VIN0000000000ABC123")).attempts, 1);
  assert.ok(logs.some((l) => /sentry verification failed/.test(l)));
});

test("hours in Parking Comfort use no sentry attempts, then an off reading allows a start", async () => {
  const state = kv();
  car.extraRemote = { parkingComfortState: "2" };
  // Keep usage at the otherwise eligible value 1 to exercise the comfort guard itself.
  for (let tick = 0; tick < 24; tick++) await run(env(state));
  assert.equal(sent(), 0);
  assert.equal(JSON.parse(state.m.get("parking:VIN0000000000ABC123")).attempts, 0);
  assert.ok(logs.some((line) => /-> none: Parking Comfort\/Camp Mode is on$/.test(line)));
  for (const value of [null, "0"]) {
    car.extraRemote = { parkingComfortState: value };
    await run(env(state));
    assert.equal(sent(), 0);
  }
  car.extraRemote = { parkingComfortState: "1" };
  await run(env(state));
  assert.equal(sent(), 1);
  assert.equal(JSON.parse(state.m.get("parking:VIN0000000000ABC123")).attempts, 1);
});

test("debug is off by default: normal logs remain and diagnostic storage is untouched", async () => {
  const state = kv();
  const get = state.get.bind(state);
  const reads = [];
  state.get = async (key, options) => {
    reads.push(key);
    return get(key, options);
  };
  car.sentry = true;
  car.extraStatus = { unknownCabinField: "private-status-example" };
  car.extraRemote = { unknownMode: "private-remote-example" };
  for (const DEBUG of [undefined, "false", "0", "no", "", false, "anything"]) {
    await run(env(state, { DEBUG }));
  }
  assert.ok(logs.some((line) => /sentry=on .* -> none:/.test(line)));
  assert.ok(!logs.some((line) => / (status|remoteState)\[|private-(status|remote)-example/.test(line)));
  assert.ok(!state.puts.some((key) => key.startsWith("diagnostic:")));
  assert.ok(!reads.some((key) => key.startsWith("diagnostic:")));
  state.get = get;
  logs = [];
  await run(env(state, { DEBUG: "true" }));
  assert.ok(logs.some((line) => line.includes("private-status-example")));
  assert.ok(logs.some((line) => line.includes("private-remote-example")));
});

test("DEBUG accepts true, 1 or yes in any case", async () => {
  car.sentry = true;
  for (const DEBUG of ["true", " TRUE ", "1", "YeS", true]) {
    logs = [];
    await run(env(kv(), { DEBUG }));
    assert.ok(logs.some((line) => / status\[/.test(line)));
    assert.ok(logs.some((line) => / remoteState\[/.test(line)));
  }
});

test("full status diagnostic preserves unknown fields and logs only once per car", async () => {
  const state = kv();
  car.extraStatus = { unknownCabinField: { example: "x".repeat(14000), mode: "camp" } };
  await run(env(state, { DEBUG: "true" }));
  const parts = logs.filter((line) => / status\[\d+\/\d+\] /.test(line));
  assert.equal(parts.length, 3);
  const captured = JSON.parse(parts.map((line) => line.replace(/^.*? status\[\d+\/\d+\] /, "")).join(""));
  assert.deepEqual(captured.unknownCabinField, car.extraStatus.unknownCabinField);
  assert.equal(captured.additionalVehicleStatus.electricVehicleStatus.chargeLevel, "80");
  assert.ok(!parts.join("").includes("BEARER"));
  logs = [];
  await run(env(state, { DEBUG: "true" }));
  assert.ok(!logs.some((line) => / status\[/.test(line)));
});

test("dry run reads but does not send or remember", async () => {
  const state = kv();
  await run(env(state, { DRY_RUN: "true" }));
  assert.equal(sent(), 0);
  assert.equal(state.m.has("parking:VIN0000000000ABC123"), false);
});

test("remote-state diagnostic preserves mode fields and retries a failed read", async () => {
  const state = kv();
  car.remoteFails = true;
  await run(env(state, { DEBUG: "true" }));
  assert.ok(!logs.some((line) => / remoteState\[/.test(line)));
  car.remoteFails = false;
  car.extraRemote = { campingModeState: "1", parkingComfortState: "0", unknownMode: "x".repeat(7000) };
  logs = [];
  await run(env(state, { DEBUG: "true" }));
  const parts = logs.filter((line) => / remoteState\[\d+\/\d+\] /.test(line));
  assert.equal(parts.length, 2);
  const captured = JSON.parse(parts.map((line) => line.replace(/^.*? remoteState\[\d+\/\d+\] /, "")).join(""));
  assert.deepEqual(captured, { vstdModeState: "0", ...car.extraRemote });
  assert.ok(!logs.some((line) => / status\[/.test(line)));
  logs = [];
  await run(env(state, { DEBUG: "true" }));
  assert.ok(!logs.some((line) => / remoteState\[/.test(line)));
});

for (const [why, said] of [
  ["expiry", /token expired, logging in ·/],
  ["a login elsewhere", /signed out: the account logged in elsewhere .*, logging in ·/],
]) {
  test(`session ended by ${why}: logs in again once, says why, and carries on`, async () => {
    const state = kv();
    await run(env(state));
    state.m.set("lastLogin", "0");
    tokenValid = false;
    lostBy = why;
    calls = [];
    logs = [];
    car = { engine: "engine-off", lat: 1.4, lon: 103.9, sentry: false };
    await run(env(state));
    assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 1);
    assert.equal(sent(), 1);
    assert.ok(logs.some((l) => said.test(l)), logs.join("\n"));
    assert.ok(!logs.some((l) => / error: /.test(l)), logs.join("\n"));
  });

  test(`session ended by ${why} within the hold-back: no second login`, async () => {
    const state = kv();
    await run(env(state));
    tokenValid = false;
    lostBy = why;
    calls = [];
    logs = [];
    await run(env(state));
    assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 0);
    assert.ok(logs.some((l) => /login deferred for \d+ min \(cooldown\)/.test(l)), logs.join("\n"));
    assert.ok(!logs.some((l) => /logging in ·/.test(l)), logs.join("\n"));
  });
}

for (const [host, directory, status, message, messageCategory] of [
  ["gateway-pub-hw-em-sg.zeekrlife.com", "initial", 200, undefined, "not_provided"],
  ["uc.test", "regional", 429, "Too many requests for me@example.com; token=SECRET", "rate_limited"],
]) {
  test(`a failed ${directory} user check reports safe details before password login`, async () => {
    globalThis.fetch = async (url, init) => {
      const u = new URL(url);
      if (u.host === host && u.pathname.endsWith("/auth/checkUserV2")) {
        return new Response(JSON.stringify({ success: false, code: 1001, message, data: { email: "me@example.com", token: "SECRET" } }), { status });
      }
      return fakeApi(url, init);
    };
    await assert.rejects(run(env(kv())), (err) => {
      const prefix = "user check failed ";
      assert.ok(err.message.startsWith(prefix));
      assert.deepEqual(JSON.parse(err.message.slice(prefix.length)), {
        family: "EM", directory, httpStatus: status, code: 1001, success: false, messageCategory,
      });
      return true;
    });
    assert.ok(!calls.some((c) => c.endsWith("/loginByEmailEncrypt")));
  });
}

test("missing secrets are named", async () => {
  await assert.rejects(run({ STATE: kv() }), /missing: ZEEKR_EMAIL, ZEEKR_PASSWORD/);
});

test("the country comes from the account; an unknown email is named as such", async () => {
  const state = kv();
  await run(env(state));
  assert.equal(JSON.parse(state.m.get("session")).country, "SG");
  await assert.rejects(run(env(kv(), { ZEEKR_EMAIL: "stranger@example.com" })), /no Zeekr account with this email/);
});

test("GEOFENCES must be set: missing stops before login, 'none' means no geofences", async () => {
  await assert.rejects(run(env(kv(), { GEOFENCES: "" })), /missing: GEOFENCES/);
  assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 0);
  car = { engine: "engine-off", lat: 1.3005, lon: 103.8, sentry: false };
  await run(env(kv(), { GEOFENCES: "none" }));
  assert.equal(sent(), 1);
});

test("a missing STATE binding is named before anything else happens", async () => {
  const { STATE, ...noStorage } = env(kv());
  await assert.rejects(run(noStorage), /no storage: bind a KV namespace named STATE/);
  assert.equal(calls.length, 0);
});

test("the log shows gear and speed; the gear alone says parked, whatever the engine status or speed", async () => {
  car = { engine: "engine-running", gear: "0", speed: "0.0", lat: 1.35, lon: 103.85, sentry: false };
  await run(env(kv()));
  assert.equal(sent(), 1);
  assert.ok(logs.some((l) => /gear=P speed=0km\/h usage=1 battery=80% sentry=off .* -> enable: attempt 1\/6$/.test(l)), logs.join("\n"));

  calls = [];
  logs = [];
  car = { engine: "engine-off", gear: "0", speed: "7", lat: 1.35, lon: 103.85, sentry: false };
  await run(env(kv()));
  assert.equal(sent(), 1);
  assert.ok(logs.some((l) => /gear=P speed=7km\/h usage=1 .* -> enable: attempt 1\/6$/.test(l)), logs.join("\n"));

  calls = [];
  logs = [];
  car = { engine: "engine-running", gear: "3", speed: "38", lat: 1.35, lon: 103.85, sentry: false };
  await run(env(kv()));
  assert.equal(sent(), 0);
  assert.ok(logs.some((l) => /gear=3 speed=38km\/h usage=1 .* -> none: not parked \(gear 3\)$/.test(l)), logs.join("\n"));
});

test("parked with someone in the car: no command until the car is switched off, and no attempt used", async () => {
  const state = kv();
  car = { engine: "engine-running", gear: "0", speed: "0.0", usage: "13", lat: 1.35, lon: 103.85, sentry: false };
  await run(env(state));
  await run(env(state));
  assert.equal(sent(), 0);
  assert.ok(logs.some((l) => /usage=13 .* -> none: car in use \(usage 13\)$/.test(l)), logs.join("\n"));
  assert.equal(JSON.parse(state.m.get("parking:VIN0000000000ABC123")).attempts, 0);

  car.usage = "1";
  await run(env(state));
  assert.equal(sent(), 1);
  assert.ok(logs.some((l) => /usage=1 .* -> enable: attempt 1\/6$/.test(l)), logs.join("\n"));
});

test("an EM account logs in with the same calls as before, on its country's servers", async () => {
  const state = kv();
  await run(env(state));
  assert.deepEqual(calls.slice(0, 4), [
    "GET gateway-pub-hw-em-sg.zeekrlife.com/overseas-app/region/url",
    "POST gateway-pub-hw-em-sg.zeekrlife.com/zeekr-cuc-idaas-sea/auth/checkUserV2",
    "POST uc.test/auth/checkUserV2",
    "POST uc.test/auth/loginByEmailEncrypt",
  ]);
  const session = JSON.parse(state.m.get("session"));
  assert.deepEqual([session.region, session.loginServer, session.projectId], ["SEA", "https://sea-snc-tsp-api-gw.zeekrlife.com/", "ZEEKR_SEA"]);
  assert.equal(projectId, "ZEEKR_SEA");
});

test("a European account with the European app's keys logs in through the European servers", async () => {
  const state = kv();
  await run(env(state, { ZEEKR_EMAIL: "eu@example.com", ...EU_KEYS }));
  const session = JSON.parse(state.m.get("session"));
  assert.deepEqual(
    [session.country, session.region, session.userCenter, session.loginServer, session.projectId],
    ["NL", "EU", "https://gateway-pub-azure.zeekr.eu/zeekr-cuc-idaas/", "https://eu-snc-tsp-api-gw.zeekrlife.com/", "ZEEKR_EU"],
  );
  assert.ok(calls.includes("POST gateway-pub-azure.zeekr.eu/zeekr-cuc-idaas/auth/loginByEmailEncrypt"), calls.join("\n"));
  assert.ok(calls.includes("POST eu-snc-tsp-api-gw.zeekrlife.com/ms-remote-control/v1.0/remoteControl/control"), calls.join("\n"));
  assert.equal(projectId, "ZEEKR_EU");
  assert.ok(logs.some((l) => /logged in \(NL account, region EU\), 1 car\(s\)$/.test(l)), logs.join("\n"));
});

test("a European account with the built-in keys is told it needs the European app's keys", async () => {
  await assert.rejects(
    run(env(kv(), { ZEEKR_EMAIL: "eu@example.com" })),
    /no Zeekr account with this email in Southeast Asia, the Middle East or Latin America; a European account needs the keys of the European Zeekr app/,
  );
  assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 0);
  await assert.rejects(run(env(kv(), { ZEEKR_EMAIL: "stranger@example.com", ...EU_KEYS })), /^Error: no Zeekr account with this email in Europe$/);
});

test("just after midnight UTC, once a day, the log says when a newer version is published", async () => {
  const midnight = Date.parse("2026-10-17T00:01:30Z");
  published = "9.0.0";
  await announceUpdate(midnight);
  assert.deepEqual(logs, [`[v${ABOUT.version}] version 9.0.0 is available, see ${ABOUT.repo}; to upgrade, Sync fork on GitHub`]);
  assert.match(calls[0], / raw\.githubusercontent\.com\/dts88\/zeekr-shortcut-sentrymode-on\/main\/package\.json$/);

  logs = [];
  calls = [];
  await announceUpdate(Date.parse("2026-10-17T00:05:00Z"));
  await announceUpdate(Date.parse("2026-10-17T12:00:00Z"));
  assert.equal(calls.length, 0);
  for (published of [ABOUT.version, "0.0.1", "not a version", "9.9.9 visit example.com", null]) await announceUpdate(midnight);
  assert.deepEqual(logs, []);
});

test("a refused sentry command still uses its attempt: six commands, then it gives up", async () => {
  const state = kv();
  refused = true;
  for (let i = 0; i < 8; i++) await run(env(state));
  assert.equal(sent(), 6);
  assert.ok(logs.some((l) => /sentry start failed: sentry command rejected/.test(l)), logs.join("\n"));
  assert.ok(logs.some((l) => /-> none: gave up after 6 attempts$/.test(l)), logs.join("\n"));
});

test("with no car shared yet, each tick asks for the car list again, and a car shared later is checked", async () => {
  const state = kv();
  vins = [];
  await run(env(state));
  await run(env(state));
  assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 1);
  assert.equal(calls.filter((c) => c.endsWith("/vehicle-list")).length, 2);
  assert.ok(logs.some((l) => /logged in \(SG account, region SEA\), 0 car\(s\)$/.test(l)), logs.join("\n"));
  assert.ok(logs.some((l) => /\] 0 car\(s\)$/.test(l)), logs.join("\n"));

  vins = ["VIN0000000000ABC123"];
  calls = [];
  await run(env(state));
  assert.equal(sent(), 1);
  assert.equal(JSON.parse(state.m.get("session")).vins.length, 1);
});

test("a login is kept when the car list fails right after it, so the next tick needs no second login", async () => {
  const state = kv();
  vins = null;
  await assert.rejects(run(env(state)), /vehicle list failed/);
  assert.equal(JSON.parse(state.m.get("session")).bearerToken, "BEARER");

  vins = ["VIN0000000000ABC123"];
  await run(env(state));
  assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 1);
  assert.equal(sent(), 1);
});

test("the stored session holds neither the password nor the user-center token, and a new email logs in again", async () => {
  const state = kv();
  await run(env(state));
  const stored = state.m.get("session");
  assert.doesNotMatch(stored, /"pw"|"AUTH"|authToken|password/);
  assert.equal(JSON.parse(stored).email, SECRETS.ZEEKR_EMAIL);

  state.m.set("lastLogin", "0");
  calls = [];
  await run(env(state, { ZEEKR_EMAIL: "eu@example.com", ...EU_KEYS }));
  assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 1);
  assert.equal(JSON.parse(state.m.get("session")).email, "eu@example.com");
});

test("the hold-back lets the 5-minute tick at the 30-minute mark log in", async () => {
  const state = kv();
  await run(env(state));
  tokenValid = false;
  state.m.set("lastLogin", String(Date.now() - 29.5 * 60_000));
  calls = [];
  await run(env(state));
  assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 1);
});

test("DRY_RUN is true, 1 or yes in any case; anything else is live", async () => {
  for (const DRY_RUN of ["TRUE", "1", "yes", true]) await run(env(kv(), { DRY_RUN }));
  assert.equal(sent(), 0);
  for (const DRY_RUN of ["no", "", false]) await run(env(kv(), { DRY_RUN }));
  assert.equal(sent(), 3);
});

test("a tick writes each KV key at most once, also when it logs in (KV: one write per key per second)", async () => {
  const twice = (state) => state.puts.filter((k, i) => state.puts.indexOf(k) !== i);
  const state = kv();
  await run(env(state)); // first login, car away: lastLogin, session, parking
  assert.deepEqual(twice(state), []);

  state.puts = [];
  state.m.set("lastLogin", "0");
  tokenValid = false;
  car.lat = 1.4; // a new parking, so the parking key is written too
  await run(env(state)); // token expired: logs in again within the tick
  assert.deepEqual(twice(state), []);
  assert.ok(state.puts.includes("session"));

  state.puts = [];
  vins = null;
  state.m.set("lastLogin", "0");
  await run(env(state, { ZEEKR_EMAIL: "eu@example.com", ...EU_KEYS })).catch(() => {}); // car list fails after login
  assert.deepEqual(twice(state), []);
});

test("the session found gone at the sentry command: one login, the command sent again, one attempt counted", async () => {
  const state = kv();
  await run(env(state));
  assert.equal(sent(), 1);

  state.m.set("lastLogin", "0");
  car.lat = 1.4; // a new parking: attempt 1 again
  lostAtCommand = true;
  calls = [];
  logs = [];
  await run(env(state));
  assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 1);
  assert.equal(sent(), 2); // the one that found the session gone, then the one after logging in
  assert.equal(JSON.parse(state.m.get("parking:VIN0000000000ABC123")).attempts, 1);
  assert.ok(!logs.some((l) => /sentry start failed/.test(l)), logs.join("\n"));
});

test("upgrading from a 0.4.3 session (no email, a stored user-center token): one login, then none", async () => {
  const state = kv();
  await run(env(state));
  const old = JSON.parse(state.m.get("session"));
  delete old.email;
  old.authToken = "AUTH";
  state.m.set("session", JSON.stringify(old));
  state.m.set("lastLogin", "0");

  calls = [];
  await run(env(state));
  assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 1);
  const now = JSON.parse(state.m.get("session"));
  assert.equal(now.email, SECRETS.ZEEKR_EMAIL);
  assert.equal(now.authToken, undefined);

  calls = [];
  await run(env(state));
  assert.equal(calls.filter((c) => c.endsWith("/loginByEmailEncrypt")).length, 0);
});
