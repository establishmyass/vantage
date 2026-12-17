/** The one error type the agent loop sees. `retryable` is the only thing it decides on. */
export class ProviderError extends Error {
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  /** The account is used up, so another model can still do the work. */
  readonly quota: boolean;

  constructor(message: string, retryable: boolean, retryAfterMs?: number, quota = false) {
    super(message);
    this.name = 'ProviderError';
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
    this.quota = quota;
  }
}

/** Out of quota: waiting a few seconds will not help, and switching accounts silently would change who pays. */
export const OUT_OF_QUOTA = new Set(['insufficient_quota', 'subscription_sharing_usage_limit_exceeded']);

/** Both SDKs throw errors with `status` and `headers`; `status` is undefined when the connection itself failed. */
export function toProviderError(error: unknown): Error {
  if (!(error instanceof Error) || error instanceof ProviderError) return error as Error;
  // Node's own network failures, which the OpenAI SDK lets through when a connection drops in the middle of a reply.
  if (error instanceof TypeError && error.cause instanceof Error && 'code' in error.cause) {
    return new ProviderError(`Lost the connection to the model (${error.cause.code}).`, true);
  }
  if (!('status' in error)) return error;
  const { status, code, headers } = error as { status?: number; code?: string | null; headers?: Headers };
  const transient = status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
  const seconds = Number(headers?.get?.('retry-after') ?? NaN);
  return new ProviderError(
    error.message,
    transient && !OUT_OF_QUOTA.has(code ?? ''),
    Number.isFinite(seconds) ? seconds * 1000 : undefined,
    OUT_OF_QUOTA.has(code ?? ''),
  );
}
