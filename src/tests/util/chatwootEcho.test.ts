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
// #CLAUDE_171
import {
  CHATWOOT_ECHO_MAX_WAIT_MS,
  CHATWOOT_ECHO_TTL_MS,
  chatwootSourceId,
  clearChatwootEchoState,
  isChatwootEcho,
  isWppOriginated,
  trackChatwootSend,
} from '../../util/chatwootEcho';

const ID = 'true_5511999999999@c.us_3EB0ABC';

beforeEach(() => clearChatwootEchoState());
afterEach(() => jest.useRealTimers());

it('marks and recognises messages created by WPPConnect', () => {
  expect(chatwootSourceId(ID)).toBe(`wpp:${ID}`);
  expect(isWppOriginated(chatwootSourceId(ID))).toBe(true);
  expect(isWppOriginated('WAID:x')).toBe(false);
  expect(isWppOriginated(undefined)).toBe(false);
});

it('recognises the WhatsApp echo of a send made from Chatwoot (string and object ids)', async () => {
  await trackChatwootSend('s1', Promise.resolve({ id: ID }));
  expect(await isChatwootEcho('s1', ID)).toBe(true);
  expect(await isChatwootEcho('s1', { _serialized: ID })).toBe(true);
});

it('does not treat other messages or other sessions as echoes', async () => {
  await trackChatwootSend('s1', Promise.resolve({ id: ID }));
  expect(await isChatwootEcho('s1', 'true_other')).toBe(false);
  expect(await isChatwootEcho('s2', ID)).toBe(false);
  expect(await isChatwootEcho('s1', undefined)).toBe(false);
});

it('waits for a send still in flight when the echo arrives first', async () => {
  let resolveSend!: (value: { id: string }) => void;
  const send = trackChatwootSend(
    's1',
    new Promise<{ id: string }>((resolve) => (resolveSend = resolve))
  );
  const check = isChatwootEcho('s1', ID); // onAnyMessage fired before sendText resolved
  resolveSend({ id: ID });
  await send;
  expect(await check).toBe(true);
});

it('a failed send does not block nor mark anything', async () => {
  await expect(
    trackChatwootSend('s1', Promise.reject(new Error('boom')))
  ).rejects.toThrow('boom');
  expect(await isChatwootEcho('s1', ID)).toBe(false);
});

it('forgets ids after the TTL', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  await trackChatwootSend('s1', Promise.resolve({ id: ID }));
  jest.setSystemTime(Date.now() + CHATWOOT_ECHO_TTL_MS + 1);
  expect(await isChatwootEcho('s1', ID)).toBe(false);
});

it('stops waiting for a hung send after the max wait', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  trackChatwootSend('s1', new Promise(() => undefined));
  const check = isChatwootEcho('s1', ID);
  await jest.advanceTimersByTimeAsync(CHATWOOT_ECHO_MAX_WAIT_MS);
  expect(await check).toBe(false);
});
