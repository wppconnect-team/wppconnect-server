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
