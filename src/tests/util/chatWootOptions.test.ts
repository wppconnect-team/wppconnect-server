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
import ChatWootClient from '../../util/chatWootClient';
import CreateSessionUtil from '../../util/createSessionUtil';
import { clientsArray, eventEmitter } from '../../util/sessionUtil';

jest.mock('@wppconnect-team/wppconnect', () => ({
  create: jest.fn().mockResolvedValue({}),
  SocketState: {},
  StatusFind: {},
}));
jest.mock('../../controller/sessionController', () => ({
  download: jest.fn(),
}));
jest.mock('../../util/functions', () => ({}));
jest.mock('../../util/tokenStore/factory', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    createTokenStory: () => ({ getToken: jest.fn(), setToken: jest.fn() }),
  })),
}));

const SESSION = 'chatwoot-options';
const baseURL = 'https://chatwoot.example.test';

describe('Chatwoot notification options', () => {
  let sendMessage: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    sendMessage = jest
      .spyOn(ChatWootClient.prototype, 'sendMessage')
      .mockResolvedValue(null);
  });

  afterEach(() => {
    jest.useRealTimers();
    sendMessage.mockRestore();
    for (const event of ['qrcode', 'status', 'mensagem']) {
      eventEmitter.removeAllListeners(`${event}-${SESSION}`);
    }
    delete (clientsArray as any)[SESSION];
  });

  // Starts a session with the given server options, emits one event of each
  // kind and returns what was forwarded to Chatwoot.
  async function forwarded(chatwoot: Record<string, boolean>) {
    const util = new CreateSessionUtil();
    util.start = jest.fn().mockResolvedValue(undefined);
    await util.createSessionUtil(
      {
        body: { chatWoot: { baseURL, account_id: '1', inbox_id: '2' } },
        serverOptions: {
          createOptions: {},
          webhook: {},
          chatwoot: { allowedUrls: [baseURL], ...chatwoot },
        },
        logger: { info: jest.fn(), error: jest.fn() },
      },
      clientsArray,
      SESSION
    );

    eventEmitter.emit(`qrcode-${SESSION}`, 'cXI=', 'code', {});
    eventEmitter.emit(`status-${SESSION}`, {}, 'inChat');
    eventEmitter.emit(`mensagem-${SESSION}`, {}, { body: 'hello' });
    jest.runAllTimers();

    return sendMessage.mock.calls
      .map(([, message]) =>
        message.qrCode
          ? 'qrcode'
          : message.body.startsWith('wppconnect status')
          ? 'status'
          : 'message'
      )
      .sort();
  }

  it('forwards the QR code and the status by default', async () => {
    expect(await forwarded({})).toEqual(['message', 'qrcode', 'status']);
  });

  it('does not forward the QR code when sendQrCode is false', async () => {
    expect(await forwarded({ sendQrCode: false })).toEqual([
      'message',
      'status',
    ]);
  });

  it('does not forward the status when sendStatus is false', async () => {
    expect(await forwarded({ sendStatus: false })).toEqual([
      'message',
      'qrcode',
    ]);
  });
});
