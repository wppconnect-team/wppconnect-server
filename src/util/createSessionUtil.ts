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
import { create, SocketState, StatusFind } from '@wppconnect-team/wppconnect';
import { Request } from 'express';
import path from 'path';
import QRCode from 'qrcode';

import { download } from '../controller/sessionController';
import { EventDispatcher } from '../core/events/EventDispatcher';
import { ProviderId } from '../core/provider/ProviderAdapter';
import { providerFactory } from '../core/provider/ProviderFactory';
import { sessionManager } from '../core/session/SessionManager';
import { emitManager } from '../manager/socket';
import { CommentClient } from '../types/CommentClient';
import { WhatsAppServer } from '../types/WhatsAppServer';
import { deactivateCallMedia } from './callMediaUtil';
import chatWootClient from './chatWootClient';
import { autoDownload, callWebHook, startHelper } from './functions';
import { tryBeginSessionStart } from './sessionMaintenance';
import { clientsArray, eventEmitter } from './sessionUtil';
import Factory from './tokenStore/factory';

export default class CreateSessionUtil {
  startChatWootClient(client: any, allowedUrls: string[] = []) {
    if (client.config.chatWoot && !client._chatWootClient)
      client._chatWootClient = new chatWootClient(
        client.config.chatWoot,
        client.session,
        allowedUrls
      );
    return client._chatWootClient;
  }

  async createSessionUtil(
    req: any,
    clientsArray: any,
    session: string,
    res?: any
  ) {
    if (!/^[A-Za-z0-9_-]+$/.test(session)) {
      req.logger.error(new Error('Invalid session name'));
      return;
    }
    const releaseStart = tryBeginSessionStart();
    if (!releaseStart) {
      req.logger.info('Session start skipped: backup or restore in progress');
      if (res && !res.headersSent && !res._headerSent) {
        res.status(503).json({
          status: false,
          message: 'Session backup or restore is in progress. Try again later.',
        });
      }
      return;
    }
    try {
      await this.initializeSession(req, clientsArray, session, res);
    } finally {
      releaseStart();
    }
  }

  private async initializeSession(
    req: any,
    clientsArray: any,
    session: string,
    res?: any
  ) {
    let client = this.getClient(session) as any;
    if (client.status != null && client.status !== 'CLOSED') return;
    // A retry gets a distinct owner so callbacks from a failed attempt cannot
    // close or publish pairing data for the replacement.
    client = clientsArray[session] = { ...client };
    let initializedClient: typeof client;
    const ownsAttempt = () =>
      clientsArray[session] === client &&
      !['CLOSED', 'CLOSING', 'ERROR'].includes(client.status);
    try {
      client.status = 'INITIALIZING';
      client.config = req.body;

      // Provider selection: socket-based providers (baileys, whaileys, zapo)
      // take a separate creation path — they don't use the wppconnect `create()`
      // browser flow. All providers are first-class (no feature flag).
      const requestedProvider = (client.config?.provider ??
        'wppconnect') as ProviderId;
      if (providerFactory.isSocketProvider(requestedProvider)) {
        await this.createSocketSession(req, session, requestedProvider, client);
        return;
      }

      const tokenStore = new Factory();
      const myTokenStore = tokenStore.createTokenStory(client);
      const tokenData = await myTokenStore.getToken(session);

      // we need this to update phone in config every time session starts, so we can ask for code for it again.
      await myTokenStore.setToken(session, tokenData ?? {});

      this.startChatWootClient(
        client,
        req.serverOptions.chatwoot?.allowedUrls || []
      );

      if (req.serverOptions.customUserDataDir) {
        req.serverOptions.createOptions.puppeteerOptions = {
          ...req.serverOptions.createOptions.puppeteerOptions,
          userDataDir: path.resolve(
            req.serverOptions.customUserDataDir,
            session
          ),
        };
      }

      const wppClient = await create(
        Object.assign(
          {},
          { tokenStore: myTokenStore },
          client.config.proxy
            ? {
                proxy: {
                  url: client.config.proxy?.url,
                  username: client.config.proxy?.username,
                  password: client.config.proxy?.password,
                },
              }
            : {},
          req.serverOptions.createOptions,
          {
            session: session,
            ...(client.config.autoClose !== undefined
              ? { autoClose: client.config.autoClose }
              : {}),
            phoneNumber: client.config.phone ?? null,
            deviceName:
              client.config.phone == undefined // bug when using phone code this shouldn't be passed (https://github.com/wppconnect-team/wppconnect-server/issues/1687#issuecomment-2099357874)
                ? client.config?.deviceName ||
                  req.serverOptions.deviceName ||
                  'WppConnect'
                : undefined,
            poweredBy:
              client.config.phone == undefined // bug when using phone code this shouldn't be passed (https://github.com/wppconnect-team/wppconnect-server/issues/1687#issuecomment-2099357874)
                ? client.config?.poweredBy ||
                  req.serverOptions.poweredBy ||
                  'WPPConnect-Server'
                : undefined,
            catchLinkCode: (code: string) => {
              if (!ownsAttempt()) return;
              this.exportPhoneCode(req, client.config.phone, code, client, res);
            },
            catchQR: (
              base64Qr: any,
              asciiQR: any,
              attempt: any,
              urlCode: string
            ) => {
              if (!ownsAttempt()) return;
              this.exportQR(req, base64Qr, urlCode, client, res);
            },
            onLoadingScreen: (percent: string, message: string) => {
              req.logger.info(`[${session}] ${percent}% - ${message}`);
            },
            statusFind: (statusFind: StatusFind) => {
              // A cleanup or newer start owns this session now.
              if (!ownsAttempt()) return;
              // wppconnect emits disconnectedMobile ~1s after "Session Unpaired"
              // on a fresh, never-paired page. Before the runtime is attached
              // there is nothing to disconnect; treating it as terminal marks
              // this attempt CLOSED and silently drops every later QR callback.
              if (
                statusFind === StatusFind.disconnectedMobile &&
                typeof client.close !== 'function'
              ) {
                req.logger.info(
                  `[${session}] Ignoring disconnectedMobile before the session is ready`
                );
                return;
              }
              try {
                eventEmitter.emit(
                  `status-${client.session}`,
                  client,
                  statusFind
                );
                if (
                  statusFind === StatusFind.autocloseCalled ||
                  statusFind === StatusFind.disconnectedMobile
                ) {
                  client.status = 'CLOSED';
                  client.qrcode = null;
                  // During initialization `client` is a plain state object with
                  // no close(); calling it threw and skipped the webhook below.
                  if (typeof client.close === 'function') client.close();
                  deactivateCallMedia(session);
                  clientsArray[session] = undefined;
                  sessionManager.delete(session);
                }
                callWebHook(client, req, 'status-find', {
                  status: statusFind,
                  session: client.session,
                });
                req.logger.info(statusFind + '\n\n');
              } catch (error) {}
            },
          }
        )
      );

      initializedClient = wppClient;

      // A late browser from a cancelled start must not resurrect the session
      // or overwrite a newer initialization.
      if (!ownsAttempt()) {
        await wppClient.close();
        return;
      }
      client = clientsArray[session] = Object.assign(wppClient, client);

      // Register the session in the SessionManager and wrap the live client in
      // its provider adapter. `clientsArray` stays in sync (same reference), so
      // existing `req.client.*` call sites are unaffected; `req.provider` now
      // resolves to a real adapter via auth middleware. (Only the wppconnect
      // path reaches here — experimental providers return early above.)
      const handle = sessionManager.getOrCreate(session, 'wppconnect');
      handle.adapter = providerFactory.createWppConnect(client);
      handle.status = (client.status as any) ?? 'INITIALIZING';
      handle.config = client.config;

      await this.start(req, client);

      if (req.serverOptions.webhook.onParticipantsChanged) {
        await this.onParticipantsChanged(req, client);
      }

      if (req.serverOptions.webhook.onCommentMessage) {
        await this.onCommentMessage(client, req);
      }
      if (req.serverOptions.webhook.onReactionMessage) {
        await this.onReactionMessage(client, req);
      }

      if (req.serverOptions.webhook.onRevokedMessage) {
        await this.onRevokedMessage(client, req);
      }

      if (req.serverOptions.webhook.onPollResponse) {
        await this.onPollResponse(client, req);
      }
      if (req.serverOptions.webhook.onLabelUpdated) {
        await this.onLabelUpdated(client, req);
      }
    } catch (e) {
      req.logger.error(e);
      if (clientsArray[session] === client) {
        sessionManager.delete(session);
        client.status = 'CLOSING';
        try {
          if (initializedClient) await initializedClient.close();
          client.status = 'CLOSED';
          client.qrcode = null;
        } catch (closeError) {
          // Keep the failed runtime available to explicit cleanup rather than
          // starting a second browser against a profile still owned by it.
          client.status = 'ERROR';
          req.logger.error(closeError);
        }
      }
    }
  }

  async opendata(req: Request, session: string, res?: any) {
    await this.createSessionUtil(req, clientsArray, session, res);
  }

  /**
   * Creation path for the socket-based providers (baileys, whaileys, zapo).
   * Builds the adapter via the factory, registers it in the SessionManager, and
   * wires its normalized event bus to the EventDispatcher so webhooks and
   * socket.io fire exactly like the wppconnect path.
   */
  async createSocketSession(
    req: any,
    session: string,
    providerId: ProviderId,
    owner: any = this.getClient(session)
  ) {
    // A new attempt gets its own handle and bus. Old listeners cannot receive
    // events from the replacement even if its runtime finishes late.
    sessionManager.delete(session);
    const handle = sessionManager.getOrCreate(session, providerId);
    const adapter = providerFactory.createSocketProvider(
      providerId,
      session,
      handle.bus
    );
    const ownsAttempt = () =>
      clientsArray[session] === owner &&
      sessionManager.get(session) === handle &&
      handle.adapter === adapter &&
      !['CLOSED', 'CLOSING', 'ERROR'].includes(owner.status);
    try {
      handle.adapter = adapter;
      handle.config = req.body;
      handle.status = 'INITIALIZING';

      // Fan normalized provider events out to webhook + socket.io. The facade
      // (adapter.raw()) is resolved per-event because the socket only exists
      // after start(); we set client.config (webhook URL) on it so callWebHook
      // fires for socket providers just like for wppconnect.
      const forward = (event: any) => async (data: any) => {
        if (!ownsAttempt()) return;
        const client = adapter.raw() as any;
        if (client) {
          client.config = req.body;
          client.session = session;
        }
        const dispatcher = new EventDispatcher(client, req);
        if (event === 'qr') {
          const raw = data.urlcode ?? data.qrcode;
          const image = data.base64 ?? (await QRCode.toDataURL(raw));
          if (!ownsAttempt() || handle.status === 'CONNECTED') return;
          handle.status = 'QRCODE';
          handle.qrcode = raw;
          owner.status = 'QRCODE';
          this.exportQR(req, image, raw, client);
          return;
        }
        if (event === 'connection-state') {
          handle.status = data.status ?? handle.status;
          owner.status = handle.status;
          handle.metadata.lastStateChangeAt = Date.now();
          if (handle.status === 'CONNECTED' || handle.status === 'CLOSED') {
            handle.qrcode = undefined;
            owner.qrcode = undefined;
          }
          emitManager(req.io, session, 'status', { status: handle.status });
          if ((data as any)?.status === 'CONNECTED')
            req.io.emit('session-logged', { status: true, session });
        }
        if (event === 'ack' && !req.serverOptions.webhook.listenAcks) return;
        if (event === 'message' && data.fromMe) {
          if (req.serverOptions.webhook.onSelfMessage)
            callWebHook(client, req, 'onselfmessage', data);
          return;
        }
        dispatcher.dispatch(event, data);
      };

      for (const event of [
        'qr',
        'connection-state',
        'message',
        'any-message',
        'ack',
      ] as const) {
        const handler = forward(event);
        adapter.on(event, (data) => {
          void handler(data).catch((error) => req.logger.error(error));
        });
      }

      await adapter.session.start();
      if (!ownsAttempt()) {
        await adapter.session.close();
        return;
      }
      req.logger.info(
        `[${session}] experimental provider ${providerId} started`
      );
    } catch (e) {
      req.logger.error(e);
      if (ownsAttempt()) {
        owner.status = 'CLOSING';
        handle.status = 'CLOSED';
        handle.qrcode = undefined;
        handle.bus.removeAllListeners();
        try {
          await adapter.session.close();
          if (clientsArray[session] === owner) {
            owner.status = 'CLOSED';
            if (sessionManager.get(session) === handle)
              sessionManager.delete(session);
          }
        } catch (closeError) {
          if (clientsArray[session] === owner) owner.status = 'ERROR';
          req.logger.error(closeError);
        }
      }
    }
  }

  exportPhoneCode(
    req: any,
    phone: any,
    phoneCode: any,
    client: WhatsAppServer,
    res?: any
  ) {
    eventEmitter.emit(`phoneCode-${client.session}`, phoneCode, client);

    Object.assign(client, {
      status: 'PHONECODE',
      phoneCode: phoneCode,
      phone: phone,
    });

    req.io.emit('phoneCode', {
      data: phoneCode,
      phone: phone,
      session: client.session,
    });

    callWebHook(client, req, 'phoneCode', {
      phoneCode: phoneCode,
      phone: phone,
      session: client.session,
    });

    if (res && !res._headerSent)
      res.status(200).json({
        status: 'phoneCode',
        phone: phone,
        phoneCode: phoneCode,
        session: client.session,
      });
  }

  exportQR(
    req: any,
    qrCode: any,
    urlCode: any,
    client: WhatsAppServer,
    res?: any
  ) {
    eventEmitter.emit(`qrcode-${client.session}`, qrCode, urlCode, client);
    Object.assign(client, {
      status: 'QRCODE',
      qrcode: qrCode,
      urlcode: urlCode,
    });

    qrCode = qrCode.replace('data:image/png;base64,', '');
    const imageBuffer = Buffer.from(qrCode, 'base64');

    req.io.emit('qrCode', {
      data: 'data:image/png;base64,' + imageBuffer.toString('base64'),
      session: client.session,
    });
    emitManager(req.io, client.session, 'qrCode', {
      qrcode: 'data:image/png;base64,' + imageBuffer.toString('base64'),
    });

    callWebHook(client, req, 'qrcode', {
      qrcode: qrCode,
      urlcode: urlCode,
      session: client.session,
    });
    if (res && !res._headerSent)
      res.status(200).json({
        status: 'qrcode',
        qrcode: qrCode,
        urlcode: urlCode,
        session: client.session,
      });
  }

  async onParticipantsChanged(req: any, client: any) {
    await client.onParticipantsChanged((message: any) => {
      if (!this.isCurrentClient(client)) return;
      callWebHook(client, req, 'onparticipantschanged', message);
    });
  }

  async start(req: Request, client: WhatsAppServer) {
    try {
      await client.isConnected();
      if (!this.isCurrentClient(client)) return;
      Object.assign(client, { status: 'CONNECTED', qrcode: null });

      const handle = sessionManager.get(client.session);
      if (handle) {
        handle.status = 'CONNECTED';
        handle.qrcode = undefined;
        handle.metadata.lastStateChangeAt = Date.now();
      }

      req.logger.info(`Started Session: ${client.session}`);
      //callWebHook(client, req, 'session-logged', { status: 'CONNECTED'});
      req.io.emit('session-logged', { status: true, session: client.session });
      emitManager(req.io, client.session, 'status', { status: 'CONNECTED' });
      startHelper(client, req);
    } catch (error) {
      if (!this.isCurrentClient(client)) return;
      req.logger.error(error);
      req.io.emit('session-error', client.session);
      emitManager(req.io, client.session, 'status', { status: 'ERROR' });
    }

    if (!this.isCurrentClient(client)) return;
    await this.checkStateSession(client, req);
    await this.listenMessages(client, req);

    if (req.serverOptions.webhook.listenAcks) {
      await this.listenAcks(client, req);
    }

    if (req.serverOptions.webhook.onPresenceChanged) {
      await this.onPresenceChanged(client, req);
    }
  }

  async checkStateSession(client: WhatsAppServer, req: Request) {
    await client.onStateChange((state) => {
      if (!this.isCurrentClient(client)) return;
      emitManager(req.io, client.session, 'status', { status: state });
      req.logger.info(`State Change ${state}: ${client.session}`);
      const conflits = [SocketState.CONFLICT];

      if (conflits.includes(state)) {
        client.useHere();
      }
    });
  }

  async listenMessages(client: WhatsAppServer, req: Request) {
    await client.onMessage(async (message: any) => {
      if (!this.isCurrentClient(client)) return;
      eventEmitter.emit(`mensagem-${client.session}`, client, message);
      callWebHook(client, req, 'onmessage', message);
      if (message.type === 'location')
        client.onLiveLocation(message.sender.id, (location) => {
          if (!this.isCurrentClient(client)) return;
          callWebHook(client, req, 'location', location);
        });
    });

    await client.onAnyMessage(async (message: any) => {
      if (!this.isCurrentClient(client)) return;
      message.session = client.session;

      // #CLAUDE_171
      // onMessage only sees received messages. Messages sent by the session
      // (phone, WhatsApp Web, API) are handed to the Chatwoot client here; it
      // decides what to mirror and drops echoes of replies typed in Chatwoot.
      if (message.fromMe === true)
        eventEmitter.emit(
          `mensagem-propria-${client.session}`,
          client,
          message
        );

      if (message.type === 'sticker') {
        download(message, client, req.logger);
      }

      if (
        req.serverOptions?.websocket?.autoDownload ||
        (req.serverOptions?.webhook?.autoDownload && message.fromMe == false)
      ) {
        await autoDownload(client, req, message);
      }

      if (!this.isCurrentClient(client)) return;
      req.io.emit('received-message', { response: message });
      emitManager(req.io, client.session, 'message', message);
      if (req.serverOptions.webhook.onSelfMessage && message.fromMe)
        callWebHook(client, req, 'onselfmessage', message);
    });

    await client.onIncomingCall(async (call) => {
      if (!this.isCurrentClient(client)) return;
      req.io.emit('incomingcall', call);
      callWebHook(client, req, 'incomingcall', call);
    });
  }

  async listenAcks(client: WhatsAppServer, req: Request) {
    await client.onAck(async (ack) => {
      if (!this.isCurrentClient(client)) return;
      req.io.emit('onack', ack);
      callWebHook(client, req, 'onack', ack);
    });
  }

  async onPresenceChanged(client: WhatsAppServer, req: Request) {
    await client.onPresenceChanged(async (presenceChangedEvent) => {
      if (!this.isCurrentClient(client)) return;
      req.io.emit('onpresencechanged', presenceChangedEvent);
      callWebHook(client, req, 'onpresencechanged', presenceChangedEvent);
    });
  }

  async onCommentMessage(client: WhatsAppServer, req: Request) {
    const commentClient = client as WhatsAppServer & CommentClient;
    if (typeof commentClient.onCommentMessage !== 'function') return;
    await commentClient.onCommentMessage((event: unknown) => {
      req.io.emit('oncommentmessage', event);
      callWebHook(client, req, 'oncommentmessage', event);
    });
  }

  async onReactionMessage(client: WhatsAppServer, req: Request) {
    await client.onReactionMessage(async (reaction: any) => {
      if (!this.isCurrentClient(client)) return;
      req.io.emit('onreactionmessage', reaction);
      callWebHook(client, req, 'onreactionmessage', reaction);
    });
  }

  async onRevokedMessage(client: WhatsAppServer, req: Request) {
    await client.onRevokedMessage(async (response: any) => {
      if (!this.isCurrentClient(client)) return;
      req.io.emit('onrevokedmessage', response);
      callWebHook(client, req, 'onrevokedmessage', response);
    });
  }
  async onPollResponse(client: WhatsAppServer, req: Request) {
    await client.onPollResponse(async (response: any) => {
      if (!this.isCurrentClient(client)) return;
      req.io.emit('onpollresponse', response);
      callWebHook(client, req, 'onpollresponse', response);
    });
  }
  async onLabelUpdated(client: WhatsAppServer, req: Request) {
    await client.onUpdateLabel(async (response: any) => {
      if (!this.isCurrentClient(client)) return;
      req.io.emit('onupdatelabel', response);
      callWebHook(client, req, 'onupdatelabel', response);
    });
  }

  encodeFunction(data: any, webhook: any) {
    data.webhook = webhook;
    return JSON.stringify(data);
  }

  decodeFunction(text: any, client: any) {
    const object = JSON.parse(text);
    if (object.webhook && !client.webhook) client.webhook = object.webhook;
    delete object.webhook;
    return object;
  }

  private isCurrentClient(client: WhatsAppServer): boolean {
    return (
      clientsArray[client.session] === client &&
      !['CLOSED', 'CLOSING', 'ERROR'].includes(client.status)
    );
  }

  getClient(session: any) {
    let client = clientsArray[session];

    if (!client)
      client = clientsArray[session] = {
        status: null,
        session: session,
      } as any;
    return client;
  }
}
