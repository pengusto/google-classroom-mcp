#!/usr/bin/env node
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { google } from 'googleapis';
import { authorizeDesktop } from './dist/login.js';
import { createAuthClient, tokenPath, scopes, optionalScopes, hasRequiredScopes, missingOptionalScopes, saveToken, loadAuthClient } from './dist/auth.js';

const gcloud = args => execFileSync('gcloud', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }).trim();

// Optional: reports the active gcloud project and whether the needed APIs are enabled there.
function checkGcloud() {
  let project;
  try { project = gcloud(['config', 'get-value', 'project']); }
  catch { console.log('gcloud: not available, skipped. Enable the Classroom, Drive and Slides APIs in the project of your OAuth client.'); return; }
  if (!project) { console.log('gcloud: no active project configured, skipped.'); return; }
  try {
    const enabled = gcloud(['services', 'list', '--enabled', '--project', project, '--format=value(config.name)']).split('\n');
    for (const api of ['classroom', 'drive', 'slides']) {
      console.log(`gcloud project ${project}, ${api} API: ${enabled.includes(`${api}.googleapis.com`) ? 'enabled' : 'NOT enabled'}`);
    }
    console.log('The OAuth client must belong to this project; gcloud cannot verify that.');
  } catch { console.log(`gcloud project ${project}: API list unavailable. Check gcloud login and permissions.`); }
}

async function authorize() {
  if (process.argv.includes('--check')) {
    const auth = loadAuthClient();
    await google.classroom({ version: 'v1', auth }).courses.list({ pageSize: 1, fields: 'courses(id)' });
    console.log('Classroom API: OK');
    await google.drive({ version: 'v3', auth }).files.list({ pageSize: 1, fields: 'files(id)' });
    console.log('Drive API: OK');
    const token = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    console.log(missingOptionalScopes(token).length
      ? 'Roster scopes: not granted. classroom_list_students and includeStudents need a new login with bun run auth.'
      : 'Roster scopes: granted.');
    checkGcloud();
    console.log('OAuth files and required scopes: OK. No course content was changed.');
    console.log('Slides API and participant file access require a presentation and participant check.');
    return;
  }
  if (fs.existsSync(tokenPath)) {
    const token = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    if (hasRequiredScopes(token) && missingOptionalScopes(token).length === 0) {
      try {
        await google.classroom({ version: 'v1', auth: loadAuthClient() }).courses.list({ pageSize: 1 });
        console.log('OAuth connection verified.');
        return;
      } catch (error) {
        if (error.response?.status !== 401 && error.response?.data?.error !== 'invalid_grant') throw error;
      }
    }
  }
  const auth = await authorizeDesktop(createAuthClient(), [...scopes, ...optionalScopes], {
    loginHint: process.env.GOOGLE_AUTH_LOGIN_HINT || undefined,
    incognito: process.env.GOOGLE_AUTH_BROWSER === 'chrome-incognito',
  });
  if (!hasRequiredScopes(auth.credentials)) throw new Error('Required access was not granted.');
  await google.classroom({ version: 'v1', auth }).courses.list({ pageSize: 1 });
  saveToken(auth.credentials);
  console.log('OAuth connection verified; token saved locally.');
}

authorize().catch(error => {
  const status = Number(error.response?.status);
  const reasons = (error.response?.data?.error?.errors || []).map(item => item.reason);
  const message = error.code === 'ENOENT' ? 'OAuth file missing. Check GOOGLE_CREDENTIALS_PATH and GOOGLE_TOKEN_PATH; run bun run auth for a missing token.'
    : ['EACCES', 'EPERM'].includes(error.code) ? 'OAuth file permission denied. Check access to credential/token files and their parent directory.'
    : error instanceof SyntaxError ? 'OAuth file is not valid JSON. Download Desktop credentials again or reauthorize; do not paste secrets into an issue.'
    : error.message === 'Required OAuth scopes are missing.' ? 'Required scopes are missing. Run bun run auth and grant the listed access.'
    : error.message === 'Desktop OAuth credentials are required.' ? 'Use a Desktop app OAuth client, not Web application credentials.'
    : ['Desktop authorization timed out.', 'Desktop authorization was declined.', 'Could not open the authorization browser.', 'Could not start the local authorization callback.'].includes(error.message) ? `${error.message} Run bun run auth to try again; existing tokens were preserved.`
    : reasons.includes('accessNotConfigured') || reasons.includes('serviceDisabled') ? 'Enable the requested Classroom or Drive API in the Google Cloud project belonging to your OAuth client.'
    : status === 401 || error.response?.data?.error === 'invalid_grant' ? 'OAuth grant expired or revoked. Run bun run auth to reconnect.'
    : status === 403 ? 'Google denied access. Check enabled APIs, granted scopes, consent test-user access and Workspace administrator policy.'
    : 'Connection check failed. Check network access and Google Cloud configuration; existing tokens were preserved.';
  console.error(message);
  process.exitCode = 1;
});
