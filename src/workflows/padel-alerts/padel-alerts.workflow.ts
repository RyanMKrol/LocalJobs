import type { WorkflowDefinition } from '../../core/types.js';

const workflow: WorkflowDefinition = {
  name: 'padel-alerts',
  category: 'regular-maintenance',
  description:
    'Checks the padel club\'s public timetable every five minutes and sends one email per event when an activity on ' +
    'the allowlist has a free place.',
  idempotencyNote:
    'Each event (activity, date and start time) is recorded once its email has been accepted, and is never emailed about ' +
    'again, even if it fills up and a place reopens later.',
  // At :01, :06, :11 and so on, because places go on sale at exactly 08:00 and can sell out in minutes.
  schedule: '1-59/5 * * * *',
  // A push per run would be 288 a day. status.ts sends one when checks keep failing.
  notifyEnabled: false,
  jobs: [{ job: 'padel-alerts-check' }],
};

export default workflow;
