import { RegistrationError } from './errors.js';

const ORIGIN = 'https://oapi.dingtalk.com';
const MAX_RESPONSE_BYTES = 1024 * 1024;

// A separate factory is an offline testing seam, not an alternate production URL.
export function createHttpTransport(fetchImpl = globalThis.fetch) {
  return async function request({ path, body, signal, stage }) {
    const response = await fetchImpl(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new RegistrationError('HTTP_ERROR', stage, { httpStatus: response.status });
    }
    const reader = response.body?.getReader();
    if (!reader) throw new RegistrationError('PROTOCOL_ERROR', stage);
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new RegistrationError('PROTOCOL_ERROR', stage);
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let data;
    try {
      data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new RegistrationError('PROTOCOL_ERROR', stage);
    }
    return { status: response.status, data };
  };
}

export const httpTransport = createHttpTransport();
