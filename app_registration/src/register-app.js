import { performance } from 'node:perf_hooks';
import { httpTransport } from './registration-api.js';
import { RegistrationError } from './errors.js';

export { RegistrationError } from './errors.js';

const DEFAULT_TOTAL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_REQUEST_MS = 15_000;
const MAX_TIMER_MS = 2_147_483_647;
// Mirrors the server: defaultRobotName is limited to 64 UTF-16 code units
// (String.length), welcome_message to fewer than 500 Unicode code points.
const MAX_ROBOT_NAME_UNITS = 64;
const MAX_WELCOME_MESSAGE_POINTS = 499;
const SCOPE_GRANT_URL = 'https://open-dev.dingtalk.com/page/scope';
const INTERMEDIATE = new Set(['WAITING', 'SCANNED', 'CREATING', 'SELECTING', 'PUBLISHING', 'APPROVING']);
const TERMINAL = new Set(['SUCCESS', 'FAIL', 'EXPIRED']);
const OPTIONAL_ID_KEYS = ['agent_id', 'robot_code', 'unified_app_id'];
const OPTION_KEYS = new Set([
  'source', 'mode', 'outgoingUrl', 'robotName', 'welcomeMessage', 'signal',
  'timeoutMs', 'requestTimeoutMs', 'onQRCodeReady', 'onStatusChange', 'onScopeGrantReady',
]);
const FETCH_OPTION_KEYS = new Set(['signal', 'requestTimeoutMs']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSignal(signal) {
  return !!signal && typeof signal.aborted === 'boolean' &&
    typeof signal.addEventListener === 'function' && typeof signal.removeEventListener === 'function';
}

function validHttps(value) {
  if (!isNonempty(value) || !/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

function validDuration(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_TIMER_MS;
}

function seconds(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= Math.floor(MAX_TIMER_MS / 1000);
}

function syncFunction(value) {
  return typeof value === 'function' && !['AsyncFunction', 'AsyncGeneratorFunction', 'GeneratorFunction'].includes(value.constructor?.name);
}

/** Trims an optional text; blank (or absent) means "not provided". */
function optionalText(value) {
  return typeof value === 'string' ? (value.trim() || undefined) : undefined;
}

/** Unicode code points, which is how the server measures welcome_message. */
function codePoints(text) {
  return [...text].length;
}

/**
 * robot_name is display-only metadata on SUCCESS. It is never derived from
 * another field, and a missing or blank value counts as "not returned".
 */
function parseRobotName(data) {
  const value = data.robot_name;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new RegistrationError('PROTOCOL_ERROR', 'poll');
  return value.trim() ? value : undefined;
}

function resolveDependencies(dependencies) {
  return {
    now: dependencies.now ?? (() => performance.now()),
    wallNow: dependencies.wallNow ?? Date.now,
    sleep: dependencies.wait ?? wait,
    transport: dependencies.transport ?? httpTransport,
  };
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('cancelled'));
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); cleanup(); reject(new Error('cancelled')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Runs one operation (an HTTP request or an interval wait) inside a deadline
 * and an external abort signal. Every failure leaves here as a sanitized
 * RegistrationError; onTimeout maps a fired timer to the flow-specific code.
 * The race enforces the deadline even if a test transport ignores AbortSignal.
 */
async function runBounded({ operation, limitMs, stage, deadline, signal, now, isRequest, onTimeout }) {
  const check = () => {
    if (signal?.aborted) throw new RegistrationError('ABORTED', stage);
    if (now() >= deadline) throw new RegistrationError('TIMEOUT', stage);
  };
  check();
  const totalLimited = deadline - now() <= limitMs;
  const controller = new AbortController();
  let timedOut = false;
  let timer;
  let listener;
  const interrupted = new Promise((_, reject) => {
    listener = () => {
      controller.abort();
      reject(new RegistrationError('ABORTED', stage));
    };
    signal?.addEventListener('abort', listener, { once: true });
    // Recheck after subscribing, including nonstandard injected signal objects.
    if (signal?.aborted) return listener();
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new RegistrationError('TIMEOUT', stage));
    }, Math.max(1, Math.min(limitMs, deadline - now())));
  });
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => {
        check();
        return operation(controller.signal);
      }),
      interrupted,
    ]);
    check();
    return result;
  } catch (error) {
    if (signal?.aborted) throw new RegistrationError('ABORTED', stage);
    if (timedOut) throw onTimeout(stage, totalLimited);
    check();
    if (error instanceof RegistrationError) {
      // Copy only safe fields; never retain a transport's arbitrary message/cause.
      throw new RegistrationError(error.code, stage, { httpStatus: error.httpStatus, serverCode: error.serverCode });
    }
    if (isRequest && (stage === 'init' || stage === 'begin')) {
      throw new RegistrationError(stage === 'init' ? 'INIT_OUTCOME_UNKNOWN' : 'BEGIN_OUTCOME_UNKNOWN', stage);
    }
    throw new RegistrationError('TRANSPORT_ERROR', stage);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', listener);
  }
}

function registrationTimeout(stage, totalLimited) {
  if (totalLimited) return new RegistrationError('TIMEOUT', stage);
  if (stage === 'init' || stage === 'begin') {
    return new RegistrationError(stage === 'init' ? 'INIT_OUTCOME_UNKNOWN' : 'BEGIN_OUTCOME_UNKNOWN', stage);
  }
  return new RegistrationError('REQUEST_TIMEOUT', stage);
}

function fetchTimeout() {
  return new RegistrationError('REQUEST_TIMEOUT', 'poll');
}

/** One JSON POST to a registration endpoint, validated down to a successful errcode. */
async function postJson(transport, run, stage, body, requestTimeoutMs) {
  const response = await run(
    signal => transport({ path: `/app/registration/${stage}`, body, signal, stage }),
    stage,
    requestTimeoutMs,
    true,
  );
  if (!isRecord(response) || !Number.isInteger(response.status)) throw new RegistrationError('PROTOCOL_ERROR', stage);
  if (response.status < 200 || response.status >= 300) throw new RegistrationError('HTTP_ERROR', stage, { httpStatus: response.status });
  const data = response.data;
  if (!isRecord(data) || typeof data.errcode !== 'number' || !Number.isFinite(data.errcode)) throw new RegistrationError('PROTOCOL_ERROR', stage);
  if (data.errcode !== 0) throw new RegistrationError('API_ERROR', stage, { serverCode: data.errcode });
  return data;
}

export class RegistrationCredentials {
  constructor(fields) {
    this.clientId = fields.clientId;
    this.clientSecret = fields.clientSecret;
    this.mode = fields.mode;
    // The registration session handle. While it is valid, polling with it
    // returns the current robot name (and the credentials again), so treat it
    // exactly like a secret.
    this.deviceCode = fields.deviceCode;
    for (const key of ['agentId', 'robotCode', 'unifiedAppId', 'robotName', 'userId', 'corpId']) {
      if (fields[key] !== undefined) this[key] = fields[key];
    }
    Object.freeze(this);
  }

  toJSON() {
    return {
      clientId: this.clientId,
      clientSecret: '[REDACTED]',
      deviceCode: '[REDACTED]',
      mode: this.mode,
      ...(this.agentId === undefined ? {} : { agentId: this.agentId }),
      ...(this.robotCode === undefined ? {} : { robotCode: this.robotCode }),
      ...(this.unifiedAppId === undefined ? {} : { unifiedAppId: this.unifiedAppId }),
      ...(this.robotName === undefined ? {} : { robotName: this.robotName }),
      ...(this.userId === undefined ? {} : { userId: this.userId }),
      ...(this.corpId === undefined ? {} : { corpId: this.corpId }),
    };
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return this.toJSON();
  }
}

function validate(options) {
  const fail = () => { throw new RegistrationError('INVALID_OPTIONS', 'validate'); };
  if (!isRecord(options) || Object.keys(options).some(key => !OPTION_KEYS.has(key))) fail();
  if (!syncFunction(options.onQRCodeReady)) fail();
  if (options.onStatusChange !== undefined && !syncFunction(options.onStatusChange)) fail();
  if (options.onScopeGrantReady !== undefined && !syncFunction(options.onScopeGrantReady)) fail();
  if (options.source !== undefined && typeof options.source !== 'string') fail();
  const mode = options.mode === undefined ? 'STREAM' : options.mode;
  if (mode !== 'STREAM' && mode !== 'HTTPS') fail();
  if (mode === 'HTTPS' && !validHttps(options.outgoingUrl)) fail();
  if (mode === 'STREAM' && options.outgoingUrl !== undefined) fail();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TOTAL_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_MS;
  if (!validDuration(timeoutMs) || !validDuration(requestTimeoutMs)) fail();
  if (options.signal !== undefined && !isSignal(options.signal)) fail();
  if (options.robotName !== undefined && typeof options.robotName !== 'string') fail();
  if (options.welcomeMessage !== undefined && typeof options.welcomeMessage !== 'string') fail();
  // Mirrors the server: trim first, blank means "not provided", then count.
  const robotName = optionalText(options.robotName);
  if (robotName !== undefined && robotName.length > MAX_ROBOT_NAME_UNITS) fail();
  const welcomeMessage = optionalText(options.welcomeMessage);
  if (welcomeMessage !== undefined && codePoints(welcomeMessage) > MAX_WELCOME_MESSAGE_POINTS) fail();
  return { ...options, mode, robotName, welcomeMessage, timeoutMs, requestTimeoutMs };
}

/**
 * Builds a link to the existing application's scope-grant page. No request is
 * made and no permission is granted. The page computes the missing default
 * scopes itself. This is for internal enterprise applications; the operator
 * must sign in to the owning organization and have the required app role.
 */
export function buildScopeGrantLink(clientId, source) {
  if (!isNonempty(clientId) || (source !== undefined && typeof source !== 'string')) {
    throw new RegistrationError('INVALID_OPTIONS', 'validate');
  }
  const query = new URLSearchParams({ clientId: clientId.trim() });
  if (source !== undefined) query.set('source', source);
  return `${SCOPE_GRANT_URL}?${query.toString()}`;
}

/**
 * Register/select an application without existing app credentials.
 * Callbacks must be short and synchronous. No automatic request retries.
 * dependencies is an offline test seam; never inject an untrusted transport.
 */
export async function registerApp(options, dependencies = {}) {
  const cfg = validate(options);
  const { now, wallNow, sleep, transport } = resolveDependencies(dependencies);
  let deadline = now() + cfg.timeoutMs;
  let previousStatus;

  const check = (stage) => {
    if (cfg.signal?.aborted) throw new RegistrationError('ABORTED', stage);
    if (now() >= deadline) throw new RegistrationError('TIMEOUT', stage);
  };

  const run = (operation, stage, limitMs, isRequest = false) => runBounded({
    operation, limitMs, stage, deadline, signal: cfg.signal, now, isRequest,
    onTimeout: registrationTimeout,
  });
  const post = (stage, body) => postJson(transport, run, stage, body, cfg.requestTimeoutMs);

  const notify = (callback, info) => {
    check('callback');
    if (callback) {
      try {
        const result = callback(Object.freeze(info));
        if (result && typeof result.then === 'function') {
          Promise.resolve(result).catch(() => {});
          throw new Error('asynchronous callback');
        }
      } catch {
        throw new RegistrationError('CALLBACK_ERROR', 'callback');
      }
    }
    check('callback');
  };

  check('init');
  const initStarted = now();
  const initial = await post('init', cfg.source === undefined ? {} : { source: cfg.source });
  if (!isNonempty(initial.nonce) || !seconds(initial.expires_in)) throw new RegistrationError('PROTOCOL_ERROR', 'init');
  if (now() >= initStarted + initial.expires_in * 1000) throw new RegistrationError('TIMEOUT', 'init');
  check('begin');
  const beginStarted = now();
  const begun = await post('begin', {
    nonce: initial.nonce,
    mode: cfg.mode,
    ...(cfg.mode === 'HTTPS' ? { outgoing_url: cfg.outgoingUrl } : {}),
    // settings is a JSON *string* on the wire, not a nested object. It only
    // pre-fills the robot name on the authorization page; the effective name
    // comes back from poll as robot_name.
    ...(cfg.robotName === undefined ? {} : { settings: JSON.stringify({ defaultRobotName: cfg.robotName }) }),
    // The welcome message is a separate top-level field, never inside settings.
    ...(cfg.welcomeMessage === undefined ? {} : { welcome_message: cfg.welcomeMessage }),
  });
  if (!isNonempty(begun.device_code) || !isNonempty(begun.user_code) ||
      !validHttps(begun.verification_uri) || !validHttps(begun.verification_uri_complete) ||
      !seconds(begun.expires_in) || !seconds(begun.interval)) {
    throw new RegistrationError('PROTOCOL_ERROR', 'begin');
  }
  deadline = Math.min(deadline, beginStarted + begun.expires_in * 1000);
  check('begin');
  const ttlMs = deadline - now();
  notify(cfg.onQRCodeReady, {
    url: begun.verification_uri_complete,
    verificationUri: begun.verification_uri,
    userCode: begun.user_code,
    expiresIn: Math.max(0, Math.floor(ttlMs / 1000)),
    expiresAt: wallNow() + ttlMs,
  });

  while (true) {
    await run(signal => sleep(begun.interval * 1000, signal), 'poll', MAX_TIMER_MS);
    const data = await post('poll', { device_code: begun.device_code });
    if (!INTERMEDIATE.has(data.status) && !TERMINAL.has(data.status)) throw new RegistrationError('PROTOCOL_ERROR', 'poll');
    let credentials;
    if (data.status === 'SUCCESS') {
      if (!isNonempty(data.client_id) || !isNonempty(data.client_secret)) throw new RegistrationError('PROTOCOL_ERROR', 'poll');
      for (const key of OPTIONAL_ID_KEYS) {
        if (data[key] !== undefined && typeof data[key] !== 'string') throw new RegistrationError('PROTOCOL_ERROR', 'poll');
      }
      // Identity fields are optional and may explicitly be null; unlike the
      // opaque IDs above, a null value means "not returned", not bad protocol.
      for (const key of ['user_id', 'corp_id']) {
        if (data[key] !== undefined && data[key] !== null && typeof data[key] !== 'string') {
          throw new RegistrationError('PROTOCOL_ERROR', 'poll');
        }
      }
      const mode = data.mode === undefined && cfg.mode === 'STREAM' ? 'STREAM' : data.mode;
      if (mode !== cfg.mode) throw new RegistrationError('PROTOCOL_ERROR', 'poll');
      credentials = new RegistrationCredentials({
        clientId: data.client_id,
        clientSecret: data.client_secret,
        mode,
        deviceCode: begun.device_code,
        robotName: parseRobotName(data),
        ...(data.agent_id === undefined ? {} : { agentId: data.agent_id }),
        ...(data.robot_code === undefined ? {} : { robotCode: data.robot_code }),
        ...(data.unified_app_id === undefined ? {} : { unifiedAppId: data.unified_app_id }),
        ...(data.user_id === undefined || data.user_id === null ? {} : { userId: data.user_id }),
        ...(data.corp_id === undefined || data.corp_id === null ? {} : { corpId: data.corp_id }),
      });
    }
    if (data.status !== previousStatus) {
      previousStatus = data.status;
      notify(cfg.onStatusChange, {
        status: data.status,
        interval: begun.interval,
        remainingSeconds: Math.max(0, Math.floor((deadline - now()) / 1000)),
      });
    }
    if (credentials) {
      if (cfg.onScopeGrantReady && isNonempty(cfg.source)) {
        notify(cfg.onScopeGrantReady, {
          clientId: credentials.clientId,
          source: cfg.source,
          url: buildScopeGrantLink(credentials.clientId, cfg.source),
        });
      }
      return credentials;
    }
    if (data.status === 'FAIL') throw new RegistrationError('REGISTRATION_FAILED', 'poll');
    if (data.status === 'EXPIRED') throw new RegistrationError('SESSION_EXPIRED', 'poll');
  }
}

/**
 * Looks up the current published robot name of a completed registration with a
 * single read-only poll. Returns undefined when the server did not return one.
 * Everything else in the response, including any credentials the server may
 * send again, is discarded. No automatic request retries.
 */
export async function fetchRobotName(deviceCode, options = {}, dependencies = {}) {
  const fail = () => { throw new RegistrationError('INVALID_OPTIONS', 'validate'); };
  if (!isRecord(options) || Object.keys(options).some(key => !FETCH_OPTION_KEYS.has(key))) fail();
  if (!isNonempty(deviceCode)) fail();
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_MS;
  if (!validDuration(requestTimeoutMs)) fail();
  if (options.signal !== undefined && !isSignal(options.signal)) fail();
  const { now, transport } = resolveDependencies(dependencies);
  const deadline = now() + requestTimeoutMs;
  const run = (operation, stage, isRequest) => runBounded({
    operation, limitMs: requestTimeoutMs, stage, deadline, signal: options.signal, now, isRequest,
    onTimeout: fetchTimeout,
  });
  const data = await postJson(transport, run, 'poll', { device_code: deviceCode }, requestTimeoutMs);
  if (data.status === 'SUCCESS') return parseRobotName(data);
  // An expired device_code comes back as FAIL or EXPIRED; both mean the
  // registration session can no longer be polled.
  if (data.status === 'FAIL' || data.status === 'EXPIRED') throw new RegistrationError('SESSION_EXPIRED', 'poll');
  throw new RegistrationError('PROTOCOL_ERROR', 'poll');
}
