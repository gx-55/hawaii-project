/**
 * auth.js — One-time Google OAuth2 setup
 *
 * Prerequisites:
 *   1. Go to console.cloud.google.com → APIs & Services → Credentials
 *   2. Create an OAuth 2.0 Client ID (type: Desktop app)
 *   3. Add "http://localhost:3000/callback" to Authorized redirect URIs
 *   4. Download as credentials.json into this project folder
 *
 * Usage: node auth.js
 * Output: token.json (used by agent.js for all subsequent API calls)
 */

import { google } from 'googleapis';
import { createServer } from 'http';
import { readFileSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { URL } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REDIRECT_URI = 'http://localhost:3000/callback';

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/spreadsheets',
];

async function captureCodeViaLocalServer(authUrl) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      try {
        const url = new URL(req.url, 'http://localhost:3000');
        const code = url.searchParams.get('code');
        if (!code) {
          res.writeHead(400);
          res.end('No authorization code received.');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<h2 style="font-family:sans-serif">✅ Authentication successful! You can close this window.</h2>');
        server.close(() => resolve(code));
      } catch (err) {
        reject(err);
      }
    }).listen(3000, () => {
      console.log('\nOpen this URL in your browser:\n');
      console.log(authUrl);
      console.log('\nWaiting for OAuth callback on http://localhost:3000 ...\n');
    });

    server.on('error', reject);
  });
}

async function main() {
  const creds = JSON.parse(readFileSync(join(__dirname, 'credentials.json'), 'utf-8'));
  const { client_id, client_secret } = creds.installed ?? creds.web;

  const oauth2 = new google.auth.OAuth2(client_id, client_secret, REDIRECT_URI);

  const authUrl = oauth2.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
    prompt: 'consent',
  });

  const code = await captureCodeViaLocalServer(authUrl);
  const { tokens } = await oauth2.getToken(code);

  writeFileSync(join(__dirname, 'token-coco.json'), JSON.stringify(tokens, null, 2));
  console.log('token-coco.json saved.\n');
  console.log('Next step: copy .env.example to .env, fill in your values, then run: node agent.js');
}

main().catch(err => { console.error(err.message); process.exit(1); });
