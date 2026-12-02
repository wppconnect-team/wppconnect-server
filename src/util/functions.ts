/*
 * Copyright 2023 WPPConnect Team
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
import {
  CreateBucketCommand,
  PutObjectCommand,
  PutPublicAccessBlockCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import api from 'axios';
import Crypto from 'crypto';
import { Request } from 'express';
import fs from 'fs';
import mimetypes from 'mime-types';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import config from '../config';
import { convert } from '../mapper/index';
import { ServerOptions } from '../types/ServerOptions';
import { bucketAlreadyExists } from './bucketAlreadyExists';

let mime: any, crypto: any; //, aws: any;
if (config.webhook.uploadS3) {
  mime = config.webhook.uploadS3 ? mimetypes : null;
  crypto = config.webhook.uploadS3 ? Crypto : null;
}
if (config?.websocket?.uploadS3) {
  mime = config.websocket.uploadS3 ? mimetypes : null;
  crypto = config.websocket.uploadS3 ? Crypto : null;
}

export function callSocket(req: any, event: string | string[], data: any) {
  event = Array.isArray(event) ? event : [event];
  const session = req?.session || data?.session;

  const listeners = req.io?.sockets?.adapter?.rooms?.get(session)?.size || 0;

  if (listeners == 0) return;
  for (const evt of event) {
    req.io.to(session).emit(evt, data);
  }
  return;
}

// Identifier suffixes the server is able to produce. A suffix supplied by the
// caller is authoritative: WhatsApp already resolves LID identifiers, so
// dropping it and re-deriving the domain rewrites them as phone numbers.
const CONTACT_DOMAINS = ['c.us', 'g.us', 'lid', 'newsletter'];

/**
 * Splits an identifier into its local part and, when recognized, its domain.
 */
function splitContact(contact: string) {
  const [local, domain] = contact.split('@');
  return { local, domain: CONTACT_DOMAINS.includes(domain) ? domain : '' };
}

function splitDelimited(value: string): string[] {
  const parts = value.split(/[,;]/);
  return parts.map((part, index) => {
    if (index > 0) part = part.trimStart();
    if (index < parts.length - 1) part = part.trimEnd();
    return part;
  });
}

export function contactToArray(
  number: any,
  isGroup?: boolean,
  isNewsletter?: boolean,
  isLid?: boolean
) {
  const localArr: any = [];
  const arrContacts = Array.isArray(number) ? number : splitDelimited(number);

  for (const contact of arrContacts) {
    const { local, domain } = splitContact(contact);
    // Group and newsletter identifiers are numeric-only; other contacts also
    // accept formatted numbers such as "+55 (11) 99999-9999".
    const normalized =
      isGroup || isNewsletter ? local : local?.replace(/[^\w ]/g, '');
    if (normalized !== '') {
      // An explicit flag wins, then a suffix the caller already provided, and
      // only then the length heuristic that guesses LID from a bare number.
      const suffix = isGroup
        ? 'g.us'
        : isNewsletter
        ? 'newsletter'
        : isLid
        ? 'lid'
        : domain || (normalized.length > 14 ? 'lid' : 'c.us');
      localArr.push(`${normalized}@${suffix}`);
    }
  }

  return localArr;
}

export function groupToArray(group: any) {
  const localArr: any = [];
  if (Array.isArray(group)) {
    for (let contact of group) {
      contact = contact.split('@')[0];
      if (contact !== '') (localArr as any).push(`${contact}@g.us`);
    }
  } else {
    const arrContacts = splitDelimited(group);
    for (let contact of arrContacts) {
      contact = contact.split('@')[0];
      if (contact !== '') (localArr as any).push(`${contact}@g.us`);
    }
  }

  return localArr;
}

export function groupNameToArray(group: any) {
  const localArr: any = [];
  if (Array.isArray(group)) {
    for (const contact of group) {
      if (contact !== '') (localArr as any).push(`${contact}`);
    }
  } else {
    const arrContacts = splitDelimited(group);
    for (const contact of arrContacts) {
      if (contact !== '') (localArr as any).push(`${contact}`);
    }
  }

  return localArr;
}

export async function callWebHook(
  client: any,
  req: Request,
  event: any,
  data: any
) {
  const requestedWebhook = client?.config.webhook;
  const configured = req.serverOptions.webhook;
  // Session configuration can select only destinations explicitly configured
  // by the server operator. Return the trusted configuration value itself.
  const webhook = requestedWebhook
    ? [configured.url, ...(configured.allowedUrls || [])].find(
        (url) => url === requestedWebhook
      )
    : configured.url;
  if (requestedWebhook && !webhook) {
    req.logger.warn('Session webhook URL is not in the configured allowlist.');
    return;
  }
  if (webhook) {
    if (
      req.serverOptions.webhook?.ignore &&
      (req.serverOptions.webhook.ignore.includes(event) ||
        req.serverOptions.webhook.ignore.includes(data?.from) ||
        req.serverOptions.webhook.ignore.includes(data?.type))
    )
      return;
    if (req.serverOptions.webhook.autoDownload)
      await autoDownload(client, req, data);
    try {
      const chatId =
        data.from ||
        data.chatId ||
        (data.chatId ? data.chatId._serialized : null);
      data = Object.assign({ event: event, session: client.session }, data);
      if (req.serverOptions.mapper.enable)
        data = await convert(req.serverOptions.mapper.prefix, data);
      const options = req.serverOptions.webhook;
      const attempts = webhookNumber(options.retryAttempts, 3, 1, 10);
      const delay = webhookNumber(options.retryDelay, 5000, 0, 60000);
      const timeout = webhookNumber(options.requestTimeout, 30000, 1, 120000);
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          await api.post(webhook, data, { timeout });
        } catch (error) {
          const code =
            error && typeof error === 'object' && 'code' in error
              ? error.code
              : undefined;
          const transient =
            !(
              error &&
              typeof error === 'object' &&
              'response' in error &&
              error.response
            ) &&
            typeof code === 'string' &&
            [
              'ECONNREFUSED',
              'ETIMEDOUT',
              'ECONNABORTED',
              'ECONNRESET',
              'EAI_AGAIN',
            ].includes(code);
          if (!transient || attempt + 1 === attempts) {
            req.logger.warn('Error calling Webhook.', error);
            return;
          }
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(delay * 2 ** attempt, 60000))
          );
          continue;
        }
        try {
          const events = ['unreadmessages', 'onmessage'];
          if (events.includes(event) && options.readMessage) {
            await client.sendSeen(chatId);
          }
        } catch (error) {
          req.logger.warn('Error marking webhook message as read.', error);
        }
        return;
      }
    } catch (e) {
      req.logger.error(e);
    }
  }
}

function webhookNumber(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
}

export async function autoDownload(client: any, req: any, message: any) {
  try {
    if (message && (message['mimetype'] || message.isMedia || message.isMMS)) {
      const uploadS3 =
        req.serverOptions.webhook.uploadS3 ||
        req.serverOptions?.websocket?.uploadS3;
      // Inlined base64 grows the payload ~33% over the file size, so large
      // media can exceed the receiver's body limit and the event is lost.
      const maxSize = req.serverOptions?.webhook?.autoDownloadMaxSize;
      if (!uploadS3 && maxSize > 0 && message.size > maxSize) {
        message.autoDownloadSkipped = true;
        return;
      }
      const mediaUrl = message.clientUrl || message.deprecatedMms3Url;
      let buffer: Buffer;
      if (mediaUrl) {
        buffer = await client.decryptFile(message);
      } else {
        if (typeof message.id !== 'string' || !message.id) {
          throw new Error('Cannot download media without a URL or message ID.');
        }
        const media = await client.downloadMedia(message.id);
        buffer = Buffer.from(
          media.replace(/^data:[^,]*;base64,/, ''),
          'base64'
        );
        if (!buffer.length) {
          throw new Error('The WhatsApp session returned no media data.');
        }
      }
      if (uploadS3) {
        const hashName = crypto.randomBytes(24).toString('hex');

        if (
          !config?.aws_s3?.region ||
          !config?.aws_s3?.access_key_id ||
          !config?.aws_s3?.secret_key
        )
          throw new Error('Please, configure your aws configs');
        const s3Client = new S3Client({
          region: config?.aws_s3?.region,
          endpoint: config?.aws_s3?.endpoint || undefined,
          forcePathStyle: config?.aws_s3?.forcePathStyle || undefined,
        });
        let bucketName = config?.aws_s3?.defaultBucketName
          ? config?.aws_s3?.defaultBucketName
          : client.session;
        bucketName = bucketName
          .normalize('NFD')
          .replace(/[\u0300-\u036f]|[— _.,?!]/g, '')
          .toLowerCase();
        bucketName =
          bucketName.length < 3
            ? bucketName +
              `${Math.floor(Math.random() * (999 - 100 + 1)) + 100}`
            : bucketName;
        const fileName = `${
          config.aws_s3.defaultBucketName ? client.session + '/' : ''
        }${hashName}.${mime.extension(message.mimetype)}`;

        if (
          !config.aws_s3.defaultBucketName &&
          !(await bucketAlreadyExists(bucketName))
        ) {
          await s3Client.send(
            new CreateBucketCommand({
              Bucket: bucketName,
              ObjectOwnership: 'ObjectWriter',
            })
          );
          await s3Client.send(
            new PutPublicAccessBlockCommand({
              Bucket: bucketName,
              PublicAccessBlockConfiguration: {
                BlockPublicAcls: false,
                IgnorePublicAcls: false,
                BlockPublicPolicy: false,
              },
            })
          );
        }

        await s3Client.send(
          new PutObjectCommand({
            Bucket: bucketName,
            Key: fileName,
            Body: buffer,
            ContentType: message.mimetype,
            ACL: 'public-read',
          })
        );

        message.fileUrl = `https://${bucketName}.s3.amazonaws.com/${fileName}`;
      } else {
        message.body = await buffer.toString('base64');
      }
    }
  } catch (e) {
    req.logger.error(e);
  }
}

export async function startAllSessions(config: any, logger: any) {
  try {
    await api.post(
      `${config.host}:${config.port}/api/${config.secretKey}/start-all`
    );
  } catch (e) {
    logger.error(e);
  }
}

export async function startHelper(client: any, req: any) {
  if (req.serverOptions.webhook.allUnreadOnStart) await sendUnread(client, req);

  if (req.serverOptions.archive.enable) await archive(client, req);
}

async function sendUnread(client: any, req: any) {
  req.logger.info(`${client.session} : Inicio enviar mensagens não lidas`);

  try {
    const chats = await client.getAllChatsWithMessages(true);

    if (chats && chats.length > 0) {
      for (let i = 0; i < chats.length; i++)
        for (let j = 0; j < chats[i].msgs.length; j++) {
          callWebHook(client, req, 'unreadmessages', chats[i].msgs[j]);
        }
    }

    req.logger.info(`${client.session} : Fim enviar mensagens não lidas`);
  } catch (ex) {
    req.logger.error(ex);
  }
}

async function archive(client: any, req: any) {
  async function sleep(time: number) {
    return new Promise((resolve) => setTimeout(resolve, time * 10));
  }

  req.logger.info(`${client.session} : Inicio arquivando chats`);

  try {
    let chats = await client.getAllChats();
    if (chats && Array.isArray(chats) && chats.length > 0) {
      chats = chats.filter((c) => !c.archive);
    }
    if (chats && Array.isArray(chats) && chats.length > 0) {
      for (let i = 0; i < chats.length; i++) {
        const date = new Date(chats[i].t * 1000);

        if (DaysBetween(date) > req.serverOptions.archive.daysToArchive) {
          await client.archiveChat(
            chats[i].id.id || chats[i].id._serialized,
            true
          );
          await sleep(
            Math.floor(Math.random() * req.serverOptions.archive.waitTime + 1)
          );
        }
      }
    }
    req.logger.info(`${client.session} : Fim arquivando chats`);
  } catch (ex) {
    req.logger.error(ex);
  }
}

function DaysBetween(StartDate: Date) {
  const endDate = new Date();
  // The number of milliseconds in all UTC days (no DST)
  const oneDay = 1000 * 60 * 60 * 24;

  // A day in UTC always lasts 24 hours (unlike in other time formats)
  const start = Date.UTC(
    endDate.getFullYear(),
    endDate.getMonth(),
    endDate.getDate()
  );
  const end = Date.UTC(
    StartDate.getFullYear(),
    StartDate.getMonth(),
    StartDate.getDate()
  );

  // so it's safe to divide by 24 hours
  return (start - end) / oneDay;
}

export function createFolders() {
  const __dirname = path.resolve(path.dirname(''));
  const dirFiles = path.resolve(__dirname, 'WhatsAppImages');
  if (!fs.existsSync(dirFiles)) {
    fs.mkdirSync(dirFiles);
  }

  const dirUpload = path.resolve(__dirname, 'uploads');
  if (!fs.existsSync(dirUpload)) {
    fs.mkdirSync(dirUpload);
  }
}

export function strToBool(s: string) {
  return /^(true|1)$/i.test(s);
}

export function getIPAddress() {
  const interfaces = os.networkInterfaces();
  for (const devName in interfaces) {
    const iface: any = interfaces[devName];
    for (let i = 0; i < iface.length; i++) {
      const alias = iface[i];
      if (
        alias.family === 'IPv4' &&
        alias.address !== '127.0.0.1' &&
        !alias.internal
      )
        return alias.address;
    }
  }
  return '0.0.0.0';
}

export function setMaxListners(serverOptions: ServerOptions) {
  if (serverOptions && Number.isInteger(serverOptions.maxListeners)) {
    process.setMaxListeners(serverOptions.maxListeners);
  }
}

export const unlinkAsync = promisify(fs.unlink);

export function createCatalogLink(session: any) {
  const [wid] = session.split('@');
  return `https://wa.me/c/${wid}`;
}
