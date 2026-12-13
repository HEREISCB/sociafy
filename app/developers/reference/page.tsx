// Serves the repo's docs/api.md in-app so a customer never gets handed a GitHub
// URL. Read at module scope on purpose: the page takes no request-time input, so
// Next prerenders it at build and the file is never touched at runtime.
//
// Rendered by ./markdown rather than a markdown dependency — the doc uses seven
// constructs and none of them are worth a package. That renderer emits React
// elements, never HTML strings, so every scrap of doc text is escaped by React.

import fs from 'node:fs';
import path from 'node:path';
import Link from 'next/link';
import type { Metadata } from 'next';
import { MD_CSS, headings, renderMarkdown } from './markdown';
import { DocLayout, SiteShell } from '../../../components/site-chrome';

export const metadata: Metadata = {
  title: 'API reference',
  description: 'Sociafy Media API v1: generate videos and images with your own API key, metered in Sociafy credits. Endpoints, costs, idempotency, rate limits and errors.',
  alternates: { canonical: '/developers/reference' },
};

// The whole file is indented four spaces; strip it or every line is a code block.
const REFERENCE = fs
  .readFileSync(path.join(process.cwd(), 'docs/api.md'), 'utf8')
  .replace(/^ {4}/gm, '');


const TOC = headings(REFERENCE);

export default function ApiReferencePage() {
  return (
    <SiteShell className="dev-ref" current="developers">
      <style dangerouslySetInnerHTML={{ __html: MD_CSS }} />
      <DocLayout
        toc={TOC}
        head={
          <div className="dev-ref-head">
            <span className="field-note">Developers · <Link href="/developers/idempotent-retries">Guide: retry without paying twice</Link></span>
            {/* Signed out, /account/api sends you through sign-in and back. */}
            <Link className="btn primary lp-pill" href="/account/api">Get an API key</Link>
          </div>
        }
      >
        <div className="md-doc">{renderMarkdown(REFERENCE)}</div>
      </DocLayout>
    </SiteShell>
  );
}
