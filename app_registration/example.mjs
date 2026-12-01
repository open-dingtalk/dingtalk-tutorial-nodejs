import { registerApp, fetchRobotName, buildScopeGrantLink, RegistrationError } from './src/register-app.js';

const USAGE = [
  'Usage: node example.mjs --mock | --run [--robot-name <name>] [--welcome-message <text>]',
  '  --mock             offline demo: no network request and no real application',
  '  --run              starts a real registration flow, which may create/connect an app',
  '  --robot-name       pre-fills the robot name on the authorization page (trimmed, at most 64 UTF-16 code units)',
  '  --welcome-message  custom greeting the new robot sends to the creator (trimmed, fewer than 500 code points)',
].join('\n');

function parseArgs(argv) {
  let mode;
  const values = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const flag = ['--robot-name', '--welcome-message'].find(name => arg === name || arg.startsWith(`${name}=`));
    if (arg === '--mock' || arg === '--run') {
      if (mode) return null;
      mode = arg;
    } else if (flag) {
      const key = flag.slice(2);
      const value = arg === flag ? argv[i + 1] : arg.slice(flag.length + 1);
      if (values[key] !== undefined || value === undefined) return null;
      values[key] = value;
      if (arg === flag) i += 1;
    } else {
      return null;
    }
  }
  return mode ? { mock: mode === '--mock', ...values } : null;
}

const argv = process.argv.slice(2);
const parsed = parseArgs(argv);
if (!parsed) {
  console.log(USAGE);
  process.exitCode = argv.length === 0 ? 0 : 2;
} else {
  const { mock, 'robot-name': robotName, 'welcome-message': welcomeMessage } = parsed;
  const controller = new AbortController();
  const onInterrupt = () => controller.abort();
  process.once('SIGINT', onInterrupt);
  const options = {
    mode: 'STREAM',
    ...(robotName === undefined ? {} : { robotName }),
    ...(welcomeMessage === undefined ? {} : { welcomeMessage }),
    signal: controller.signal,
    timeoutMs: 10 * 60 * 1000,
    onQRCodeReady(info) {
      console.log(mock ? '[MOCK] No network request; this link is not a real authorization page:' : 'Open this verification link privately; do not forward or upload it:');
      console.log(info.url);
      console.log(`Effective local verification window: ${info.expiresIn} seconds (capped at 10 minutes). The server link may remain valid longer.`);
    },
    onStatusChange(info) { console.log(`Status: ${info.status}`); },
  };
  if (!mock && welcomeMessage?.trim()) {
    console.log('The platform will send your welcome message to the creator from the new robot after the application is published.');
  }
  let dependencies;
  if (mock) {
    let clock = 0;
    let prefilledName = 'MOCK 机器人';
    const statuses = ['WAITING', 'SCANNED', 'SUCCESS'];
    dependencies = {
      now: () => clock,
      wait: async ms => { clock += ms; },
      transport: async ({ stage, body }) => {
        // The name and the greeting are not sensitive, and in mock mode neither
        // is anything else, so the wire form can be shown.
        if (stage === 'begin') {
          if (body.settings !== undefined) {
            console.log(`[MOCK] begin 请求体的 settings（JSON 字符串）: ${body.settings}`);
            prefilledName = JSON.parse(body.settings).defaultRobotName;
          }
          if (body.welcome_message !== undefined) console.log(`[MOCK] begin 请求体的 welcome_message（顶层字段）: ${body.welcome_message}`);
        }
        return {
          status: 200,
          data: stage === 'init' ? { errcode: 0, nonce: 'mock-nonce', expires_in: 300 }
            : stage === 'begin' ? {
              errcode: 0, device_code: 'mock-device-code', user_code: 'MOCK-ONLY',
              verification_uri: 'https://example.invalid/verify',
              verification_uri_complete: 'https://example.invalid/verify?user_code=MOCK-ONLY',
              expires_in: 7200, interval: 2,
            } : statuses.length > 0 ? {
              errcode: 0, status: statuses.shift(), client_id: 'mock-app',
              client_secret: 'mock-secret-not-a-real-credential', mode: 'STREAM',
              // Mirrors the server: robot_name is the effective name, not the pre-filled one.
              robot_name: prefilledName,
            } : {
              // The extra poll made after registration, as the real server
              // answers a completed session: current name plus credentials.
              errcode: 0, status: 'SUCCESS', client_id: 'mock-app',
              client_secret: 'mock-secret-not-a-real-credential', mode: 'STREAM',
              robot_name: `${prefilledName}（已改名）`,
            },
        };
      },
    };
  }
  try {
    const credentials = await registerApp(options, dependencies);
    // Hand credentials.clientId / clientSecret to your application's secure
    // storage or client here. Do NOT log them, serialize credentials with
    // object spread, or commit them. credentials.deviceCode is a session
    // secret too: never print it.
    if (credentials.robotName !== undefined) {
      console.log(mock
        ? `[MOCK] 机器人名称（模拟数据，非服务端返回）: ${credentials.robotName}`
        : `机器人名称（服务端返回的生效名称）: ${credentials.robotName}`);
    } else {
      console.log('服务端未返回机器人名称（robot_name 为可选字段）。');
    }
    if (mock) {
      // After registration the name can change (the user may rename the robot).
      // One read-only poll with the device code returns the current name while
      // the session is valid; in --run mode call it the same way when needed.
      const current = await fetchRobotName(credentials.deviceCode, { signal: controller.signal }, dependencies);
      console.log(current === undefined
        ? '[MOCK] 注册后再次 poll：服务端未返回机器人名称（模拟）。'
        : `[MOCK] 注册后再次 poll 查询到的当前名称（模拟数据，非服务端返回）: ${current}`);
    }
    const grantLink = buildScopeGrantLink(credentials.clientId, 'OPEN_CLAW');
    console.log(`${mock ? '[MOCK] ' : ''}权限补充引导链接（未打开、未授权；仅企业内部应用，需登录所属组织并有应用管理权限）: ${grantLink}`);
    console.log(mock ? '[MOCK] Registration simulation completed.' : 'Registration completed. No credentials were saved and no message connection was started.');
  } catch (error) {
    if (error instanceof RegistrationError) console.error(`${error.code} (${error.stage}): ${error.message}`);
    else console.error('Unexpected local error. Raw details were suppressed.');
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', onInterrupt);
  }
}
