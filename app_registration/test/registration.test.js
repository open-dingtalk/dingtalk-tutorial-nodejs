import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { registerApp, fetchRobotName, buildScopeGrantLink, RegistrationError } from '../src/register-app.js';
import { createHttpTransport } from '../src/registration-api.js';

const PRIVATE = 'private-value-never-log';
const INIT = { errcode: 0, nonce: PRIVATE, expires_in: 300 };
const BEGIN = {
  errcode: 0, device_code: PRIVATE, user_code: 'TEST-CODE',
  verification_uri: 'https://example.invalid/verify',
  verification_uri_complete: 'https://example.invalid/verify?user_code=TEST-CODE',
  expires_in: 7200, interval: 2,
};
const SUCCESS = {
  errcode: 0, status: 'SUCCESS', client_id: 'test-app', client_secret: PRIVATE,
  agent_id: '900719925474099312345', robot_code: 'test-robot', unified_app_id: 'test-unified', mode: 'STREAM',
  user_id: 'staff-123', corp_id: 'dingcorp-test',
};

function fixture({ initial = INIT, begun = BEGIN, results = [SUCCESS], hook } = {}) {
  let clock = 0;
  let index = 0;
  const calls = [];
  const waits = [];
  const qr = [];
  const statuses = [];
  const deps = {
    now: () => clock,
    wallNow: () => 1_700_000_000_000,
    wait: async (ms, signal) => {
      assert.equal(signal.aborted, false);
      waits.push(ms);
      clock += ms;
    },
    transport: async request => {
      calls.push({ ...request, at: clock });
      if (hook) await hook(request, { advance: ms => { clock += ms; } });
      return {
        status: 200,
        data: request.stage === 'init' ? initial : request.stage === 'begin' ? begun : results[index++],
      };
    },
  };
  const options = { onQRCodeReady: info => qr.push(info), onStatusChange: info => statuses.push(info) };
  return { deps, options, calls, waits, qr, statuses };
}

function errorCode(code, stage) {
  return error => {
    assert.ok(error instanceof RegistrationError);
    assert.equal(error.code, code);
    if (stage) assert.equal(error.stage, stage);
    assert.equal(error.cause, undefined);
    assert.ok(!inspect(error).includes(PRIVATE));
    assert.ok(!JSON.stringify(error).includes(PRIVATE));
    return true;
  };
}

test('STREAM success preserves string IDs, waits before poll, and redacts credentials', async () => {
  const f = fixture();
  const result = await registerApp({ ...f.options, source: 'OPEN_CLAW' }, f.deps);
  assert.deepEqual(f.calls.map(c => c.stage), ['init', 'begin', 'poll']);
  assert.deepEqual(f.calls[0].body, { source: 'OPEN_CLAW' });
  assert.deepEqual(f.calls[1].body, { nonce: PRIVATE, mode: 'STREAM' });
  assert.deepEqual(f.calls[2].body, { device_code: PRIVATE });
  assert.deepEqual(f.waits, [2000]);
  assert.equal(f.calls[2].at, 2000);
  assert.equal(f.qr.length, 1);
  assert.equal(f.qr[0].expiresIn, 7200);
  assert.equal(f.qr[0].expiresAt, 1_700_007_200_000);
  assert.equal(result.agentId, SUCCESS.agent_id);
  assert.equal(result.clientSecret, PRIVATE);
  assert.equal(result.mode, 'STREAM');
  assert.ok(!inspect(result).includes(PRIVATE));
  assert.ok(!JSON.stringify(result).includes(PRIVATE));
  assert.deepEqual(f.statuses.map(s => s.status), ['SUCCESS']);
});

test('SUCCESS returns the authorized user and organization identifiers', async () => {
  const f = fixture();
  const result = await registerApp(f.options, f.deps);
  assert.equal(result.userId, 'staff-123');
  assert.equal(result.corpId, 'dingcorp-test');
  assert.equal(result.toJSON().userId, 'staff-123');
  assert.equal(result.toJSON().corpId, 'dingcorp-test');
  assert.ok(!JSON.stringify(result).includes(PRIVATE));
});

for (const [user_id, corp_id] of [[undefined, undefined], [null, null]]) {
  test('missing identity fields remain unset', async () => {
    const f = fixture({ results: [{ ...SUCCESS, user_id, corp_id }] });
    const result = await registerApp(f.options, f.deps);
    assert.equal('userId' in result, false);
    assert.equal('corpId' in result, false);
  });
}

test('invalid identity fields are a protocol error', async () => {
  for (const [user_id, corp_id] of [[123, 'corp'], ['staff', false], [{}, 'corp'], ['staff', []]]) {
    const f = fixture({ results: [{ ...SUCCESS, user_id, corp_id }] });
    await assert.rejects(registerApp(f.options, f.deps), errorCode('PROTOCOL_ERROR', 'poll'));
    assert.equal(f.statuses.length, 0);
  }
});

test('identity fields on non-SUCCESS responses are ignored', async () => {
  const f = fixture({ results: [{ errcode: 0, status: 'WAITING', user_id: 'staff-123', corp_id: 'dingcorp-test' }, { ...SUCCESS, user_id: undefined, corp_id: undefined }] });
  const result = await registerApp(f.options, f.deps);
  assert.equal('userId' in result, false);
  assert.equal('corpId' in result, false);
});

test('HTTPS maps outgoing URL and requires matching returned mode', async () => {
  const f = fixture({ results: [{ ...SUCCESS, mode: 'HTTPS' }] });
  const result = await registerApp({ ...f.options, mode: 'HTTPS', outgoingUrl: 'https://example.invalid/callback' }, f.deps);
  assert.equal(result.mode, 'HTTPS');
  assert.equal(f.calls[1].body.outgoing_url, 'https://example.invalid/callback');
});

test('handles all intermediate states, duplicate states, and selecting to creating', async () => {
  const states = ['WAITING', 'WAITING', 'SCANNED', 'SELECTING', 'CREATING', 'PUBLISHING', 'APPROVING'];
  const f = fixture({ results: [...states.map(status => ({ errcode: 0, status })), SUCCESS] });
  await registerApp(f.options, f.deps);
  assert.deepEqual(f.statuses.map(s => s.status), ['WAITING', 'SCANNED', 'SELECTING', 'CREATING', 'PUBLISHING', 'APPROVING', 'SUCCESS']);
  assert.equal(f.waits.length, states.length + 1);
  assert.equal(f.qr.length, 1);
});

for (const [status, code] of [['FAIL', 'REGISTRATION_FAILED'], ['EXPIRED', 'SESSION_EXPIRED']]) {
  test(`${status} is terminal without reinitialization`, async () => {
    const f = fixture({ results: [{ errcode: 0, status, fail_reason: PRIVATE }] });
    await assert.rejects(registerApp(f.options, f.deps), errorCode(code, 'poll'));
    assert.equal(f.calls.length, 3);
    assert.deepEqual(f.statuses.map(s => s.status), [status]);
  });
}

for (const change of [
  { mode: 'http' }, { mode: 'HTTPS' }, { mode: 'HTTPS', outgoingUrl: 'http://example.invalid' },
  { mode: 'HTTPS', outgoingUrl: 'https://user:pass@example.invalid' },
  { mode: 'HTTPS', outgoingUrl: 'https:example.invalid' },
  { mode: 'HTTPS', outgoingUrl: 'https://example.invalid/path with space' },
  { mode: 'HTTPS', outgoingUrl: 'https://example.invalid\\callback' },
  { outgoingUrl: 'https://example.invalid' }, { timeoutMs: 0 }, { timeoutMs: Infinity },
  { requestTimeoutMs: -1 }, { onQRCodeReady: undefined }, { source: 123 },
  { signal: {} }, { unexpected: true }, { onQRCodeReady: async () => {} }, { robotName: 123 }, { robotName: null },
  { welcomeMessage: 123 }, { welcomeMessage: null },
]) {
  test(`invalid options fail before network: ${Object.keys(change).join(',')} ${String(change.mode ?? '')}`, async () => {
    const f = fixture();
    await assert.rejects(registerApp({ ...f.options, ...change }, f.deps), errorCode('INVALID_OPTIONS', 'validate'));
    assert.equal(f.calls.length, 0);
  });
}

test('pre-cancelled signal makes zero requests', async () => {
  const f = fixture();
  const controller = new AbortController();
  controller.abort(PRIVATE);
  await assert.rejects(registerApp({ ...f.options, signal: controller.signal }, f.deps), errorCode('ABORTED', 'init'));
  assert.equal(f.calls.length, 0);
});

test('QR callback can cancel without any poll', async () => {
  const f = fixture();
  const controller = new AbortController();
  await assert.rejects(registerApp({ ...f.options, signal: controller.signal, onQRCodeReady() { controller.abort(); } }, f.deps), errorCode('ABORTED', 'callback'));
  assert.equal(f.calls.length, 2);
});

test('QR callback errors are sanitized', async () => {
  const f = fixture();
  await assert.rejects(registerApp({ ...f.options, onQRCodeReady() { throw new Error(PRIVATE); } }, f.deps), errorCode('CALLBACK_ERROR', 'callback'));
  assert.equal(f.calls.length, 2);
});

test('promise returned from a synchronous callback is rejected safely', async () => {
  const f = fixture();
  await assert.rejects(registerApp({ ...f.options, onQRCodeReady() { return Promise.reject(new Error(PRIVATE)); } }, f.deps), errorCode('CALLBACK_ERROR', 'callback'));
  assert.equal(f.calls.length, 2);
});

test('status callback errors stop the flow', async () => {
  const f = fixture();
  await assert.rejects(registerApp({ ...f.options, onStatusChange() { throw new Error(PRIVATE); } }, f.deps), errorCode('CALLBACK_ERROR', 'callback'));
  assert.equal(f.calls.length, 3);
});

for (const stage of ['init', 'begin', 'poll']) {
  test(`${stage} network failure does not retry or retain raw error`, async () => {
    const f = fixture({ hook: request => { if (request.stage === stage) throw new Error(PRIVATE); } });
    const code = stage === 'init' ? 'INIT_OUTCOME_UNKNOWN' : stage === 'begin' ? 'BEGIN_OUTCOME_UNKNOWN' : 'TRANSPORT_ERROR';
    await assert.rejects(registerApp(f.options, f.deps), errorCode(code, stage));
    assert.equal(f.calls.filter(c => c.stage === stage).length, 1);
  });
}

test('unknown status is protocol error', async () => {
  const f = fixture({ results: [{ errcode: 0, status: 'NEW_STATUS' }] });
  await assert.rejects(registerApp(f.options, f.deps), errorCode('PROTOCOL_ERROR', 'poll'));
});

for (const initial of [null, [], {}, { ...INIT, errcode: false }, { ...INIT, errcode: '0' }, { ...INIT, nonce: '' }, { ...INIT, expires_in: 0 }]) {
  test('invalid init response is rejected', async () => {
    const f = fixture({ initial });
    await assert.rejects(registerApp(f.options, f.deps), errorCode('PROTOCOL_ERROR', 'init'));
    assert.equal(f.calls.length, 1);
  });
}

test('business error is distinct and sanitized', async () => {
  const f = fixture({ initial: { errcode: 40001, errmsg: PRIVATE } });
  await assert.rejects(registerApp(f.options, f.deps), error => {
    errorCode('API_ERROR', 'init')(error);
    assert.equal(error.serverCode, 40001);
    return true;
  });
});

for (const begun of [
  { ...BEGIN, verification_uri_complete: 'http://example.invalid' },
  { ...BEGIN, verification_uri: 'https://user:pass@example.invalid' },
  { ...BEGIN, device_code: '' }, { ...BEGIN, user_code: null },
  { ...BEGIN, interval: 0 }, { ...BEGIN, expires_in: true },
]) {
  test('invalid begin response never reaches QR callback', async () => {
    const f = fixture({ begun });
    await assert.rejects(registerApp(f.options, f.deps), errorCode('PROTOCOL_ERROR', 'begin'));
    assert.equal(f.qr.length, 0);
  });
}

for (const data of [
  { ...SUCCESS, client_secret: '' }, { ...SUCCESS, client_id: undefined },
  { ...SUCCESS, mode: 'HTTPS' }, { ...SUCCESS, agent_id: 123 }, { ...SUCCESS, robot_code: null },
]) {
  test('invalid success does not notify SUCCESS', async () => {
    const f = fixture({ results: [data] });
    await assert.rejects(registerApp(f.options, f.deps), errorCode('PROTOCOL_ERROR', 'poll'));
    assert.equal(f.statuses.length, 0);
  });
}

test('STREAM mode alone permits missing response mode', async () => {
  const f = fixture({ results: [{ ...SUCCESS, mode: undefined }] });
  assert.equal((await registerApp(f.options, f.deps)).mode, 'STREAM');
});

test('HTTPS may not silently fall back when response mode is missing', async () => {
  const f = fixture({ results: [{ ...SUCCESS, mode: undefined }] });
  await assert.rejects(registerApp({ ...f.options, mode: 'HTTPS', outgoingUrl: 'https://example.invalid/callback' }, f.deps), errorCode('PROTOCOL_ERROR', 'poll'));
});

test('overall deadline stops before poll', async () => {
  const f = fixture();
  await assert.rejects(registerApp({ ...f.options, timeoutMs: 1000 }, f.deps), errorCode('TIMEOUT', 'poll'));
  assert.equal(f.calls.length, 2);
});

test('nonce expires from init request start, not response time', async () => {
  const f = fixture({ initial: { ...INIT, expires_in: 1 }, hook: (request, clock) => { if (request.stage === 'init') clock.advance(1500); } });
  await assert.rejects(registerApp(f.options, f.deps), errorCode('TIMEOUT', 'init'));
  assert.equal(f.calls.length, 1);
});

test('device TTL counts begin network time', async () => {
  const f = fixture({ begun: { ...BEGIN, expires_in: 1 }, hook: (request, clock) => { if (request.stage === 'begin') clock.advance(1500); } });
  await assert.rejects(registerApp(f.options, f.deps), errorCode('TIMEOUT', 'begin'));
  assert.equal(f.qr.length, 0);
});

test('device TTL limits a longer requested total timeout', async () => {
  const f = fixture({ begun: { ...BEGIN, expires_in: 1 } });
  await assert.rejects(registerApp({ ...f.options, timeoutMs: 100_000 }, f.deps), errorCode('TIMEOUT', 'poll'));
  assert.equal(f.calls.length, 2);
});

test('deadline includes callback time', async () => {
  let time = 0;
  const f = fixture();
  await assert.rejects(registerApp({ ...f.options, timeoutMs: 1000, onQRCodeReady() { time = 1001; } }, { ...f.deps, now: () => time }), errorCode('TIMEOUT', 'callback'));
  assert.equal(f.calls.length, 2);
});

for (const stage of ['init', 'begin', 'poll']) {
  test(`${stage} request timeout is bounded even for an uncooperative transport`, async () => {
    const f = fixture();
    const transport = f.deps.transport;
    await assert.rejects(registerApp({ ...f.options, requestTimeoutMs: 5 }, {
      ...f.deps,
      transport: request => request.stage === stage ? new Promise(() => {}) : transport(request),
    }), errorCode(stage === 'init' ? 'INIT_OUTCOME_UNKNOWN' : stage === 'begin' ? 'BEGIN_OUTCOME_UNKNOWN' : 'REQUEST_TIMEOUT', stage));
  });
}

test('in-flight cancellation stops without waiting for request timeout', async () => {
  const f = fixture();
  const controller = new AbortController();
  await assert.rejects(registerApp({ ...f.options, signal: controller.signal }, {
    ...f.deps,
    transport: () => new Promise(() => { queueMicrotask(() => controller.abort()); }),
  }), errorCode('ABORTED', 'init'));
});

test('abort interrupts waiting between polls', async () => {
  const f = fixture();
  const controller = new AbortController();
  await assert.rejects(registerApp({ ...f.options, signal: controller.signal }, {
    ...f.deps,
    wait: () => new Promise(() => { queueMicrotask(() => controller.abort()); }),
  }), errorCode('ABORTED', 'poll'));
  assert.equal(f.calls.length, 2);
});

test('default wait responds to cancellation', async () => {
  const f = fixture();
  const controller = new AbortController();
  const { wait, ...deps } = f.deps;
  await assert.rejects(registerApp({ ...f.options, signal: controller.signal, onQRCodeReady() { setImmediate(() => controller.abort()); } }, deps), errorCode('ABORTED', 'poll'));
  assert.equal(f.calls.length, 2);
});

test('production HTTP adapter fixes URL, sends JSON and refuses redirect following', async () => {
  const seen = [];
  const transport = createHttpTransport(async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
  });
  const response = await transport({ path: '/app/registration/init', body: {}, stage: 'init', signal: new AbortController().signal });
  assert.deepEqual(response, { status: 200, data: { errcode: 0 } });
  assert.equal(seen[0].url, 'https://oapi.dingtalk.com/app/registration/init');
  assert.equal(seen[0].init.redirect, 'error');
  assert.equal(seen[0].init.body, '{}');
  assert.equal(seen[0].init.headers['Content-Type'], 'application/json');
});

for (const [status, body, code] of [[302, PRIVATE, 'HTTP_ERROR'], [500, PRIVATE, 'HTTP_ERROR'], [200, PRIVATE, 'PROTOCOL_ERROR'], [200, 'x'.repeat(1024 * 1024 + 1), 'PROTOCOL_ERROR']]) {
  test(`HTTP adapter validates response without logging raw content: ${status} ${code}`, async () => {
    const transport = createHttpTransport(async () => new Response(body, { status }));
    await assert.rejects(registerApp({ onQRCodeReady() {} }, { transport }), errorCode(code, 'init'));
  });
}

test('real total deadline interrupts an uncooperative request', async () => {
  await assert.rejects(registerApp({ onQRCodeReady() {}, timeoutMs: 10 }, {
    transport: () => new Promise(() => {}),
  }), errorCode('TIMEOUT', 'init'));
});

test('slow polls are serial and the interval starts after response completion', async () => {
  let active = 0;
  let maxActive = 0;
  const f = fixture({
    results: [{ errcode: 0, status: 'WAITING' }, SUCCESS],
    hook: async (request, clock) => {
      if (request.stage !== 'poll') return;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      clock.advance(6000);
      active -= 1;
    },
  });
  await registerApp(f.options, f.deps);
  assert.equal(maxActive, 1);
  assert.deepEqual(f.calls.filter(c => c.stage === 'poll').map(c => c.at), [2000, 10000]);
});

test('QR window uses the earlier local budget, not only server TTL', async () => {
  const f = fixture();
  await registerApp({ ...f.options, timeoutMs: 600_000 }, f.deps);
  assert.equal(f.qr[0].expiresIn, 600);
  assert.equal(f.qr[0].expiresAt, 1_700_000_600_000);
});

test('explicit empty source is preserved for platform-side default handling', async () => {
  const f = fixture();
  await registerApp({ ...f.options, source: '' }, f.deps);
  assert.deepEqual(f.calls[0].body, { source: '' });
});

test('robot name is sent as a JSON string in settings, trimmed', async () => {
  const f = fixture();
  await registerApp({ ...f.options, robotName: '  灵跃  ' }, f.deps);
  assert.deepEqual(f.calls[1].body, { nonce: PRIVATE, mode: 'STREAM', settings: '{"defaultRobotName":"灵跃"}' });
  assert.equal(typeof f.calls[1].body.settings, 'string');
});

test('robot name round-trips through the settings JSON string', async () => {
  const name = '灵跃"\\\n\t😀 <b>&';
  const f = fixture();
  await registerApp({ ...f.options, robotName: name }, f.deps);
  assert.deepEqual(JSON.parse(f.calls[1].body.settings), { defaultRobotName: name });
});

test('no settings key is sent when the robot name is omitted or blank', async () => {
  for (const robotName of [undefined, '', '   \n']) {
    const f = fixture();
    await registerApp({ ...f.options, ...(robotName === undefined ? {} : { robotName }) }, f.deps);
    assert.deepEqual(f.calls[1].body, { nonce: PRIVATE, mode: 'STREAM' });
  }
});

test('robot name length is checked in UTF-16 code units before any request', async () => {
  for (const robotName of ['a'.repeat(64), '😀'.repeat(32), `  ${'a'.repeat(64)}  `]) {
    const f = fixture();
    await registerApp({ ...f.options, robotName }, f.deps);
    assert.equal(JSON.parse(f.calls[1].body.settings).defaultRobotName, robotName.trim());
  }
  for (const robotName of ['a'.repeat(65), '😀'.repeat(33), `  ${'a'.repeat(65)}  `, 'a😀'.repeat(33)]) {
    const f = fixture();
    await assert.rejects(registerApp({ ...f.options, robotName }, f.deps), errorCode('INVALID_OPTIONS', 'validate'));
    assert.equal(f.calls.length, 0);
  }
});

test('robot_name is returned as the effective name on SUCCESS', async () => {
  const f = fixture({ results: [{ ...SUCCESS, robot_name: '已生效机器人名称' }] });
  const result = await registerApp({ ...f.options, robotName: '预填名称' }, f.deps);
  // The pre-filled name and the effective name are different things.
  assert.equal(result.robotName, '已生效机器人名称');
  assert.equal(result.toJSON().robotName, '已生效机器人名称');
  assert.ok(!JSON.stringify(result).includes(PRIVATE));
});

for (const robot_name of [undefined, null, '', '   ']) {
  test(`absent or blank robot_name leaves robotName unset: ${JSON.stringify(robot_name)}`, async () => {
    const f = fixture({ results: [{ ...SUCCESS, robot_name }] });
    const result = await registerApp(f.options, f.deps);
    assert.equal('robotName' in result, false);
    assert.equal('robotName' in result.toJSON(), false);
  });
}

for (const robot_name of [123, true, {}, []]) {
  test(`non-string robot_name is a protocol error: ${JSON.stringify(robot_name)}`, async () => {
    const f = fixture({ results: [{ ...SUCCESS, robot_name }] });
    await assert.rejects(registerApp(f.options, f.deps), errorCode('PROTOCOL_ERROR', 'poll'));
    assert.equal(f.statuses.length, 0);
  });
}

test('robot_name on a non-SUCCESS poll is ignored and never exposed', async () => {
  const f = fixture({ results: [{ errcode: 0, status: 'WAITING', robot_name: '不应泄露的名称' }, SUCCESS] });
  const result = await registerApp(f.options, f.deps);
  assert.equal('robotName' in result, false);
  assert.deepEqual(f.statuses.map(s => s.status), ['WAITING', 'SUCCESS']);
  assert.equal(JSON.stringify(f.statuses).includes('不应泄露的名称'), false);
});

test('credentials carry the device code, redacted by default', async () => {
  const f = fixture();
  const result = await registerApp(f.options, f.deps);
  assert.equal(result.deviceCode, PRIVATE);
  assert.equal(result.toJSON().deviceCode, '[REDACTED]');
  assert.ok(!JSON.stringify(result).includes(PRIVATE));
  assert.ok(!inspect(result).includes(PRIVATE));
});

test('welcome message is sent as a trimmed top-level begin field, never inside settings', async () => {
  const f = fixture();
  await registerApp({ ...f.options, welcomeMessage: '  你好，我是机器人  ' }, f.deps);
  assert.deepEqual(f.calls[1].body, { nonce: PRIVATE, mode: 'STREAM', welcome_message: '你好，我是机器人' });
});

test('welcome message and robot name are independent', async () => {
  const f = fixture();
  await registerApp({ ...f.options, robotName: '灵跃', welcomeMessage: '你好' }, f.deps);
  assert.deepEqual(f.calls[1].body, {
    nonce: PRIVATE, mode: 'STREAM', settings: '{"defaultRobotName":"灵跃"}', welcome_message: '你好',
  });
});

test('welcome message round-trips through JSON', async () => {
  const text = '你好"\\\n\t😀 <b>&';
  const f = fixture();
  await registerApp({ ...f.options, welcomeMessage: text }, f.deps);
  assert.equal(f.calls[1].body.welcome_message, text);
});

test('welcome message length is checked in code points before any request', async () => {
  for (const welcomeMessage of ['a'.repeat(499), '😀'.repeat(499), `  ${'a'.repeat(499)}  `]) {
    const f = fixture();
    await registerApp({ ...f.options, welcomeMessage }, f.deps);
    assert.equal(f.calls[1].body.welcome_message, welcomeMessage.trim());
  }
  for (const welcomeMessage of ['a'.repeat(500), '😀'.repeat(500), `  ${'a'.repeat(500)}  `]) {
    const f = fixture();
    await assert.rejects(registerApp({ ...f.options, welcomeMessage }, f.deps), errorCode('INVALID_OPTIONS', 'validate'));
    assert.equal(f.calls.length, 0);
  }
});

test('no welcome_message is sent when it is omitted or blank', async () => {
  for (const welcomeMessage of [undefined, '', '   \n']) {
    const f = fixture();
    await registerApp({ ...f.options, ...(welcomeMessage === undefined ? {} : { welcomeMessage }) }, f.deps);
    assert.equal('welcome_message' in f.calls[1].body, false);
  }
});

test('a rejected welcome message is an API error at begin and is not retried', async () => {
  const f = fixture({ begun: { errcode: -1, errmsg: PRIVATE } });
  await assert.rejects(registerApp({ ...f.options, welcomeMessage: '你好' }, f.deps), error => {
    errorCode('API_ERROR', 'begin')(error);
    assert.equal(error.serverCode, -1);
    return true;
  });
  assert.equal(f.calls.filter(c => c.stage === 'begin').length, 1);
});

function fetchFixture(respond, hook) {
  let clock = 0;
  const calls = [];
  const deps = {
    now: () => clock,
    transport: async request => {
      calls.push({ ...request, at: clock });
      if (hook) await hook(request, { advance: ms => { clock += ms; } });
      return respond(request);
    },
  };
  return { deps, calls };
}

const ok = data => ({ status: 200, data });

test('fetchRobotName sends exactly one poll with the device code', async () => {
  const f = fetchFixture(() => ok({ ...SUCCESS, robot_name: '改名后的名称' }));
  assert.equal(await fetchRobotName(PRIVATE, {}, f.deps), '改名后的名称');
  assert.deepEqual(f.calls.map(c => c.path), ['/app/registration/poll']);
  assert.deepEqual(f.calls[0].body, { device_code: PRIVATE });
});

test('fetchRobotName returns only the name and discards credentials sent again', async () => {
  const f = fetchFixture(() => ok({ ...SUCCESS, robot_name: '当前名称' }));
  const name = await fetchRobotName(PRIVATE, {}, f.deps);
  assert.strictEqual(name, '当前名称');
  assert.equal(typeof name, 'string');
});

test('fetchRobotName resolves undefined when the server returns no usable name', async () => {
  for (const robot_name of [undefined, null, '', '   ']) {
    const f = fetchFixture(() => ok({ ...SUCCESS, robot_name }));
    assert.equal(await fetchRobotName(PRIVATE, {}, f.deps), undefined);
  }
});

test('fetchRobotName rejects a malformed robot_name', async () => {
  for (const robot_name of [123, true, {}, []]) {
    const f = fetchFixture(() => ok({ ...SUCCESS, robot_name }));
    await assert.rejects(fetchRobotName(PRIVATE, {}, f.deps), errorCode('PROTOCOL_ERROR', 'poll'));
  }
});

test('fetchRobotName reports an ended session for FAIL and EXPIRED', async () => {
  for (const status of ['FAIL', 'EXPIRED']) {
    const f = fetchFixture(() => ok({ errcode: 0, status, fail_reason: `${PRIVATE} expired` }));
    await assert.rejects(fetchRobotName(PRIVATE, {}, f.deps), errorCode('SESSION_EXPIRED', 'poll'));
  }
});

test('fetchRobotName treats any other state as a protocol error', async () => {
  for (const status of ['WAITING', 'SCANNED', 'APPROVING', 'NEW_STATUS']) {
    const f = fetchFixture(() => ok({ errcode: 0, status, robot_name: '不应返回的名称' }));
    await assert.rejects(fetchRobotName(PRIVATE, {}, f.deps), errorCode('PROTOCOL_ERROR', 'poll'));
  }
});

test('fetchRobotName validates its options without any request', async () => {
  const cases = [[undefined, {}], ['', {}], ['   ', {}], [PRIVATE, { timeoutMs: 1 }], [PRIVATE, { requestTimeoutMs: 0 }], [PRIVATE, { signal: {} }]];
  for (const [deviceCode, options] of cases) {
    const f = fetchFixture(() => ok(SUCCESS));
    await assert.rejects(fetchRobotName(deviceCode, options, f.deps), errorCode('INVALID_OPTIONS', 'validate'));
    assert.equal(f.calls.length, 0);
  }
});

test('fetchRobotName makes no request when already cancelled', async () => {
  const f = fetchFixture(() => ok(SUCCESS));
  const controller = new AbortController();
  controller.abort(PRIVATE);
  await assert.rejects(fetchRobotName(PRIVATE, { signal: controller.signal }, f.deps), errorCode('ABORTED', 'poll'));
  assert.equal(f.calls.length, 0);
});

test('fetchRobotName maps transport failures and timeouts without retrying', async () => {
  const cases = [
    [() => { throw new Error(PRIVATE); }, 'TRANSPORT_ERROR'],
    [() => new Promise(() => {}), 'REQUEST_TIMEOUT'],
  ];
  for (const [hook, code] of cases) {
    const f = fetchFixture(() => ok(SUCCESS), hook);
    await assert.rejects(fetchRobotName(PRIVATE, { requestTimeoutMs: 5 }, f.deps), errorCode(code, 'poll'));
    assert.equal(f.calls.length, 1);
  }
});

test('fetchRobotName surfaces HTTP, API and protocol errors like the poll stage', async () => {
  for (const [response, code] of [
    [{ status: 500, data: PRIVATE }, 'HTTP_ERROR'],
    [{ status: 200, data: { errcode: -1, errmsg: PRIVATE } }, 'API_ERROR'],
    [{ status: 200, data: PRIVATE }, 'PROTOCOL_ERROR'],
  ]) {
    const f = fetchFixture(() => response);
    await assert.rejects(fetchRobotName(PRIVATE, {}, f.deps), errorCode(code, 'poll'));
  }
});

test('scope grant link uses only clientId and optional source, with correct encoding', () => {
  assert.equal(buildScopeGrantLink('  ding-app  '), 'https://open-dev.dingtalk.com/page/scope?clientId=ding-app');
  assert.equal(buildScopeGrantLink('ding-app', ''), 'https://open-dev.dingtalk.com/page/scope?clientId=ding-app&source=');
  const link = buildScopeGrantLink('应用 & # ? = 😀', '千问 办公');
  const parsed = new URL(link);
  assert.equal(parsed.origin + parsed.pathname, 'https://open-dev.dingtalk.com/page/scope');
  assert.equal(parsed.searchParams.get('clientId'), '应用 & # ? = 😀');
  assert.equal(parsed.searchParams.get('source'), '千问 办公');
  assert.equal([...parsed.searchParams.keys()].join(','), 'clientId,source');
});

test('invalid scope grant inputs fail without requests', async () => {
  const f = fixture();
  for (const [clientId, source] of [['', undefined], ['  ', undefined], [null, undefined], [123, undefined], ['ding-app', null], ['ding-app', 123]]) {
    assert.throws(() => buildScopeGrantLink(clientId, source), errorCode('INVALID_OPTIONS', 'validate'));
  }
  await assert.rejects(registerApp({ ...f.options, onScopeGrantReady: async () => {} }, f.deps), errorCode('INVALID_OPTIONS', 'validate'));
  assert.equal(f.calls.length, 0);
});

test('scope grant callback runs once after SUCCESS and preserves source attribution', async () => {
  const f = fixture();
  const grants = [];
  const result = await registerApp({ ...f.options, source: 'OPEN_CLAW', onScopeGrantReady: info => grants.push(info) }, f.deps);
  assert.equal(result.clientId, 'test-app');
  assert.deepEqual(grants, [{
    clientId: 'test-app', source: 'OPEN_CLAW',
    url: 'https://open-dev.dingtalk.com/page/scope?clientId=test-app&source=OPEN_CLAW',
  }]);
  assert.equal(Object.hasOwn(grants[0], 'clientSecret'), false);
  assert.equal(Object.hasOwn(grants[0], 'deviceCode'), false);
  assert.equal(Object.isFrozen(grants[0]), true);
});

test('scope grant callback does not fire before SUCCESS or on a blank source', async () => {
  for (const [source, expected] of [[undefined, 0], ['', 0], ['   ', 0], ['OPEN_CLAW', 1]]) {
    const f = fixture();
    let calls = 0;
    await registerApp({ ...f.options, source, onScopeGrantReady: () => { calls += 1; } }, f.deps);
    assert.equal(calls, expected);
  }
  const f = fixture({ results: [{ errcode: 0, status: 'WAITING' }, { errcode: 0, status: 'FAIL' }] });
  await assert.rejects(registerApp({ ...f.options, source: 'OPEN_CLAW', onScopeGrantReady: () => assert.fail('no grant on FAIL') }, f.deps), errorCode('REGISTRATION_FAILED', 'poll'));
});

test('scope grant callback failures are sanitized and stop the result', async () => {
  const f = fixture();
  await assert.rejects(registerApp({
    ...f.options, source: 'OPEN_CLAW', onScopeGrantReady() { throw new Error(PRIVATE); },
  }, f.deps), errorCode('CALLBACK_ERROR', 'callback'));
});

test('unknown custom error code and stage cannot leak into diagnostics', () => {
  const error = new RegistrationError(PRIVATE, PRIVATE, { cause: PRIVATE });
  assert.equal(error.code, 'TRANSPORT_ERROR');
  assert.equal(error.stage, 'validate');
  assert.ok(!inspect(error).includes(PRIVATE));
  assert.ok(!JSON.stringify(error).includes(PRIVATE));
});
