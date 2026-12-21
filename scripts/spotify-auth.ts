/**
 * One-time Spotify login for the `spotify-plays` workflow. Run it from the main checkout:
 *   npm run spotify:auth
 *
 * Opens Spotify's approval page in the browser, waits for it to come back to this machine, and
 * saves the login to data/spotify-auth.json (gitignored, readable only by you). It asks for one
 * permission: to read recently played tracks. A login lasts 180 days, then run this again.
 */
import 'dotenv/config';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { SPOTIFY_REDIRECT_URI, SPOTIFY_SCOPE, completeSpotifyLogin, fetchRecentPlays, spotifyCredentials } from '../src/services/spotify-client.js';

const creds = spotifyCredentials();
if (!creds) {
  console.error('Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env first (see .env.example).');
  process.exit(1);
}

const state = randomBytes(16).toString('hex');
const redirect = new URL(SPOTIFY_REDIRECT_URI);
const page = `https://accounts.spotify.com/authorize?${new URLSearchParams({
  response_type: 'code', client_id: creds.id, scope: SPOTIFY_SCOPE, redirect_uri: SPOTIFY_REDIRECT_URI, state,
})}`;

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', redirect.origin);
  if (url.pathname !== redirect.pathname) { res.writeHead(404).end(); return; }
  // Anything without our own one-time value did not come from the page we opened.
  if (url.searchParams.get('state') !== state) { res.writeHead(400).end('Not the login that was started here.'); return; }
  void finish(url.searchParams.get('code'), url.searchParams.get('error')).then((message) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' }).end(`${message}\nYou can close this tab.`);
    console.log(message);
    server.close();
    clearTimeout(giveUp);
  });
});

async function finish(code: string | null, error: string | null): Promise<string> {
  try {
    if (!code) throw new Error(`Spotify said: ${error ?? 'no code returned'}`);
    await completeSpotifyLogin(code, new Date());
    const plays = await fetchRecentPlays();
    return `Connected. Spotify returned ${plays.length} recent play(s). The hourly poll will now store them.`;
  } catch (e) {
    process.exitCode = 1;
    return `That did not work: ${e instanceof Error ? e.message : String(e)}`;
  }
}

const giveUp = setTimeout(() => {
  console.error('No answer after 10 minutes, stopping. Run it again when you are ready.');
  process.exit(1);
}, 600_000);

server.on('error', (e) => { console.error(`Could not listen on ${redirect.host}: ${e.message}`); process.exit(1); });
server.listen(Number(redirect.port), redirect.hostname, () => {
  console.log(`Opening Spotify in your browser. If nothing opens, go to:\n${page}`);
  if (process.platform === 'darwin') execFile('open', [page], () => {});
});
