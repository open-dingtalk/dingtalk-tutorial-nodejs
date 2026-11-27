import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The example is only ever started in --mock mode here: no network, no real app.
const example = fileURLToPath(new URL('../example.mjs', import.meta.url));

function run(args) {
  const result = spawnSync(process.execPath, [example, ...args], { encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('no arguments prints usage without starting a flow', () => {
  const result = run([]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Usage: node example\.mjs/);
});

test('invalid arguments exit with 2 and do not start a flow', () => {
  const cases = [
    ['--mock', '--run'], ['--unknown'], ['--run', 'extra'], ['--robot-name'], ['--welcome-message'],
    ['--mock', '--robot-name', 'a', '--robot-name', 'b'], ['--robot-name=a', '--robot-name=b'],
    ['--mock', '--welcome-message', 'a', '--welcome-message', 'b'],
  ];
  for (const args of cases) {
    const result = run(args);
    assert.equal(result.code, 2, args.join(' '));
    assert.match(result.stdout, /Usage: node example\.mjs/);
    assert.equal(result.stdout.includes('No network request'), false);
  }
});

test('mock run with a robot name shows the settings wire form and the returned name', () => {
  for (const args of [['--mock', '--robot-name', ' 灵跃 '], ['--robot-name= 灵跃 ', '--mock']]) {
    const result = run(args);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /settings（JSON 字符串）: \{"defaultRobotName":"灵跃"\}/);
    assert.match(result.stdout, /\[MOCK\] 机器人名称（模拟数据，非服务端返回）: 灵跃/);
    // A simulated name must never be presented as if a server returned it.
    assert.equal(result.stdout.includes('服务端返回的生效名称'), false);
    assert.equal(/mock-secret-not-a-real-credential|mock-device-code|mock-nonce/.test(result.stdout + result.stderr), false);
  }
});

test('mock run without a robot name sends no settings and reports a mock name', () => {
  const result = run(['--mock']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.includes('settings（JSON 字符串）'), false);
  assert.match(result.stdout, /\[MOCK\] 机器人名称（模拟数据，非服务端返回）: MOCK 机器人/);
  assert.equal(result.stdout.includes('服务端返回的生效名称'), false);
  assert.equal(/mock-secret-not-a-real-credential|mock-device-code|mock-nonce/.test(result.stdout + result.stderr), false);
});

test('mock run with a welcome message shows both fields and the post-registration name lookup', () => {
  const result = run(['--mock', '--robot-name', '灵跃', '--welcome-message', ' 你好 ']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /settings（JSON 字符串）: \{"defaultRobotName":"灵跃"\}/);
  assert.match(result.stdout, /welcome_message（顶层字段）: 你好/);
  assert.match(result.stdout, /\[MOCK\] 机器人名称（模拟数据，非服务端返回）: 灵跃/);
  assert.match(result.stdout, /\[MOCK\] 注册后再次 poll 查询到的当前名称（模拟数据，非服务端返回）: 灵跃（已改名）/);
  assert.equal(/mock-secret-not-a-real-credential|mock-device-code|mock-nonce/.test(result.stdout + result.stderr), false);
});

test('an over-long robot name fails before any request', () => {
  const result = run(['--mock', '--robot-name', 'a'.repeat(65)]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /INVALID_OPTIONS \(validate\)/);
  assert.equal(result.stdout.includes('No network request'), false);
});

test('an over-long welcome message fails before any request', () => {
  const result = run(['--mock', '--welcome-message', 'a'.repeat(500)]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /INVALID_OPTIONS \(validate\)/);
  assert.equal(result.stdout.includes('No network request'), false);
});
