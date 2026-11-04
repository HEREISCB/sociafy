import * as https from 'node:https';

/**
 * PiAPI Seedance video-gen client: Seedance 2.5 for quality renders, 2.0 Fast
 * for fast ones (2.5 has no fast tier).
 *
 * Same TLS-hardened path as our OpenAI direct fallback — explicit
 * https.request with TLS 1.2 + http/1.1 + IPv4. PiAPI's edge is Cloudflare
 * so it's already friendly, but the cap is cheap insurance against the
 * Windows-AV / TLS-1.3 class of issues that bit us on OpenAI.
 *
 * API contract (https://piapi.ai/docs/seedance-api/seedance-25, and
 * https://piapi.ai/docs/seedance-api/seedance-2 for the fast tier):
 *   POST https://api.piapi.ai/api/v1/task
 *   GET  https://api.piapi.ai/api/v1/task/{task_id}
 *   Header: `X-API-Key: <key>`
 *
 * The create response wraps the task in `{ code, data, message }`. The
 * status field is title-case (`Pending | Processing | Completed | Failed
 * | Staged`). On Completed, `data.output.video` is the URL.
 */

const HOST = 'api.piapi.ai';

const sharedAgent = new https.Agent({
  keepAlive: true,
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
  ALPNProtocols: ['http/1.1'],
  family: 4,
});

function piapiRequest<T>(opts: {
  method: 'GET' | 'POST';
  path: string;
  apiKey: string;
  body?: unknown;
  timeoutMs?: number;
}): Promise<T> {
  const bodyStr = opts.body ? JSON.stringify(opts.body) : '';
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = {
      'X-API-Key': opts.apiKey,
      'Accept': 'application/json',
      'User-Agent': 'sociafy/1.0',
    };
    if (bodyStr) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }
    const req = https.request(
      {
        hostname: HOST,
        port: 443,
        path: opts.path,
        method: opts.method,
        headers,
        agent: sharedAgent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          if (!res.statusCode || res.statusCode >= 400) {
            reject(new Error(`piapi_${res.statusCode}: ${errorHead(text)}${text.slice(0, 500)}`));
            return;
          }
          try {
            resolve(JSON.parse(text) as T);
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
          }
        });
      },
    );
    req.setTimeout(opts.timeoutMs ?? 30_000, () => req.destroy(new Error('ETIMEDOUT')));
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

/**
 * PiAPI puts the reason (`data.error`) at the END of a ~1.7KB body that echoes
 * the whole request, past the 500 chars we keep. On 3 Nov 2026 that hid
 * "Insufficient credits" behind a month of generic submit failures. Lift it to
 * the front where the logs and isOutOfCredit can see it.
 */
export function errorHead(text: string): string {
  try {
    const e = (JSON.parse(text) as { data?: { error?: { code?: unknown; message?: unknown } } })?.data?.error;
    if (e && (e.code || e.message)) return `[${e.code ?? ''} ${e.message ?? ''}] `;
  } catch {
    // Not JSON (an edge error page): nothing to lift.
  }
  return '';
}

/** PiAPI's code for an account with no credit left. A submit error string, as thrown above. */
export const isOutOfCredit = (msg: string) => /\[10002\b|insufficient credits/i.test(msg);

// ponytail: per-instance cache, so each warm instance asks PiAPI at most once a
// minute. Move it to the DB if instances multiply enough for that to matter.
const CREDIT_TTL_MS = 60_000;
let creditCheck: { at: number; ok: boolean } | null = null;

/**
 * False only when PiAPI positively says the account has no credit left. Any
 * failure to find out answers true, so a flaky account endpoint can never take
 * Motion down on its own. The submit itself is still the authority.
 */
export async function piapiHasCredit(apiKey = process.env.PIAPI_API_KEY): Promise<boolean> {
  if (!apiKey) return true; // providerPreflight owns the missing-key answer.
  if (creditCheck && Date.now() - creditCheck.at < CREDIT_TTL_MS) return creditCheck.ok;
  try {
    const res = await piapiRequest<{ data?: { credit_pack_info?: { available_credits?: unknown } } }>({
      method: 'GET',
      path: '/account/info',
      apiKey,
      timeoutMs: 4_000,
    });
    const left = res?.data?.credit_pack_info?.available_credits;
    creditCheck = { at: Date.now(), ok: typeof left !== 'number' || left > 0 };
  } catch (e) {
    console.warn('[piapi] credit check failed, assuming credit:', e instanceof Error ? e.message : e);
    return true;
  }
  return creditCheck.ok;
}

/** A submit came back out-of-credit: stop sending Motion there for a while. */
export function markOutOfCredit() {
  creditCheck = { at: Date.now(), ok: false };
}

/** Tests only. */
export function resetCreditCheck() {
  creditCheck = null;
}

export type SeedanceMode = 'text_to_video' | 'first_last_frames' | 'omni_reference';
export type SeedanceQuality = '480p' | '720p' | '1080p';
export type SeedanceAspect = '21:9' | '16:9' | '4:3' | '1:1' | '3:4' | '9:16' | 'auto';

export type CreateSeedanceTaskArgs = {
  prompt: string;
  mode: SeedanceMode;
  durationSec: number;
  aspect: SeedanceAspect;
  resolution: SeedanceQuality;
  /** First (and optional last) frame for first_last_frames, or reference set for omni_reference. */
  imageUrls?: string[];
  videoUrls?: string[];
  audioUrls?: string[];
  /** "seedance-2.5" (quality) or "seedance-2-fast" (fast). Default quality.
   *  Fast has no 1080p and stops at 15 s (2.5 goes to 30), so those fast
   *  requests render on quality — priced as quality already (priceForVideo). */
  fast?: boolean;
  /**
   * Opt-in push notification (https://piapi.ai/docs/unified-webhook). PiAPI
   * POSTs `{ timestamp, data: { task_id, status, output, error } }` to
   * `endpoint` on `completed` / `failed` and echoes `secret` back verbatim in
   * the `x-webhook-secret` header — so it's a shared bearer token, NOT an HMAC
   * over the body. Keep it high-entropy and compare in constant time.
   *
   * Optional so the first-party path (which polls) is byte-identical to before.
   */
  webhookConfig?: { endpoint: string; secret: string };
};

type PiapiCreateResponse = {
  code: number;
  data: { task_id: string; status: string };
  message: string;
};

/** Seedance 2.0 Fast renders 4-15 s; 2.5 renders 4-30 s (piapi.ai/docs/seedance-api). */
export const SEEDANCE_FAST_MAX_SEC = 15;

export const seedanceTaskType = (fast: boolean | undefined, resolution: SeedanceQuality, durationSec = 0) =>
  fast && resolution !== '1080p' && durationSec <= SEEDANCE_FAST_MAX_SEC ? 'seedance-2-fast' : 'seedance-2.5';

export async function createSeedanceTask(args: CreateSeedanceTaskArgs & { apiKey: string }): Promise<string> {
  const body = {
    model: 'seedance',
    task_type: seedanceTaskType(args.fast, args.resolution, args.durationSec),
    input: {
      prompt: args.prompt,
      mode: args.mode,
      duration: args.durationSec,
      aspect_ratio: args.aspect,
      resolution: args.resolution,
      ...(args.imageUrls && args.imageUrls.length ? { image_urls: args.imageUrls } : {}),
      ...(args.videoUrls && args.videoUrls.length ? { video_urls: args.videoUrls } : {}),
      ...(args.audioUrls && args.audioUrls.length ? { audio_urls: args.audioUrls } : {}),
    },
    // `config` is a sibling of `input`, not nested inside it.
    ...(args.webhookConfig ? { config: { webhook_config: args.webhookConfig } } : {}),
  };
  const res = await piapiRequest<PiapiCreateResponse>({
    method: 'POST',
    path: '/api/v1/task',
    apiKey: args.apiKey,
    body,
    timeoutMs: 30_000,
  });
  if (!res?.data?.task_id) {
    throw new Error(`piapi_no_task_id: ${JSON.stringify(res).slice(0, 400)}`);
  }
  return res.data.task_id;
}

export type SeedanceTaskStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'staged';

export type GetSeedanceTaskResult = {
  status: SeedanceTaskStatus;
  videoUrl?: string;
  error?: string;
};

type PiapiGetResponse = {
  code: number;
  data: {
    task_id: string;
    status: string;
    output?: { video?: string };
    error?: { message?: string; code?: string | number };
  };
  message: string;
};

export async function getSeedanceTask(args: { taskId: string; apiKey: string }): Promise<GetSeedanceTaskResult> {
  const res = await piapiRequest<PiapiGetResponse>({
    method: 'GET',
    path: `/api/v1/task/${encodeURIComponent(args.taskId)}`,
    apiKey: args.apiKey,
    timeoutMs: 15_000,
  });
  const raw = (res?.data?.status ?? '').toLowerCase() as SeedanceTaskStatus;
  const status: SeedanceTaskStatus = ['pending', 'processing', 'completed', 'failed', 'staged'].includes(raw)
    ? raw
    : 'pending';
  return {
    status,
    videoUrl: res?.data?.output?.video,
    error: res?.data?.error?.message,
  };
}
