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
import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import { default as FormData } from 'form-data';
import mime from 'mime-types';

import bufferutils from './bufferutils';
// #CLAUDE_171
import {
  chatwootSourceId,
  isChatwootEcho,
  serializedMessageId,
} from './chatwootEcho';
// import bufferUtils from './bufferutils';
import { eventEmitter } from './sessionUtil';

export default class chatWootClient {
  declare config: any;
  declare session: any;
  declare mobile_name: any;
  declare mobile_number: any;
  declare sender: any;
  declare account_id: any;
  declare inbox_id: any;
  declare api: AxiosInstance;

  constructor(config: any, session: string, allowedUrls: string[] = []) {
    // Return an operator-configured destination, never a session-supplied URL.
    const baseURL = allowedUrls.find((url) => url === config.baseURL);
    if (!baseURL) throw new Error('Chatwoot destination is not allowed');
    const parsed = new URL(baseURL);
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      throw new Error('Invalid Chatwoot destination');
    this.config = { ...config, baseURL };
    this.mobile_name = this.config.mobile_name
      ? this.config.mobile_name
      : `WPPConnect`;
    this.mobile_number = this.config.mobile_number
      ? this.config.mobile_number
      : '5511999999999';
    this.sender = {
      pushname: this.mobile_name,
      id: this.mobile_number,
    };
    this.account_id = this.requireId(this.config.account_id);
    this.inbox_id = this.requireId(this.config.inbox_id);
    this.api = axios.create({
      baseURL: this.config.baseURL,
      maxRedirects: 0,
      headers: {
        'Content-Type': 'application/json;charset=utf-8',
        api_access_token: this.config.token,
      },
    });

    //Aciona o evento do qrcode
    eventEmitter.on(`qrcode-${session}`, (qrCode, urlCode, client) => {
      setTimeout(async () => {
        if (config?.chatwoot?.sendQrCode !== false) {
          this.sendMessage(client, {
            sender: this.sender,
            chatId: this.mobile_number + '@c.us',
            type: 'image',
            timestamp: 'qrcode',
            mimetype: 'image/png',
            caption: 'leia o qrCode',
            qrCode: qrCode.replace('data:image/png;base64,', ''),
          });
        }
      }, 1000);
    });

    //Aciona o evento do status
    eventEmitter.on(`status-${session}`, (client, status) => {
      if (config?.chatwoot?.sendStatus !== false) {
        this.sendMessage(client, {
          sender: this.sender,
          chatId: this.mobile_number + '@c.us',
          body: `wppconnect status: ${status} `,
        });
      }
    });

    //Aciona o evento de mensagem
    eventEmitter.on(`mensagem-${session}`, (client, message) => {
      this.sendMessage(client, message);
    });

    // #CLAUDE_171
    // Messages sent by the session itself (phone, WhatsApp Web, API).
    this.session = session;
    eventEmitter.on(`mensagem-propria-${session}`, (client, message) => {
      this.mirrorSelfMessage(client, message).catch((e) =>
        console.error('Error mirroring self message to Chatwoot:', e)
      );
    });
  }

  // #CLAUDE_171
  // Types that sendMessage knows how to mirror (text + media). Reactions,
  // revokes, notifications, call logs etc. are not messages in Chatwoot.
  static readonly SELF_MESSAGE_TYPES = [
    'chat',
    'image',
    'video',
    'document',
    'ptt',
    'audio',
    'sticker',
  ];

  // #CLAUDE_171
  // Mirrors a fromMe message into Chatwoot so the agent sees the whole chat.
  // Skipped when:
  //   - chatWoot.syncSelfMessages === false
  //   - it is history sync after (re)connecting (isMdHistoryMsg)
  //   - it is the echo of a reply typed in Chatwoot (already there)
  async mirrorSelfMessage(client: any, message: any) {
    if (this.config.syncSelfMessages === false) return;
    if (message?.fromMe !== true || message.isMdHistoryMsg) return;
    if (!chatWootClient.SELF_MESSAGE_TYPES.includes(message.type)) return;
    if (message.type === 'chat' && !message.body) return;
    if (await isChatwootEcho(this.session, message.id)) return;
    return this.sendMessage(client, message);
  }

  private requireId(value: unknown): string {
    const id = String(value);
    if (!/^\d+$/.test(id)) throw new Error('Invalid Chatwoot identifier');
    return id;
  }

  // async sendMessage(client: any, message: any) {
  //   if (message.isGroupMsg || message.chatId.indexOf('@broadcast') > 0) return;
  //   const contact = await this.createContact(message);
  //   const conversation = await this.createConversation(
  //     contact,
  //     message.chatId.split('@')[0]
  //   );

  //   try {
  //     if (
  //       message.type == 'image' ||
  //       message.type == 'video' ||
  //       message.type == 'in' ||
  //       message.type == 'document' ||
  //       message.type == 'ptt' ||
  //       message.type == 'audio' ||
  //       message.type == 'sticker'
  //     ) {
  //       if (message.mimetype == 'image/webp') message.mimetype = 'image/jpeg';
  //       const extension = mime.extension(message.mimetype);
  //       const filename = `${message.timestamp}.${extension}`;
  //       let b64;

  //       if (message.qrCode) b64 = message.qrCode;
  //       else {
  //         const buffer = await client.decryptFile(message);
  //         b64 = await buffer.toString('base64');
  //       }

  //       const mediaData = Buffer.from(b64, 'base64');

  //       // Create a readable stream from the Buffer
  //       const stream = new Readable();
  //       stream.push(mediaData);
  //       stream.push(null); // Signaling the end of the stream

  //       const data = new FormData();
  //       if (message.caption) {
  //         data.append('content', message.caption);
  //       }

  //       data.append('attachments[]', stream, {
  //         filename: filename,
  //         contentType: message.mimetype,
  //       });

  //       data.append('message_type', 'incoming');
  //       data.append('private', 'false');

  //       const configPost = Object.assign(
  //         {},
  //         {
  //           baseURL: this.config.baseURL,
  //           headers: {
  //             'Content-Type': 'application/json;charset=utf-8',
  //             api_access_token: this.config.token,
  //           },
  //         }
  //       );

  //       configPost.headers = { ...configPost.headers, ...data.getHeaders() };
  //       console.log('PRÉ-REQUEST');
  //       const result = await axios.post(
  //         `api/v1/accounts/${this.account_id}/conversations/${conversation.id}/messages`,
  //         data,
  //         configPost
  //       );
  //       console.log('POS-REQUEST');
  //       return result;
  //     } else {
  //       const body = {
  //         content: message.body,
  //         message_type: 'incoming',
  //       };
  //       const { data } = await this.api.post(
  //         `api/v1/accounts/${this.account_id}/conversations/${conversation.id}/messages`,
  //         body
  //       );
  //       return data;
  //     }
  //   } catch (e) {
  //     return null;
  //   }
  // }

  // #CLAUDE_171
  // In a fromMe message the sender is the session itself; the Chatwoot contact
  // is the other side of the chat (message.to / chatId).
  private recipientAsSender(message: any) {
    const id = message.to ?? message.chatId;
    const rawId =
      typeof id == 'object' ? id._serialized ?? `${id.user}@${id.server}` : id;
    const name =
      message.chat?.contact?.formattedName ||
      message.chat?.name ||
      String(rawId).split('@')[0];
    return {
      ...message,
      sender: { id: rawId, isMyContact: false, formattedName: name },
    };
  }

  async sendMessage(client: any, message: any) {
    if (message.isGroupMsg || message.chatId.indexOf('@broadcast') > 0) return;

    // #CLAUDE_171
    // fromMe = sent from the phone (or the API): it goes to Chatwoot as
    // "outgoing" and with source_id "wpp:<id>", so the message_created webhook
    // for it is ignored by the /chatwoot route instead of being sent again.
    const fromMe = message.fromMe === true;
    const messageType = fromMe ? 'outgoing' : 'incoming';
    const whatsappId = serializedMessageId(message.id);
    const sourceId = fromMe && whatsappId ? chatwootSourceId(whatsappId) : '';

    const contact = await this.createContact(
      client,
      fromMe ? this.recipientAsSender(message) : message
    );
    const conversation = await this.createConversation(
      contact,
      message.chatId.split('@')[0]
    );

    try {
      if (
        [
          'image',
          'video',
          'in',
          'document',
          'ptt',
          'audio',
          'sticker',
        ].includes(message.type)
      ) {
        if (message.mimetype === 'image/webp') message.mimetype = 'image/jpeg';
        const extension = mime.extension(message.mimetype);
        const filename = `${message.timestamp}.${extension}`;
        let b64;

        if (message.qrCode) {
          b64 = message.qrCode;
        } else {
          const buffer = await client.decryptFile(message);
          b64 = buffer.toString('base64');
        }

        const mediaData = Buffer.from(b64, 'base64');
        const stream = bufferutils.bufferToReadableStream(mediaData);

        const data = new FormData();
        if (message.caption) {
          data.append('content', message.caption);
        }

        data.append('attachments[]', stream, {
          filename: filename,
          contentType: message.mimetype,
        });

        // #CLAUDE_171
        data.append('message_type', messageType);
        data.append('private', 'false');
        if (sourceId) data.append('source_id', sourceId);

        const configPost: AxiosRequestConfig = {
          baseURL: this.config.baseURL,
          maxRedirects: 0,
          headers: {
            api_access_token: this.config.token,
            ...data.getHeaders(),
          },
        };
        const endpoint = `api/v1/accounts/${
          this.account_id
        }/conversations/${this.requireId(conversation.id)}/messages`;

        const result = await axios.post(endpoint, data, configPost);

        return result;
      } else {
        // #CLAUDE_171
        const body = {
          content: message.body,
          message_type: messageType,
          ...(sourceId ? { source_id: sourceId } : {}),
        };
        const endpoint = `api/v1/accounts/${
          this.account_id
        }/conversations/${this.requireId(conversation.id)}/messages`;

        const { data } = await this.api.post(endpoint, body);
        return data;
      }
    } catch (e) {
      console.error('Error sending message:', e);
      return null;
    }
  }

  async findContact(query: string) {
    try {
      const { data } = await this.api.get(
        `api/v1/accounts/${this.account_id}/contacts/search/`,
        { params: { q: query } }
      );
      return data;
    } catch (e) {
      console.log(e);
      return null;
    }
  }

  async createContact(client: any, message: any) {
    //Get the phone number requesting pnLid from the message sender
    const rawId =
      typeof message.sender.id == 'object'
        ? `${message.sender.id.user}@${message.sender.id.server}`
        : message.sender.id;

    const isLid = rawId.endsWith('@lid');

    let phoneNumber: string | undefined;
    let identifier: string = rawId;

    if (isLid) {
      // If it's a LID, we need to get the corresponding phone number
      // Better to look in contacts settings and find the "real number contact" instead of LID
      // Also saves lid/phoneNumber in the contact identifier for future reference
      try {
        const pnLidData = await client.getPnLidEntry(rawId);
        phoneNumber = pnLidData?.phoneNumber?.id;
        identifier = pnLidData?.lid?._serialized ?? rawId;
      } catch (e) {
        console.log('Error fetching pnLid data:', e);
      }
    } else {
      phoneNumber = rawId.split('@')[0];
      identifier = rawId;
    }

    const body = {
      inbox_id: this.inbox_id,
      name: message.sender.isMyContact
        ? message.sender.formattedName
        : message.sender.pushname || message.sender.formattedName,
      identifier: identifier,
      ...(phoneNumber ? { phone_number: `+${phoneNumber}` } : {}),
    };

    const contact = await this.findContact(phoneNumber ?? identifier);
    if (contact && contact.meta.count > 0) return contact.payload[0];

    try {
      const data = await this.api.post(
        `api/v1/accounts/${this.account_id}/contacts`,
        body
      );
      return data.data.payload.contact;
    } catch (e) {
      console.log(e);
      return null;
    }
  }

  async findConversation(contact: any) {
    try {
      const { data } = await this.api.get(
        `api/v1/accounts/${this.account_id}/contacts/${this.requireId(
          contact.id
        )}/conversations`
      );
      return data.payload.find(
        (e: any) => e.inbox_id == this.inbox_id && e.status != 'resolved'
      );
    } catch (e) {
      console.log(e);
      return null;
    }
  }

  async createConversation(contact: any, source_id: any) {
    const conversation = await this.findConversation(contact);
    if (conversation) return conversation;

    const body = {
      source_id: source_id,
      inbox_id: this.inbox_id,
      contact_id: contact.id,
      status: 'open',
    };

    try {
      const { data } = await this.api.post(
        `api/v1/accounts/${this.account_id}/conversations`,
        body
      );
      return data;
    } catch (e) {
      console.log(e);
      return null;
    }
  }
}
