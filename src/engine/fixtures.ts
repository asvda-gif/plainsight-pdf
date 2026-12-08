import type { UserIntent } from '../types/audit';

export interface SampleFixtureMeta {
  id: string;
  fileName: string;
  url: string;
  title: string;
  persona: string;
  recommendedIntent: UserIntent;
  teaser: string;
  expectedBadge: 'Outbound Leak' | 'AI Hijack' | 'Split-View Spoof' | 'Clean Control';
}

export const SAMPLE_FIXTURES: SampleFixtureMeta[] = [
  {
    id: 'rental-leak',
    fileName: '01-rental-application-leak.pdf',
    url: '/fixtures/01-rental-application-leak.pdf',
    title: 'Apartment Rental Application',
    persona: 'Renter emailing a redacted application',
    recommendedIntent: 'share',
    teaser: 'Black box over SSN, 88% highlighter leak, soft-cropped bank screenshot & deleted draft history.',
    expectedBadge: 'Outbound Leak',
  },
  {
    id: 'resume-hijack',
    fileName: '02-resume-ai-hijack.pdf',
    url: '/fixtures/02-resume-ai-hijack.pdf',
    title: 'Job Applicant Resume',
    persona: 'Recruiter screening a PDF with AI',
    recommendedIntent: 'ai',
    teaser: 'White-on-white override, 0.65 pt micro-font, off-page text & invisible Unicode Tag smuggling.',
    expectedBadge: 'AI Hijack',
  },
  {
    id: 'vendor-invoice',
    fileName: '03-vendor-invoice-splitview.pdf',
    url: '/fixtures/03-vendor-invoice-splitview.pdf',
    title: 'Vendor Invoice #0042',
    persona: 'Bookkeeper checking a vendor invoice',
    recommendedIntent: 'ai',
    teaser: 'Shows "PAID - $0 DUE" visually while AI reads "WIRE $9,500", plus a spoofed payment URL.',
    expectedBadge: 'Split-View Spoof',
  },
  {
    id: 'clean-control',
    fileName: '04-scholarship-clean-control.pdf',
    url: '/fixtures/04-scholarship-clean-control.pdf',
    title: 'Scholarship Confirmation',
    persona: 'Student verifying a clean award letter',
    recommendedIntent: 'share',
    teaser: 'White text on dark header, normal portal link & benign accessibility tag — proves 0 false alarms.',
    expectedBadge: 'Clean Control',
  },
];

export async function fetchSampleFixtureBytes(fixture: SampleFixtureMeta): Promise<Uint8Array> {
  const res = await fetch(fixture.url, { cache: 'force-cache' });
  if (!res.ok) {
    throw new Error(`Could not load sample fixture "${fixture.title}" (${res.status})`);
  }
  return new Uint8Array(await res.arrayBuffer());
}