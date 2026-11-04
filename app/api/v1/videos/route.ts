import { NextRequest } from 'next/server';
import { z } from 'zod';
import { withApiKey } from '../../../../lib/api-key';
import { rateLimit } from '../../../../lib/rate-limit';
import { InsufficientCreditsError } from '../../../../lib/credits/ledger';
import { priceForVideo } from '../../../../lib/credits/pricing';
import {
  API_DEFAULT_VIDEO_MODEL,
  VIDEO_MODEL_IDS,
  VIDEO_MODELS,
  validateAgainstModel,
} from '../../../../lib/ai/models';
import { CinemaAttachmentTooLarge, CINEMA_MAX_ATTACHMENT_B64, encodeCinemaFrames } from '../../../../lib/ai/cue';
import {
  apiError,
  fetchReferenceImages,
  motionRoute,
  providerPreflight,
  publicVideoError,
  readIdempotencyKey,
  REFERENCE_LIMITS,
  rehostReferences,
  SubmitFailure,
  submitVideo,
  webhookConfigFor,
} from '../shared';

export const runtime = 'nodejs';
// Submit only — we never hold the request open for the 30-120s generation. The
// ceiling is nonetheless the same 300 as /images, because a non-text submit
// fetches the caller's stills first: up to REFERENCE_LIMITS.totalBudgetMs (45s)
// of fetching, then up to 48MB of uploads to our bucket, then the provider's own
// 30s submit timeout — which does not fit in 60. A text submit still answers in
// a second or two; maxDuration is a ceiling, not a delay.
export const maxDuration = 300;

/**
 * POST /api/v1/videos — public metered video generation.
 *
 * `.strict()` on purpose: a public money endpoint should 400 on an unknown
 * field rather than silently ignore it. A caller who typos `quality` and gets a
 * 720p bill they didn't ask for has a legitimate complaint.
 */
const bodySchema = z
  .object({
    prompt: z.string().min(2).max(2_000),
    /** Which of our models renders this. GET /api/v1/models lists them with
     *  their envelopes; each model's own limits are enforced below, so the
     *  ranges here are the union and never the whole story. */
    model: z.enum(VIDEO_MODEL_IDS).default(API_DEFAULT_VIDEO_MODEL),
    duration_sec: z.number().int().min(4).max(30).default(8),
    quality: z.enum(['480p', '720p', '1080p']).default('720p'),
    aspect: z.enum(['9:16', '1:1', '16:9']).default('9:16'),
    /** Trade quality for speed and cost. 1080p has no fast tier. */
    fast: z.boolean().default(false),
    /**
     * Still-image inputs only. Reference *video* stays withheld: it alone
     * carries an input-duration surcharge, derived from a probe that returns
     * null for fragmented MP4 and WebM, so we cannot bill it correctly. Stills
     * have no such surcharge (COSTS.md prices only reference video), so the old
     * blanket refusal was over-broad.
     */
    gen_mode: z.enum(['text', 'reference', 'image-to-video']).default('text'),
    /** Product stills the clip should depict. Fetched and re-hosted by us —
     *  same limits and same fetcher as `reference_images` on /images. */
    reference_images: z.array(z.string()).min(1).max(REFERENCE_LIMITS.maxVideoImages).optional(),
    /** image-to-video anchors: the clip starts here, and ends on `end_frame`
     *  if one is given. */
    start_frame: z.string().optional(),
    end_frame: z.string().optional(),
    /**
     * Take the canvas SHAPE from the supplied frame instead of from `aspect`,
     * so a portrait still is not rendered into a landscape box. Opt-in and
     * explicit: when true it overrides `aspect`, and we would rather the caller
     * say so than have us quietly decide their framing for them.
     *
     * Shape only — `quality` still sets the area, so this does not move the
     * price.
     */
    match_frame_aspect: z.boolean().default(false),
  })
  .strict()
  // Contradictions are rejected, never resolved by precedence: silently
  // preferring one field over another spends the caller's credits on a request
  // they did not make.
  .superRefine((b, ctx) => {
    const reject = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    const i2v = b.gen_mode === 'image-to-video';
    if (b.reference_images && b.gen_mode !== 'reference') reject('reference_images', 'reference_images is only accepted with gen_mode "reference".');
    if (b.start_frame && !i2v) reject('start_frame', 'start_frame is only accepted with gen_mode "image-to-video".');
    if (b.end_frame && !i2v) reject('end_frame', 'end_frame is only accepted with gen_mode "image-to-video".');
    if (b.gen_mode === 'reference' && !b.reference_images) reject('reference_images', 'gen_mode "reference" requires reference_images.');
    if (i2v && !b.start_frame && !b.end_frame) {
      reject('start_frame', 'gen_mode "image-to-video" requires start_frame, end_frame, or both.');
    }
    // A closing frame on its own is a real request — "end here, work out how to
    // arrive" — but only where the backend can express it. Motion takes an
    // ordered [start, end?] list, so its first slot IS the opening frame and
    // there is no way to fill only the second.
    if (i2v && !b.start_frame && b.end_frame && !VIDEO_MODELS[b.model].endFrameAlone) {
      reject('start_frame', `${VIDEO_MODELS[b.model].name} needs a start_frame; only Sociafy Cinema 1 can render from an end_frame alone.`);
    }
    if (b.match_frame_aspect && !i2v) {
      reject('match_frame_aspect', 'match_frame_aspect needs a frame to match. Use gen_mode "image-to-video".');
    }
    if (b.match_frame_aspect && !VIDEO_MODELS[b.model].matchFrameAspect) {
      reject('match_frame_aspect', `${VIDEO_MODELS[b.model].name} cannot take its shape from a frame; set aspect instead.`);
    }
    // Per-model envelope. Rejected, not clamped: a caller who asks Cinema for
    // 1080p and silently receives 720p pays full price for a downgrade they
    // never agreed to, and learns about it from the file.
    const bad = validateAgainstModel(b.model, {
      durationSec: b.duration_sec,
      quality: b.quality,
      aspect: b.aspect,
      genMode: b.gen_mode,
      fast: b.fast,
    });
    if (bad) reject(bad.field, bad.message);
  });

export async function POST(req: NextRequest) {
  return withApiKey(req, async (auth) => {
    const idem = readIdempotencyKey(req, 'videos');
    if (!idem.ok) return idem.response;

    const raw = await req.json().catch(() => null);
    const parsed = bodySchema.safeParse(raw);
    if (!parsed.success) {
      return apiError('invalid_request', 400, 'Request body failed validation.', {
        issues: parsed.error.issues.slice(0, 5).map((i) => ({ field: i.path.join('.'), message: i.message })),
      });
    }
    const body = parsed.data;

    // Motion's backend is a paid account. When it is out of credit, a request
    // that fits Cinema renders there instead of failing, and the response says
    // so in `model`. One that does not fit is refused before any charge.
    if (body.model === 'sociafy-motion-1') {
      const route = await motionRoute({
        durationSec: body.duration_sec,
        quality: body.quality,
        aspect: body.aspect,
        genMode: body.gen_mode,
        fast: body.fast,
      });
      if (route === 'cinema') body.model = 'sociafy-cinema-1';
      if (route === 'unavailable') {
        return apiError(
          'model_unavailable',
          503,
          `${VIDEO_MODELS['sociafy-motion-1'].name} is temporarily unavailable. Nothing was charged. ${VIDEO_MODELS['sociafy-cinema-1'].name} can render this at 480p or 720p without reference_images.`,
        );
      }
    }

    const isCinema = body.model === 'sociafy-cinema-1';

    // Pre-flight the backend this MODEL actually needs. Checked after parsing
    // so the answer names the right dependency: Cinema does not touch the
    // Motion backend, and refusing it for a key Motion needs is a lie.
    const pre = isCinema
      ? providerPreflight({ r2: true, cue: true })
      : providerPreflight({ r2: true, piapi: true });
    if (pre) return pre;

    // Burst guard on top of the spend cap. In-process only (see lib/rate-limit),
    // so it thins bursts per instance; the daily cap is the real ceiling.
    // AFTER validation so a malformed request costs no token — §6 promises a 400
    // costs nothing, and a token is something.
    const rl = rateLimit('agentRun', `v1vid:${auth.apiKeyId}`);
    if (!rl.ok) {
      return apiError(
        'rate_limited',
        429,
        'Too many requests. Retry shortly.',
        { retry_after_sec: rl.retryAfterSec },
        { 'retry-after': String(rl.retryAfterSec) },
      );
    }

    // References are fetched and re-hosted BEFORE the charge: every way a URL can
    // be wrong is the caller's own input, and §6 promises a 400 costs nothing.
    // We hand the provider OUR urls, never the caller's — theirs may be signed,
    // private or short-lived, which would fail opaquely after we had charged.
    let imageUrls: string[] | undefined;
    let frames: { first?: string; last?: string } | undefined;
    if (body.gen_mode !== 'text') {
      // Slots, not positions. Either frame may be absent on Cinema, so carrying
      // the labels through is what stops an end-frame-only request arriving
      // upstream as an opening frame.
      const slots: ('first' | 'last')[] = [];
      if (body.start_frame) slots.push('first');
      if (body.end_frame) slots.push('last');
      const urls = body.gen_mode === 'reference'
        ? body.reference_images!
        : [...(body.start_frame ? [body.start_frame] : []), ...(body.end_frame ? [body.end_frame] : [])];
      const fetched = await fetchReferenceImages(urls);
      if (!fetched.ok) return fetched.response;

      if (isCinema) {
        // Cinema's backend takes the bytes themselves, not a URL, so re-hosting
        // to R2 would buy nothing and bill the customer for storing their own
        // image. Encode here, BEFORE the charge: the size limit is knowable up
        // front, and finding it afterwards is a refund we have to explain.
        try {
          const encoded = encodeCinemaFrames(
            await Promise.all(fetched.files.map(async (f) => Buffer.from(await f.arrayBuffer()))),
          );
          frames = {};
          slots.forEach((slot, i) => { frames![slot] = encoded[i]; });
        } catch (e) {
          if (e instanceof CinemaAttachmentTooLarge) {
            return apiError(
              'reference_too_large',
              400,
              `Those frames come to ${Math.round(e.totalB64 / 1024)}KB encoded, over the ${Math.round(CINEMA_MAX_ATTACHMENT_B64 / 1024)}KB this model accepts across all frames. Send smaller images. 1536px on the long edge is plenty. Nothing was charged.`,
            );
          }
          throw e;
        }
      } else {
        try {
          imageUrls = await rehostReferences(auth.userId, fetched.files);
        } catch (e) {
          // Nothing is charged yet, and the provider cannot fetch what we could
          // not store. Same code the storage pre-flight uses.
          console.error('[v1/videos] reference re-host failed:', e instanceof Error ? e.message : e);
          return apiError('service_unavailable', 503, 'Media storage is temporarily unavailable. Nothing was charged, so retry.');
        }
      }
    }

    let result;
    try {
      result = await submitVideo({
        auth,
        model: body.model,
        prompt: body.prompt,
        durationSec: body.duration_sec,
        quality: body.quality,
        aspect: body.aspect,
        fast: body.fast,
        genMode: body.gen_mode,
        imageUrls,
        frames,
        matchFrameAspect: body.match_frame_aspect,
        source: idem.source,
        webhookConfig: webhookConfigFor(req),
      });
    } catch (e) {
      // Let withApiKey render the canonical 402 for a late balance failure.
      if (e instanceof InsufficientCreditsError) throw e;
      // Only a SubmitFailure is actually a provider rejection. The old catch-all
      // told every caller "the provider rejected the request, no credits were
      // charged" — wrong twice over: credits ARE charged and then refunded, and a
      // database fault after the charge is not a provider rejection at all.
      // Detail never escapes: provider names and raw bodies are a leak and a
      // lock-in.
      if (e instanceof SubmitFailure) {
        console.error('[v1/videos] submit failed:', e.code, e.detail.slice(0, 300));
        if (e.code === 'at_capacity') {
          // Nothing was charged. A finite queue that says so beats one that
          // holds the request open and bills for the wait.
          return apiError(
            'model_busy',
            429,
            `${VIDEO_MODELS[body.model].name} is at capacity right now. Nothing was charged, so retry in a minute.`,
            { retry_after_sec: 60 },
            { 'retry-after': '60' },
          );
        }
        if (e.code === 'model_unavailable') {
          return apiError(
            'model_unavailable',
            503,
            `${VIDEO_MODELS['sociafy-motion-1'].name} became unavailable while this was submitting. ${e.refunded ? 'The credits charged for it were refunded.' : 'The credits charged for it will be refunded automatically.'} Retry with a new Idempotency-Key; at 480p or 720p without reference_images it renders on ${VIDEO_MODELS['sociafy-cinema-1'].name}.`,
          );
        }
        if (e.code === 'request_in_progress') {
          return apiError(
            'request_in_progress',
            409,
            'A request with this Idempotency-Key is still in flight. Retry the same key in a few seconds.',
          );
        }
        return apiError(
          'upstream_error',
          502,
          e.refunded
            ? 'The generation provider rejected the request. The credits charged for it were refunded.'
            : 'The generation provider rejected the request. The credits charged for it will be refunded automatically.',
        );
      }
      // Deliberately does NOT promise a refund. This is the one path where we
      // cannot: the cross-link write (video_jobs.credit_ledger_id) is what the
      // sweeper refunds against, so if that write is what failed the sweeper has
      // nothing to reverse. Say so instead of reassuring the caller falsely.
      console.error('[v1/videos] submit errored after the charge:', e instanceof Error ? e.message : e);
      return apiError(
        'internal',
        500,
        'The request failed on our side after the job was created, and has been logged. Credits may have been charged. Check GET /api/v1/me and contact us if your balance looks wrong.',
      );
    }

    // What the submit actually charged. Cinema is quoted per request, so
    // re-deriving it from the bucket table here would print a number that is
    // not the one on the ledger.
    const charged = result.replayed
      ? result.creditsCharged
      : isCinema
        ? result.creditsCharged
        : priceForVideo({ durationSec: body.duration_sec, quality: body.quality, fast: body.fast }).credits;
    const job = result.job;
    return new Response(
      JSON.stringify({
        id: job.id,
        // The persisted row's status, not a hardcoded 'pending'. A replay of a key
        // whose job finished last week used to report "pending" forever.
        status: job.status,
        // From the price table on a fresh submit: an unconfirmed-submit row is the
        // pre-charge snapshot, so its credits_charged column is still null.
        credits_charged: charged,
        model: body.model,
        // The ORIGINAL job's parameters. Echoing the incoming body on a replay
        // mixed the new request's params with the old job's price.
        duration_sec: job.durationSec,
        quality: job.quality,
        // Echoed as requested. When match_frame_aspect is set the real canvas
        // comes from the frame, so this is what you asked for, not what ran.
        aspect: job.aspect,
        match_frame_aspect: body.match_frame_aspect,
        // Surfaced here so a replay of an already-failed job doesn't send the
        // caller off to poll something that will never succeed.
        ...(job.status === 'failed' ? { error: publicVideoError(job.error) } : {}),
        poll_url: `/api/v1/videos/${job.id}`,
      }),
      {
        // 202 even on an idempotent replay: the caller's intent (one job) is
        // satisfied and the response body is identical, which is the point.
        status: 202,
        headers: { 'content-type': 'application/json', 'idempotency-replay': String(result.replayed) },
      },
    );
  });
}
