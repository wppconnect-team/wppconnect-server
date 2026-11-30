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
 * The password is the server `secretKey`, sent as `Authorization: Bearer`.
 */
import { NextFunction, Request, Response, Router } from 'express';
import fs from 'fs';
import path from 'path';

import { getResourceHistory } from '../util/resourceHistory';
import { isValidSessionName } from '../util/SessionResourceMonitor';
import { clientsArray, deleteSessionOnArray } from '../util/sessionUtil';
import { getResourceMonitor } from './resourceController';

const RANGES: Record<string, number> = {
  '1h': 3600,
  '6h': 6 * 3600,
  '24h': 24 * 3600,
  '7d': 7 * 86400,
};

function requireSecret(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!token || token !== req.serverOptions.secretKey) {
    return res
      .status(401)
      .json({ success: false, message: 'Invalid password' });
  }
  next();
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

function history(req: Request, res: Response) {
  const store = getResourceHistory();
  if (!store) {
    return res.json({ success: true, enabled: false, data: null });
  }
  const range = RANGES[String(req.query.range)] ?? RANGES['1h'];
  res.json({ success: true, enabled: true, data: store.query(range) });
}

/**
 * Force-kills the Chromium processes of one session (like `pkill`), then drops
 * the session from memory so it can be started again. Only PIDs that the
 * resource monitor matched to this session's profile directory are killed.
 */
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

  const killed: number[] = [];
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch {
      // Already gone.
    }
  }

  if (clientsArray[session]) deleteSessionOnArray(session);
  monitor.clearSessionCache(session);
  req.logger?.warn(
    `[admin] killed session ${session} (${killed.length} Chromium processes)`
  );
  res.json({ success: true, data: { session, killed } });
}

export function adminPortalRoutes(): Router {
  const router = Router();
  router.get('/', page);
  router.get('/api/sessions', requireSecret, sessions);
  router.get('/api/history', requireSecret, history);
  router.post('/api/sessions/:session/kill', requireSecret, kill);
  return router;
}
