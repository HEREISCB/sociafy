// A signed developer guide. Every rule it states is a rule docs/api.md states;
// article.test.ts fails if the reference stops saying one of them.

import Link from 'next/link';
import type { Metadata } from 'next';
import { MD_CSS, headings, renderMarkdown } from '../reference/markdown';
import { DocLayout, SiteShell } from '../../../components/site-chrome';

const PATH = '/developers/idempotent-retries';
const TITLE = 'Retry the Sociafy Media API without paying twice';
const DESCRIPTION =
  'A retry policy for Sociafy video generation: which errors to retry with the same Idempotency-Key, which need a new one, and which mean stop. By Chaitanya Benade.';
const AUTHOR = { name: 'Chaitanya Benade', url: 'https://chaitanya.velino.ai/' };
const PUBLISHED = '2026-12-13';

// Root layout owns openGraph/twitter (it carries the share image), so the
// article facts go in authors + JSON-LD rather than a page-level openGraph.
export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  authors: [AUTHOR],
  alternates: { canonical: PATH },
};

const JSON_LD = {
  '@context': 'https://schema.org',
  '@type': 'TechArticle',
  headline: TITLE,
  description: DESCRIPTION,
  datePublished: PUBLISHED,
  dateModified: PUBLISHED,
  mainEntityOfPage: `https://sociafy.app${PATH}`,
  author: { '@type': 'Person', ...AUTHOR },
  publisher: { '@type': 'Organization', name: 'Sociafy', url: 'https://sociafy.app' },
};

const ARTICLE = `
# Retry the Sociafy Media API without paying twice

A video job costs real credits, and the call that submits it can fail in a way
that tells you nothing: the connection drops, a worker restarts, a proxy times
out. Did the job start? Were you charged? The naive answers are both wrong.
Giving up loses the clip. Resubmitting can buy it twice.

The [Media API reference](/developers/reference) already contains everything
needed to get this right. This guide pulls those rules into one policy and one
small client for \`POST /api/v1/videos\`, because the rules are spread across
four sections and the expensive mistakes happen in the gaps between them.

---

## The one idea: the key is the purchase

Treat \`Idempotency-Key\` as the identity of a purchase, not as a header you add
for luck. Per the reference, a key replayed after the first request succeeded
returns the original job — same \`id\`, same \`credits_charged\`, no second
charge. A key replayed while the first is still in flight returns that same job
too. A key replayed with a *different body* still returns the original result.

Three consequences follow:

- **Derive the key from something you already own**, like an order or post id.
  Keys never expire, so a timestamp or random value makes a retry look like a
  new purchase.
- **If the parameters change, the key must change.** Editing the prompt under an
  old key returns the old clip.
- **Not knowing is cheap.** Any time you are unsure whether a submit landed,
  send it again with the same key. It cannot cost you twice.

A shape that works: \`<your-id>-attempt-<n>\`, for example
\`order-8891-attempt-1\`. The id pins the purchase; the attempt number is the
only thing you are allowed to bump, and only for the reasons below.

---

## Same key, new key, or stop

Every outcome of a video submit falls into one of three buckets.

| Outcome | What it means | Do this |
|---|---|---|
| Timeout or dropped connection | Unknown — it may have landed | Same key, with backoff |
| \`409 request_in_progress\` | Your earlier request is still running | Same key, in a few seconds |
| \`429 rate_limited\` / \`429 model_busy\` | Burst limit, or every slot is busy | Same key, after \`Retry-After\` |
| \`500\`, \`502\`, \`503\` | Our side; a replay reports what really happened | Same key, with backoff |
| \`400\`, \`401\`, \`402\` | The request, the key, or the balance is wrong | Stop — fix it first |
| \`429 daily_cap_exceeded\` / \`api_capacity_exceeded\` | A rolling 24-hour spend ceiling | Stop for minutes, not seconds |
| \`202\` with \`status: "failed"\` | That purchase is over and was refunded | New key — if the reason is retryable |

The last row is the one people miss. **A failed video job keeps its key.**
Replaying it returns the same failed job and its \`error\` code forever. To try
again you must bump the attempt number.

Images behave the opposite way: a failed image attempt releases its key once
the refund lands, so the same key is a genuine new attempt. If you share one
retry helper between the two endpoints, it needs to know which one it is
talking to.

---

## Which failures deserve a new attempt

When a job ends \`failed\`, its \`error\` field says why, and the reason decides
whether a fresh attempt can help:

| \`error\` | New attempt? |
|---|---|
| \`generation_failed\` | Yes — nothing about your request is known to be wrong |
| \`generation_timeout\` | Yes — the job never finished and was closed out |
| \`storage_failed\` | Yes — the clip was made but could not be stored |
| \`submit_unconfirmed\` | Yes — the submission was never acknowledged |
| \`prompt_rejected\` | No — change the prompt or the reference images |
| \`generation_rejected\` | No — the provider refused it outright |
| \`footage_unreadable\` | No — fix the footage first |
| \`duplicate_request\` | No — another request with this key won the race |

All of these are refunded, so a cap of two or three attempts is about not
wasting time, not about protecting money.

---

## The client

About sixty lines of TypeScript on Node 18 or later, with no dependencies. It
assumes server-side code; the API sends no CORS headers and the key spends
money, so it never belongs in a browser.

\`\`\`
const BASE = 'https://sociafy.app';
const auth = { Authorization: \`Bearer \${process.env.SOCIAFY_API_KEY}\` };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const backoff = (n: number) => sleep(Math.min(2 ** n, 60) * 1000);

const RETRYABLE = new Set([
  'generation_failed', 'generation_timeout', 'storage_failed', 'submit_unconfirmed',
]);

// Retry the SAME key until the server hands back a job.
async function submit(body: object, key: string) {
  for (let n = 0; n < 8; n++) {
    const res = await fetch(\`\${BASE}/api/v1/videos\`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (!res) { await backoff(n); continue; }       // unknown: ask again, same key
    const json = await res.json().catch(() => ({}));
    if (res.status === 202) return json;            // fresh submit or replay
    if (res.status === 409) { await sleep(3_000); continue; }
    if (json.error === 'rate_limited' || json.error === 'model_busy') {
      await sleep((Number(res.headers.get('Retry-After')) || 30) * 1000);
      continue;
    }
    if (res.status >= 500) { await backoff(n); continue; }
    throw new Error(\`\${res.status} \${json.error}: \${json.message}\`);
  }
  throw new Error(\`gave up on \${key}; rerun later, the same key is still safe\`);
}

// Polling is free and never rate-limited; 5–10 s apart is the advice.
async function wait(id: string) {
  for (;;) {
    const res = await fetch(\`\${BASE}/api/v1/videos/\${id}\`, {
      headers: auth, signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (res?.status === 200) {
      const job = await res.json();
      if (job.status !== 'pending') return job;
    } else if (res?.status === 404) {
      throw new Error(\`no job \${id} on this account\`);
    }
    await sleep(7_000);                             // pending, 503, or network
  }
}

export async function renderClip(id: string, body: object, attempts = 3) {
  for (let n = 1; n <= attempts; n++) {
    const sub = await submit(body, \`\${id}-attempt-\${n}\`);
    const job = sub.status === 'failed' ? sub : await wait(sub.id);
    if (job.status === 'completed') return job.video_url as string;
    if (!RETRYABLE.has(job.error)) throw new Error(\`\${id}: \${job.error}\`);
  }
  throw new Error(\`\${id}: failed \${attempts} times\`);
}
\`\`\`

The useful property is that the whole thing is **restartable**. Kill the
process at any point and run \`renderClip\` again with the same id: attempt 1
replays to its job, a finished failure walks forward to attempt 2, and a job
that completed while you were down comes straight back with its URL. Nothing is
bought twice, and no state needs to be stored on your side beyond the id you
already had.

---

## Pacing a batch

Two limits shape a batch, and the client above only reacts to them. Planning for
them keeps the \`429\`s rare:

- **Burst:** three submits immediately, then one every 100 seconds, per key and
  per endpoint. Ten clips take roughly fifteen minutes to get submitted. The
  limiter is per server instance, so treat those numbers as the floor, not a
  quota to ride.
- **Spend:** each key has a rolling 24-hour credit cap. It is checked before a
  request is priced, so one job can overshoot it by its own cost. Before a big
  batch, read \`daily_cap_remaining\` from \`GET /api/v1/me\`, which keeps
  working even when you are over the cap.

Submit in order, poll everything in parallel, and copy finished files into your
own storage if you need them to outlive Sociafy's — the reference offers no
retention guarantee in v1.

---

## The short version

- One purchase, one key, derived from your own id.
- Unsure whether it landed? Same key. Always safe.
- Video job ended \`failed\` for a retryable reason? New key.
- \`400\`, \`401\`, \`402\` or a spend cap? Stop retrying and fix the cause.

The [API reference](/developers/reference) remains the source of truth for every
code and limit quoted here; if the two ever disagree, trust the reference.
`;

export default function IdempotentRetriesGuide() {
  return (
    <SiteShell className="dev-ref" current="developers">
      <style dangerouslySetInnerHTML={{ __html: MD_CSS }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(JSON_LD) }} />
      <DocLayout
        toc={headings(ARTICLE)}
        head={
          <div className="dev-ref-head">
            <span className="field-note">
              <Link href="/developers/reference">Developers</Link> · Guide · By{' '}
              <a href={AUTHOR.url} rel="author">{AUTHOR.name}</a> ·{' '}
              <time dateTime={PUBLISHED}>13 December 2026</time>
            </span>
            <Link className="btn primary lp-pill" href="/account/api">Get an API key</Link>
          </div>
        }
      >
        <div className="md-doc">
          {renderMarkdown(ARTICLE)}
          <hr />
          <p>
            <strong>About the author.</strong> Chaitanya Benade is an AI engineer and the founder of Velino AI.
            More of his work is at <a href={AUTHOR.url} rel="author">chaitanya.velino.ai</a>.
          </p>
        </div>
      </DocLayout>
    </SiteShell>
  );
}
