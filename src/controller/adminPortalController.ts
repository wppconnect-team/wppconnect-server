/*
 * Copyright 2026 WPPConnect Team
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Small admin portal for the resource monitor, meant for the internal network.
 * It is only mounted when `resourceMonitor.enable` is true (see src/index.ts).
 *
 * Auth: POST /admin/api/login with the server `secretKey` returns an HttpOnly,
 * SameSite=Strict cookie holding a random token (the secret itself is never
 * stored in the browser). `Authorization: Bearer <secretKey>` is also accepted
 * for scripts.
 */
import crypto from 'crypto';
import { NextFunction, Request, Response, Router } from 'express';
import fs from 'fs';
import path from 'path';

import { sessionManager } from '../core/session/SessionManager';
import { getResourceHistory } from '../util/resourceHistory';
import { isValidSessionName } from '../util/SessionResourceMonitor';
import { cleanupSession, clientsArray } from '../util/sessionUtil';
import { getResourceMonitor } from './resourceController';

const RANGES: Record<string, number> = {
  '1h': 3600,
  '6h': 6 * 3600,
  '24h': 24 * 3600,
  '7d': 7 * 86400,
};

const COOKIE = 'wpp_admin';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** Portal login tokens -> expiry (ms). In memory: a restart logs everyone out. */
const portalSessions = new Map<string, number>();

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      return part.slice(i + 1).trim();
    }
  }
  return null;
}

function hasValidCookie(req: Request): boolean {
  const token = readCookie(req, COOKIE);
  if (!token) return false;
  const expires = portalSessions.get(token);
  if (!expires) return false;
  if (expires < Date.now()) {
    portalSessions.delete(token);
    return false;
  }
  return true;
}

function isSecret(req: Request, value: unknown): boolean {
  const secret = req.serverOptions?.secretKey;
  return (
    typeof value === 'string' && !!value && !!secret && safeEqual(value, secret)
  );
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (hasValidCookie(req) || isSecret(req, bearer)) return next();
  return res.status(401).json({ success: false, message: 'Invalid password' });
}

function login(req: Request, res: Response) {
  if (!isSecret(req, req.body?.password)) {
    return res
      .status(401)
      .json({ success: false, message: 'Invalid password' });
  }
  const now = Date.now();
  for (const [token, expires] of portalSessions) {
    if (expires < now) portalSessions.delete(token);
  }
  const token = crypto.randomBytes(32).toString('hex');
  portalSessions.set(token, now + SESSION_TTL_MS);
  res.setHeader(
    'Set-Cookie',
    `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${
      SESSION_TTL_MS / 1000
    }`
  );
  res.json({ success: true });
}

function logout(req: Request, res: Response) {
  const token = readCookie(req, COOKIE);
  if (token) portalSessions.delete(token);
  res.setHeader(
    'Set-Cookie',
    `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0`
  );
  res.json({ success: true });
}

/** Sessions known to this server: loaded in memory and/or with a profile dir. */
function listSessions(req: Request) {
  const names = new Set<string>();
  for (const name of Object.keys(clientsArray)) names.add(name);

  const dir = req.serverOptions?.customUserDataDir || './userDataDir/';
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && isValidSessionName(entry.name)) {
        names.add(entry.name);
      }
    }
  } catch {
    // No profile directory yet.
  }

  return [...names].sort().map((name) => {
    const client: any = clientsArray[name];
    return {
      session: name,
      status: client?.status ?? 'NOT_LOADED',
    };
  });
}

const LANGUAGES = ['en', 'pt_br'];
let pageTemplate: string | null = null;

function page(req: Request, res: Response) {
  pageTemplate ??= fs.readFileSync(
    path.join(__dirname, '..', 'admin', 'index.html'),
    'utf8'
  );
  const configured = req.serverOptions?.resourceMonitor?.webInterfaceLanguage;
  const lang = LANGUAGES.includes(configured as string) ? configured : 'en';
  res
    .type('html')
    .send(pageTemplate.replace('__WEB_INTERFACE_LANGUAGE__', lang as string));
}

function sessions(req: Request, res: Response) {
  res.json({ success: true, data: listSessions(req) });
}

async function usage(req: Request, res: Response) {
  try {
    const data = await getResourceMonitor(req).getAllSessionsUsage();
    res.json({ success: true, data });
  } catch (error) {
    req.logger?.error(error);
    res
      .status(500)
      .json({ success: false, message: 'Failed to read resource usage' });
  }
}

function history(req: Request, res: Response) {
  const store = getResourceHistory();
  if (!store) {
    return res.json({ success: true, enabled: false, data: null });
  }
  const range = RANGES[String(req.query.range)] ?? RANGES['1h'];
  res.json({ success: true, enabled: true, data: store.query(range) });
}

/** Force-kills matched local Chromium processes and cleans up their session. */
async function kill(req: Request, res: Response) {
  const { session } = req.params;
  if (!isValidSessionName(session)) {
    return res
      .status(400)
      .json({ success: false, message: 'Invalid session name' });
  }
  if ((clientsArray[session] as any)?.status === 'CLOSING') {
    return res
      .status(409)
      .json({ success: false, message: 'Session is already closing' });
  }

  const monitor = getResourceMonitor(req);
  monitor.clearSessionCache(session);
  const usage = await monitor.getSessionUsage(session);
  const pids = (usage.chromium?.pids ?? []).filter(
    (pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid
  );

  if (pids.length === 0) {
    return res.json({ success: true, data: { session, killed: [] } });
  }

  const killed: number[] = [];
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch {
      // Already gone.
    }
  }

  monitor.clearSessionCache(session);
  const handle = sessionManager.get(session);
  try {
    await cleanupSession(session, async (client) => {
      if (handle && handle.providerId !== 'wppconnect') {
        await handle.adapter?.session.close();
      } else if (typeof (client as any)?.close === 'function') {
        await (client as any).close();
      }
    });
  } catch (error) {
    req.logger?.error(error);
    return res
      .status(500)
      .json({ success: false, message: 'Failed to clean up session' });
  }

  req.logger?.warn(
    `[admin] killed session ${session} (${killed.length} Chromium processes)`
  );
  res.json({ success: true, data: { session, killed } });
}

export function adminPortalRoutes(): Router {
  const router = Router();
  router.get('/', page);
  router.post('/api/login', login);
  router.post('/api/logout', logout);
  router.get('/api/sessions', requireAuth, sessions);
  router.get('/api/usage', requireAuth, usage);
  router.get('/api/history', requireAuth, history);
  router.post('/api/sessions/:session/kill', requireAuth, kill);
  return router;
}
