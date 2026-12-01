export type RegistrationStatus = 'WAITING' | 'SCANNED' | 'CREATING' | 'SELECTING' | 'PUBLISHING' | 'APPROVING' | 'SUCCESS' | 'FAIL' | 'EXPIRED';
export type ModeOptions = { mode?: 'STREAM'; outgoingUrl?: never } | { mode: 'HTTPS'; outgoingUrl: string };
export interface QRCodeInfo {
  url: string;
  verificationUri: string;
  userCode: string;
  expiresIn: number;
  expiresAt: number;
}
export interface StatusInfo { status: RegistrationStatus; interval: number; remainingSeconds: number }
export type RegisterAppOptions = ModeOptions & {
  source?: string;
  /** Pre-filled robot name on the authorization page: trimmed, at most 64 UTF-16 code units. Blank omits `settings`. */
  robotName?: string;
  /**
   * Custom welcome message the new robot sends to the creator after the
   * application is published: trimmed, fewer than 500 Unicode code points.
   * Blank omits the field and the platform uses its default text.
   */
  welcomeMessage?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  requestTimeoutMs?: number;
  onQRCodeReady: (info: Readonly<QRCodeInfo>) => void;
  onStatusChange?: (info: Readonly<StatusInfo>) => void;
  /** Called only after SUCCESS; presents a scope-grant link, never grants it. */
  onScopeGrantReady?: (info: Readonly<ScopeGrantInfo>) => void;
};
export declare class RegistrationError extends Error {
  code: string;
  stage: string;
  httpStatus?: number;
  serverCode?: number;
}
export declare class RegistrationCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
  /**
   * Registration session handle, valid for the device TTL returned by begin.
   * Sensitive: polling with it returns the current robot name (and, today, the
   * credentials again). Redacted by default in JSON and inspect output.
   */
  readonly deviceCode: string;
  readonly agentId?: string;
  readonly robotCode?: string;
  readonly unifiedAppId?: string;
  /** staffId of the user who completed the authorization; optional. */
  readonly userId?: string;
  /** corpId of the organization that owns the application; optional. */
  readonly corpId?: string;
  /** Published, effective robot name returned by the server on SUCCESS; absent when the server did not return one. */
  readonly robotName?: string;
  readonly mode: 'STREAM' | 'HTTPS';
  toJSON(): Record<string, unknown>;
}
export interface ScopeGrantInfo {
  clientId: string;
  source: string;
  url: string;
}
export declare function buildScopeGrantLink(clientId: string, source?: string): string;
export interface FetchRobotNameOptions {
  signal?: AbortSignal;
  requestTimeoutMs?: number;
}
export interface TestDependencies {
  now?: () => number;
  wallNow?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  transport?: (request: { path: string; body: Record<string, unknown>; signal: AbortSignal; stage: string }) => Promise<{ status: number; data: unknown }>;
}
export declare function registerApp(options: RegisterAppOptions, testDependencies?: TestDependencies): Promise<RegistrationCredentials>;
/**
 * One read-only poll with the device code of a completed registration.
 * Resolves to the current published robot name, or undefined when the server
 * did not return one. Rejects with SESSION_EXPIRED once the session is over.
 */
export declare function fetchRobotName(
  deviceCode: string,
  options?: FetchRobotNameOptions,
  testDependencies?: TestDependencies,
): Promise<string | undefined>;
