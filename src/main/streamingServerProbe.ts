import type { StreamingServerStatus } from '../shared/types';

const DEFAULT_STREAMING_SERVER_URL = 'http://127.0.0.1:11470';

export async function probeStreamingServer(
  baseUrl = DEFAULT_STREAMING_SERVER_URL,
  timeoutMs = 1500,
): Promise<StreamingServerStatus> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const checkedAt = Date.now();

  try {
    const response = await fetch(`${baseUrl}/stats.json`, {
      method: 'GET',
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => {});
    return {
      online: response.ok,
      url: baseUrl,
      checkedAt,
      error: response.ok ? undefined : `HTTP ${response.status}`,
    };
  } catch (err) {
    return {
      online: false,
      url: baseUrl,
      checkedAt,
      error: err instanceof Error ? err.message : 'Unreachable',
    };
  } finally {
    clearTimeout(timer);
  }
}
