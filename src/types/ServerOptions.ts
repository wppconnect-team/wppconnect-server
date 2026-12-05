import { BucketLocationConstraint } from '@aws-sdk/client-s3';
import { CreateConfig } from '@wppconnect-team/wppconnect';

export interface ServerOptions {
  secretKey: string;
  host: string;
  port: number;
  deviceName: string;
  poweredBy: string;
  startAllSession: boolean;
  tokenStoreType: string;
  maxListeners: number;
  customUserDataDir: string;
  webhook: {
    url: string;
    allowedUrls?: string[];
    autoDownload: boolean;
    retryAttempts?: number;
    retryDelay?: number;
    requestTimeout?: number;
    autoDownloadMaxSize?: number;
    uploadS3: boolean;
    readMessage: boolean;
    allUnreadOnStart: boolean;
    listenAcks: boolean;
    onPresenceChanged: boolean;
    onParticipantsChanged: boolean;
    onReactionMessage: boolean;
    onCommentMessage?: boolean;
    onPollResponse: boolean;
    onRevokedMessage: boolean;
    onSelfMessage: boolean;
    ignore: string[];
  };
  websocket: {
    autoDownload: boolean;
    uploadS3: boolean;
  };
  chatwoot?: {
    allowedUrls?: string[];
    sendQrCode?: boolean;
    sendStatus?: boolean;
  };
  archive: {
    enable: boolean;
    waitTime: number;
    daysToArchive: number;
  };
  log: {
    level: string;
    logger: string[];
  };
  createOptions: CreateConfig;
  mapper: {
    enable: boolean;
    prefix: string;
  };
  mediaApi: {
    baseUrl: string | null;
    apiKey: string | null;
    timeoutMs: number;
  };
  resourceMonitor: {
    enable: boolean;
    cacheDuration: number;
    exposeSessionMetrics?: boolean;
    webInterfaceLanguage?: 'en' | 'pt_br';
    historyFile?: string;
    historyInterval?: number;
    historyRetentionDays?: number;
  };
  db: {
    mongodbDatabase: string;
    mongodbCollection: string;
    mongodbUser: string;
    mongodbPassword: string;
    mongodbHost: string;
    mongoIsRemote: boolean;
    mongoURLRemote: string;
    mongodbPort: number;
    redisHost: string;
    redisPort: number;
    redisPassword: string;
    redisDb: string;
    redisPrefix: string;
  };
  aws_s3: {
    region: BucketLocationConstraint | null;
    access_key_id: string | null;
    secret_key: string | null;
    defaultBucketName: string | null;
    endpoint?: string | null;
    forcePathStyle?: boolean | null;
  };
}
