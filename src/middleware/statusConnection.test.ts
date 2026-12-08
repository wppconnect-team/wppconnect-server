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
import statusConnection from './statusConnection';

jest.mock('../util/functions', () => ({
  contactToArray: jest.fn(),
}));

const { contactToArray: mockContactToArray } = jest.requireMock(
  '../util/functions'
) as { contactToArray: jest.Mock };

function makeRequest(body: any) {
  return {
    body,
    client: {
      isConnected: jest.fn().mockResolvedValue(true),
      checkNumberStatus: jest.fn(),
    },
    logger: { error: jest.fn() },
  };
}

function makeResponse() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('statusConnection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not run the phone lookup for a LID recipient', async () => {
    const lid = '267000387@lid';
    mockContactToArray.mockReturnValue([lid]);

    const req = makeRequest({ phone: '267000387', isLid: true });
    const res = makeResponse();
    const next = jest.fn();

    await statusConnection(req as any, res as any, next);

    expect(req.client.checkNumberStatus).not.toHaveBeenCalled();
    expect(req.body.phone).toEqual([lid]);
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('keeps a LID suffix the caller provided without the flag', async () => {
    const lid = '267000387@lid';
    mockContactToArray.mockReturnValue([lid]);

    const req = makeRequest({ phone: lid });
    const res = makeResponse();
    const next = jest.fn();

    await statusConnection(req as any, res as any, next);

    expect(req.client.checkNumberStatus).not.toHaveBeenCalled();
    expect(req.body.phone).toEqual([lid]);
    expect(next).toHaveBeenCalled();
  });

  it('still resolves and rewrites a phone number', async () => {
    mockContactToArray.mockReturnValue(['5511999999999@c.us']);
    const req = makeRequest({ phone: '5511999999999' });
    const res = makeResponse();
    const next = jest.fn();
    req.client.checkNumberStatus.mockResolvedValue({
      numberExists: true,
      id: { _serialized: '5511999999999@c.us' },
    });

    await statusConnection(req as any, res as any, next);

    expect(req.client.checkNumberStatus).toHaveBeenCalledWith(
      '5511999999999@c.us'
    );
    expect(req.body.phone).toEqual(['5511999999999@c.us']);
    expect(next).toHaveBeenCalled();
  });

  it('still rejects a phone number that does not exist', async () => {
    mockContactToArray.mockReturnValue(['5511999999999@c.us']);
    const req = makeRequest({ phone: '5511999999999' });
    const res = makeResponse();
    const next = jest.fn();
    req.client.checkNumberStatus.mockResolvedValue({ numberExists: false });

    await statusConnection(req as any, res as any, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'O número 5511999999999 não existe.',
      })
    );
  });

  it('skips the lookup for groups', async () => {
    const group = '120363000000000000@g.us';
    mockContactToArray.mockReturnValue([group]);
    const req = makeRequest({ phone: '120363000000000000', isGroup: true });
    const res = makeResponse();
    const next = jest.fn();

    await statusConnection(req as any, res as any, next);

    expect(req.client.checkNumberStatus).not.toHaveBeenCalled();
    expect(req.body.phone).toEqual([group]);
    expect(next).toHaveBeenCalled();
  });
});
