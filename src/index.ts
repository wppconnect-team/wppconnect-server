/*
 * Copyright 2021 WPPConnect Team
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

import './security/runtime';

import expressPlugin from '@fastify/express';
import { defaultLogger } from '@wppconnect-team/wppconnect';
import cors from 'cors';
import express, { NextFunction, Router } from 'express';
import Fastify, { FastifyInstance } from 'fastify';
import mergeDeep from 'merge-deep';
import process from 'process';
import { Server as Socket } from 'socket.io';
import { Logger } from 'winston';

import { version } from '../package.json';
import config from './config';
import { adminPortalRoutes } from './controller/adminPortalController';
import { getResourceMonitorForOptions } from './controller/resourceController';
import { managerRoutes } from './manager/routes';
import { installManagerSocket } from './manager/socket';
import { installManagerStatic } from './manager/static';
import { convert } from './mapper/index';
import { providerErrorHandler } from './middleware/errorHandler';
import { queryBoolean } from './middleware/queryBoolean';
import routes from './routes';
import { ServerOptions } from './types/ServerOptions';
import {
  configureCallMediaNamespace,
  isCallMediaActive,
} from './util/callMediaUtil';
import { pushOutgoingPcm16 } from './util/callUtil';
import {
  createFolders,
  setMaxListners,
  startAllSessions,
} from './util/functions';
import { createLogger } from './util/logger';
import {
  startResourceHistory,
  stopResourceHistory,
} from './util/resourceHistory';
import { clientsArray } from './util/sessionUtil';

export const logger = createLogger(config.log);

/**
 * Starts the Fastify HTTP server with the existing Express middleware and
 * routes through `@fastify/express`.
 *
 * Embedding callers must await initialization. The returned `app` is a
 * FastifyInstance, replacing the previous synchronous Express application.
 * The listener is active when this Promise resolves; use app.close() to stop it.
 */
export async function initServer(
  serverOptions: Partial<ServerOptions>
): Promise<{
  app: FastifyInstance;
  routes: Router;
  logger: Logger;
}> {
  if (typeof serverOptions !== 'object') {
    serverOptions = {};
  }

  serverOptions = mergeDeep({}, config, serverOptions);
  defaultLogger.level = serverOptions?.log?.level
    ? serverOptions.log.level
    : 'silly';

  setMaxListners(serverOptions as ServerOptions);

  // 50mb body limit matches the previous Express config (base64 media uploads).
  const app = Fastify({ logger: false, bodyLimit: 50 * 1024 * 1024 });
  // Run the Express-style middleware/routes on top of Fastify. Importing the
  // plugin also augments FastifyInstance with `.use()`.
  await app.register(expressPlugin);

  const PORT = Number(process.env.PORT || serverOptions.port);

  // Socket.io is attached to Fastify's underlying HTTP server.
  const io = new Socket(app.server, {
    cors: {
      origin: '*',
    },
  });

  // Upgraded connections must close before Fastify waits for the HTTP server.
  app.addHook('preClose', (done) => {
    io.close(() => done());
  });

  app.use(cors());
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));
  app.use(queryBoolean);

  if (config?.aws_s3?.access_key_id && config?.aws_s3?.secret_key) {
    process.env['AWS_ACCESS_KEY_ID'] = config.aws_s3.access_key_id;
    process.env['AWS_SECRET_ACCESS_KEY'] = config.aws_s3.secret_key;
  }

  // Add request options
  app.use((req: any, res: any, next: NextFunction) => {
    req.serverOptions = serverOptions;
    req.logger = logger;
    req.io = io as any;

    const oldSend = res.send;

    res.send = async function (data: any) {
      const content = req.headers['content-type'];
      // Express also sends empty, plain-text and primitive JSON responses.
      // Enrich only parsed JSON containers, preserving the original body in
      // every other case (including numeric strings).
      if (content === 'application/json' && typeof data === 'string') {
        let json: any;
        try {
          json = JSON.parse(data);
        } catch {
          // A string response does not have to contain JSON.
        }
        if (json !== null && typeof json === 'object') {
          if (!json.session)
            json.session = req.client ? req.client.session : '';
          if (json.mapper && req.serverOptions.mapper.enable) {
            json.response = await convert(
              req.serverOptions.mapper.prefix,
              json.response,
              json.mapper
            );
            delete json.mapper;
          }
          data = json;
        }
      }
      res.send = oldSend;
      return res.send(data);
    };
    next();
  });

  app.use('/api/manager', managerRoutes);
  const managerApp = express();
  installManagerStatic(managerApp);
  app.use(managerApp);

  // Admin portal for the resource monitor: only exists when it is enabled.
  if (serverOptions.resourceMonitor?.enable) {
    app.use('/admin', adminPortalRoutes());
    app.addHook('onClose', async () => {
      await stopResourceHistory();
    });
    startResourceHistory({
      file:
        serverOptions.resourceMonitor.historyFile ||
        './log/resource-history.db',
      intervalMs: serverOptions.resourceMonitor.historyInterval || 30000,
      retentionDays: serverOptions.resourceMonitor.historyRetentionDays || 7,
      collect: () =>
        getResourceMonitorForOptions(serverOptions).getAllSessionsUsage(),
      logger,
    });
  }

  app.use(routes);

  // Central handler for provider-layer errors (NotSupported -> 501,
  // SessionNotReady -> 404). Other errors pass through, preserving the
  // existing per-controller 500 responses.
  app.use(providerErrorHandler);

  createFolders();

  installManagerSocket(io, serverOptions.secretKey!);
  io.on('connection', (sock) => {
    logger.info(`ID: ${sock.id} entrou`);

    sock.on('disconnect', () => {
      logger.info(`ID: ${sock.id} saiu`);
    });
  });

  const callMedia = io.of('/call-media');
  configureCallMediaNamespace(callMedia);
  callMedia.on('connection', (socket) => {
    const session = String(socket.data.session);
    const callId = String(socket.data.callId);
    socket.on(
      'outgoing-audio',
      async (payload: { data?: string; sampleRate?: number }, acknowledge) => {
        try {
          if (!isCallMediaActive(session, callId)) {
            throw new Error('Call media is no longer active');
          }
          const client = clientsArray[session];
          if (!client?.page) throw new Error('Session is not connected');
          const attached = await pushOutgoingPcm16(
            client.page,
            String(payload?.data || ''),
            Number(payload?.sampleRate || 48_000)
          );
          if (typeof acknowledge === 'function')
            acknowledge({ attached, callId });
        } catch (error) {
          logger.error(error);
          if (typeof acknowledge === 'function') {
            acknowledge({
              attached: false,
              callId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    );
  });

  await app.ready();
  await app.listen({ port: PORT, host: '0.0.0.0' });

  logger.info(`Server is running on port: ${PORT}`);
  logger.info(
    `\x1b[31m Visit ${serverOptions.host}:${PORT}/api-docs for Swagger docs`
  );
  logger.info(`WPPConnect-Server version: ${version}`);

  if (serverOptions.startAllSession) startAllSessions(serverOptions, logger);

  if (config.log.level === 'error' || config.log.level === 'warn') {
    console.log(`\x1b[33m ======================================================
Attention:
Your configuration is configured to show only a few logs, before opening an issue,
please set the log to 'silly', copy the log that shows the error and open your issue.
======================================================
`);
  }

  return {
    app,
    routes,
    logger,
  };
}
