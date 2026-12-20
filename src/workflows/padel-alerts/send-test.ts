// Sends one test email with the settings in .env. Run by setup.sh, or by hand from the repo root:
//   node_modules/.bin/tsx src/workflows/padel-alerts/send-test.ts
import 'dotenv/config';
import { emailSettings } from './config.js';
import { sendViaSmtp } from './email.js';

const settings = emailSettings();
sendViaSmtp({ subject: '[Padel alert] Test', text: 'Padel alerts can send you email.' }, settings).then(
  () => console.log(`Test email sent to ${settings.to}.`),
  (e: Error) => { console.error(e.message); process.exitCode = 1; },
);
