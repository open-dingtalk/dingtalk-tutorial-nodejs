const MESSAGES = Object.freeze({
  INVALID_OPTIONS: 'Invalid registration options.',
  ABORTED: 'Local registration waiting was cancelled; server-side work is not cancelled.',
  TIMEOUT: 'Local registration deadline expired; server-side work may continue.',
  REQUEST_TIMEOUT: 'The poll request timed out; do not restart registration automatically.',
  INIT_OUTCOME_UNKNOWN: 'Initialization outcome is unknown; do not retry automatically.',
  BEGIN_OUTCOME_UNKNOWN: 'Authorization outcome is unknown; do not replay the nonce or recreate automatically.',
  TRANSPORT_ERROR: 'The poll request failed; do not restart registration automatically.',
  HTTP_ERROR: 'Registration endpoint returned an unsuccessful HTTP status.',
  API_ERROR: 'Registration endpoint returned a business error.',
  PROTOCOL_ERROR: 'Registration response does not match the expected protocol.',
  CALLBACK_ERROR: 'A registration callback failed; server-side work may continue.',
  REGISTRATION_FAILED: 'Registration failed. Check the authorization page for details.',
  SESSION_EXPIRED: 'Registration session expired; existing server-side work may continue.',
});

export class RegistrationError extends Error {
  constructor(code, stage, metadata = {}) {
    const safeCode = Object.hasOwn(MESSAGES, code) ? code : 'TRANSPORT_ERROR';
    super(MESSAGES[safeCode]);
    this.name = 'RegistrationError';
    this.code = safeCode;
    this.stage = ['validate', 'init', 'begin', 'poll', 'callback'].includes(stage) ? stage : 'validate';
    if (Number.isInteger(metadata.httpStatus)) this.httpStatus = metadata.httpStatus;
    if (typeof metadata.serverCode === 'number' && Number.isFinite(metadata.serverCode)) {
      this.serverCode = metadata.serverCode;
    }
    // Intentionally do not retain raw errors, requests, response bodies or causes.
  }
}
