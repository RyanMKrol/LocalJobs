import { defineService } from './lib.js';

/** Vercel CLI: the direct production deploy trigger for the two site checkouts that
 *  vercel-daily-redeploy ships. Free (Hobby plan): the concern is quota exhaustion, not
 *  billing, so `paid` is false. The workflow runs every third day and makes two deploys a
 *  run, so a month of scheduled runs uses 22 of the monthly 30. The caps are high enough
 *  that a scheduled run plus a manual re-run the same day never trips them, and low
 *  enough to catch a scheduling bug that fires repeatedly. No `ratePerMinute` or
 *  `minIntervalMs`: a deploy itself takes minutes (the job's own 11-minute timeout), so
 *  the day and month caps are the only meaningful governor. */
const service = defineService({
  name: 'vercel',
  category: 'cli-tool',
  description: 'Vercel CLI ("vercel --prod --yes"): the direct production deploy trigger for the two site checkouts the vercel-daily-redeploy workflow ships every third day (ryankrol.co.uk and PomoDiary). Both stages share the daily and monthly caps of this service.',
  envPrefix: 'VERCEL',
  dailyCap: { fallback: 3 },
  monthlyCap: { fallback: 30 },
  paid: false,
  rateLimitSource:
    'No public Vercel CLI deploy-rate documentation applies here (this is a personal Hobby-plan ' +
    'checkout, not a metered API): dailyCap=3 and monthlyCap=30 are our own conservative estimates. ' +
    'A scheduled run makes two deploys, every third day, so a month of them uses 22 of the 30; the ' +
    'rest is room for manual runs, and the caps still catch a scheduling bug that fires repeatedly.',
});

export default service;
