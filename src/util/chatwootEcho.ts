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
// Loop prevention between WhatsApp and Chatwoot.
//
// Messages that WPPConnect itself creates in Chatwoot (for example a message
// sent from the phone) carry source_id = "wpp:<whatsapp message id>". Chatwoot
// echoes source_id back in the message_created webhook, so the /chatwoot route
// can recognise them and must not send them to WhatsApp a second time.
export const CHATWOOT_SOURCE_PREFIX = 'wpp:';

export function chatwootSourceId(whatsappMessageId: string): string {
  return `${CHATWOOT_SOURCE_PREFIX}${whatsappMessageId}`;
}

export function isWppOriginated(sourceId: unknown): boolean {
  return (
    typeof sourceId === 'string' && sourceId.startsWith(CHATWOOT_SOURCE_PREFIX)
  );
}

// #CLAUDE_171
// The other direction: a reply typed in Chatwoot is sent to WhatsApp by the
// /chatwoot route, and WhatsApp then reports it back through onAnyMessage as a
// fromMe message. That message must not be mirrored into Chatwoot again.
//
// trackChatwootSend() wraps each send made by the /chatwoot route and keeps the
// resulting WhatsApp ids for a few minutes. onAnyMessage can fire before the
// send promise resolves, so isChatwootEcho() first waits for the sends of that
// session that are still in flight and only then checks the id.
export const CHATWOOT_ECHO_TTL_MS = 5 * 60 * 1000;
export const CHATWOOT_ECHO_MAX_WAIT_MS = 30 * 1000;

const sentIds = new Map<string, number>(); // `${session}|${messageId}` -> expiry
const inFlight = new Map<string, Set<Promise<unknown>>>(); // session -> sends

export function serializedMessageId(id: unknown): string {
  if (typeof id === 'string') return id;
  if (id && typeof id === 'object') {
    const serialized = (id as { _serialized?: unknown })._serialized;
    if (typeof serialized === 'string') return serialized;
  }
  return '';
}

function sweep(now: number): void {
  for (const [key, expiry] of sentIds) if (expiry <= now) sentIds.delete(key);
}

function remember(session: string, messageId: string): void {
  if (!messageId) return;
  const now = Date.now();
  sweep(now);
  sentIds.set(`${session}|${messageId}`, now + CHATWOOT_ECHO_TTL_MS);
}

export function trackChatwootSend<T>(
  session: string,
  send: Promise<T>
): Promise<T> {
  let sends = inFlight.get(session);
  if (!sends) {
    sends = new Set();
    inFlight.set(session, sends);
  }
  const tracked = send.then((result: any) => {
    remember(session, serializedMessageId(result?.id));
    return result;
  });
  const settled = tracked.catch(() => undefined);
  sends.add(settled);
  settled.then(() => {
    sends!.delete(settled);
    if (sends!.size === 0 && inFlight.get(session) === sends)
      inFlight.delete(session);
  });
  return tracked;
}

export async function isChatwootEcho(
  session: string,
  messageId: unknown
): Promise<boolean> {
  const id = serializedMessageId(messageId);
  if (!id) return false;
  const pending = inFlight.get(session);
  if (pending?.size) {
    // A hung send must not hold the mirroring of the user's messages forever.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([...pending]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, CHATWOOT_ECHO_MAX_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }
  const key = `${session}|${id}`;
  const expiry = sentIds.get(key);
  if (expiry === undefined) return false;
  if (expiry <= Date.now()) {
    sentIds.delete(key);
    return false;
  }
  return true;
}

// Test helper.
export function clearChatwootEchoState(): void {
  sentIds.clear();
  inFlight.clear();
}
