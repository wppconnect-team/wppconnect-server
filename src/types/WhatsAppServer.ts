import { Whatsapp } from '@wppconnect-team/wppconnect';

import type chatWootClient from '../util/chatWootClient';

export interface WhatsAppServer extends Whatsapp {
  urlcode: string;
  status: string;
  _chatWootClient?: chatWootClient;
}
