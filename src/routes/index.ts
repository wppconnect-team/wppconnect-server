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
import { Router } from 'express';
import multer from 'multer';
import swaggerUi from 'swagger-ui-express';

import uploadConfig from '../config/upload';
import * as CatalogController from '../controller/catalogController';
import * as CommentsController from '../controller/commentsController';
import * as CommunityController from '../controller/communityController';
import ContactController from '../controller/contactController';
import * as DeviceController from '../controller/deviceController';
import { encryptSession } from '../controller/encryptController';
import * as GroupController from '../controller/groupController';
import * as LabelsController from '../controller/labelsController';
import * as MediaController from '../controller/mediaController';
import * as MessageController from '../controller/messageController';
import * as MiscController from '../controller/miscController';
import * as NewsletterController from '../controller/newsletterController';
import * as OrderController from '../controller/orderController';
import * as ResourceController from '../controller/resourceController';
import * as SessionController from '../controller/sessionController';
import * as StatusController from '../controller/statusController';
import { sessionManager } from '../core/session/SessionManager';
import { isAdmin } from '../manager/auth';
import verifyToken from '../middleware/auth';
import * as HealthCheck from '../middleware/healthCheck';
import * as prometheusRegister from '../middleware/instrumentation';
import statusConnection from '../middleware/statusConnection';
import swaggerDocument from '../swagger.json';
import { clientsArray } from '../util/sessionUtil';

const upload = multer(uploadConfig as any) as any;
const routes: Router = Router();

routes.get('/api/dashboard/stats', async (req, res) => {
  if (
    !isAdmin(
      req.headers.authorization?.replace(/^Bearer\s+/i, ''),
      req.serverOptions.secretKey
    )
  ) {
    return res.status(401).json({ message: 'Administrator token required' });
  }
  const sessions = await Promise.all(
    sessionManager.list().map(async (handle) => {
      const health = handle.adapter
        ? await handle.adapter.health().catch((error: Error) => ({
            connected: false,
            state: handle.status,
            error: error.message,
          }))
        : { connected: false, state: handle.status };

      return {
        session: handle.name,
        origin: handle.config?.origin ?? 'unknown',
        runtime: 'wppconnect-server',
        provider: handle.providerId,
        status: handle.status,
        health,
        createdAt: new Date(handle.metadata.createdAt).toISOString(),
        updatedAt: new Date(handle.metadata.lastStateChangeAt).toISOString(),
      };
    })
  );

  const registered = new Set(sessions.map((item) => item.session));
  Object.entries(clientsArray as Record<string, any>).forEach(
    ([session, client]) => {
      if (!client || registered.has(session) || client.status == null) return;
      const provider = client.config?.provider ?? 'wppconnect';
      sessions.push({
        session,
        origin: client.config?.origin ?? 'unknown',
        runtime: 'wppconnect-server',
        provider,
        status: client.status,
        health: {
          connected: client.status === 'CONNECTED',
          state: client.status,
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }
  );

  const byProvider = sessions.reduce<Record<string, number>>((acc, item) => {
    acc[item.provider] = (acc[item.provider] || 0) + 1;
    return acc;
  }, {});
  const connected = sessions.filter((item) => item.health?.connected).length;

  res.status(200).json({
    updatedAt: new Date().toISOString(),
    overview: {
      runtime: 'wppconnect-server',
      sessions: sessions.length,
      totalSessions: sessions.length,
      connected,
      disconnected: sessions.length - connected,
      byProvider,
    },
    sessions,
  });
});

// Generate Token
routes.post('/api/:session/:secretkey/generate-token', encryptSession);

// All Sessions
routes.get('/api/:secretkey/show-all-sessions', (_req, res) =>
  res.status(410).json({
    message: 'Use POST /api/show-all-sessions with the x-secret-key header.',
  })
);
routes.get(
  '/api/sessions/resource-usage',
  ResourceController.getAllSessionsResourceUsage
);
routes.post(
  '/api/:secretkey/resource-usage/clear-cache',
  ResourceController.clearResourceCache
);
routes.post(
  '/api/resource-usage/clear-cache',
  ResourceController.clearResourceCache
);
routes.post('/api/show-all-sessions', SessionController.showAllSessions);
routes.post('/api/:secretkey/start-all', SessionController.startAllSessions);

// Sessions
routes.get(
  '/api/:session/resource-usage',
  verifyToken,
  ResourceController.getSessionResourceUsage
);
routes.get(
  '/api/:session/check-connection-session',
  verifyToken,
  SessionController.checkConnectionSession
);
routes.get(
  '/api/:session/get-media-by-message/:messageId',
  verifyToken,
  statusConnection,
  SessionController.getMediaByMessage
);
routes.get(
  '/api/:session/get-platform-from-message/:messageId',
  verifyToken,
  statusConnection,
  DeviceController.getPlatformFromMessage
);
routes.get(
  '/api/:session/qrcode-session',
  verifyToken,
  SessionController.getQrCode
);
routes.post(
  '/api/:session/start-session',
  verifyToken,
  SessionController.startSession
);
routes.post(
  '/api/:session/logout-session',
  verifyToken,
  SessionController.logOutSession
);
routes.post(
  '/api/:session/:secretkey/clear-session-data',
  MiscController.clearSessionData
);
routes.post(
  '/api/:session/close-session',
  verifyToken,
  SessionController.closeSession
);
routes.post(
  '/api/:session/subscribe-presence',
  verifyToken,
  statusConnection,
  SessionController.subscribePresence
);
routes.post(
  '/api/:session/set-online-presence',
  verifyToken,
  statusConnection,
  SessionController.setOnlinePresence
);
routes.post(
  '/api/:session/download-media',
  verifyToken,
  statusConnection,
  SessionController.downloadMediaByMessage
);

// Optional managed Media API adapter. These routes use the WPPConnect Server
// session token for ingress and a separately configured Media API key upstream.
routes.post(
  '/api/:session/media/conversions',
  verifyToken,
  upload.single('file'),
  MediaController.createConversion
);
routes.post(
  '/api/:session/media/transcriptions',
  verifyToken,
  upload.single('file'),
  MediaController.createTranscription
);
routes.get(
  '/api/:session/media/jobs/:jobId',
  verifyToken,
  MediaController.getJob
);

// Messages
routes.post(
  '/api/:session/send-message',
  verifyToken,
  statusConnection,
  MessageController.sendMessage
);
routes.post(
  '/api/:session/edit-message',
  verifyToken,
  statusConnection,
  MessageController.editMessage
);
routes.post(
  '/api/:session/send-image',
  verifyToken,
  upload.single('file'),
  statusConnection,
  MessageController.sendFile
);
routes.post(
  '/api/:session/send-sticker',
  verifyToken,
  upload.single('file'),
  statusConnection,
  MessageController.sendImageAsSticker
);
routes.post(
  '/api/:session/send-sticker-gif',
  verifyToken,
  upload.single('file'),
  statusConnection,
  MessageController.sendImageAsStickerGif
);
routes.post(
  '/api/:session/send-reply',
  verifyToken,
  statusConnection,
  MessageController.replyMessage
);
routes.post(
  '/api/:session/send-file',
  verifyToken,
  upload.single('file'),
  statusConnection,
  MessageController.sendFile
);
routes.post(
  '/api/:session/send-file-base64',
  verifyToken,
  statusConnection,
  MessageController.sendFile
);
routes.post(
  '/api/:session/send-voice',
  verifyToken,
  statusConnection,
  MessageController.sendVoice
);
routes.post(
  '/api/:session/send-voice-base64',
  verifyToken,
  statusConnection,
  MessageController.sendVoice64
);
routes.get(
  '/api/:session/status-session',
  verifyToken,
  SessionController.getSessionState
);
routes.post(
  '/api/:session/send-status',
  verifyToken,
  statusConnection,
  MessageController.sendStatusText
);
routes.post(
  '/api/:session/send-link-preview',
  verifyToken,
  statusConnection,
  MessageController.sendLinkPreview
);
routes.post(
  '/api/:session/send-location',
  verifyToken,
  statusConnection,
  MessageController.sendLocation
);
routes.post(
  '/api/:session/send-mentioned',
  verifyToken,
  statusConnection,
  MessageController.sendMentioned
);
routes.post(
  '/api/:session/send-buttons',
  verifyToken,
  statusConnection,
  MessageController.sendButtons
);
routes.post(
  '/api/:session/send-carousel',
  verifyToken,
  statusConnection,
  MessageController.sendCarousel
);
routes.post(
  '/api/:session/send-list-message',
  verifyToken,
  statusConnection,
  MessageController.sendListMessage
);
routes.post(
  '/api/:session/send-order-message',
  verifyToken,
  statusConnection,
  MessageController.sendOrderMessage
);
routes.post(
  '/api/:session/send-poll-message',
  verifyToken,
  statusConnection,
  MessageController.sendPollMessage
);
routes.post(
  '/api/:session/send-pix-key',
  verifyToken,
  statusConnection,
  MessageController.sendPixMessage
);

// Group
routes.get(
  '/api/:session/all-broadcast-list',
  verifyToken,
  statusConnection,
  GroupController.getAllBroadcastList
);
routes.get(
  '/api/:session/all-groups',
  verifyToken,
  statusConnection,
  GroupController.getAllGroups
);
routes.get(
  '/api/:session/group-members/:groupId',
  verifyToken,
  statusConnection,
  GroupController.getGroupMembers
);
routes.get(
  '/api/:session/common-groups/:wid',
  verifyToken,
  statusConnection,
  GroupController.getCommonGroups
);
routes.get(
  '/api/:session/group-admins/:groupId',
  verifyToken,
  statusConnection,
  GroupController.getGroupAdmins
);
routes.get(
  '/api/:session/group-info/:groupId',
  verifyToken,
  statusConnection,
  GroupController.getGroupInfo
);
routes.get(
  '/api/:session/group-invite-link/:groupId',
  verifyToken,
  statusConnection,
  GroupController.getGroupInviteLink
);
routes.get(
  '/api/:session/group-revoke-link/:groupId',
  verifyToken,
  statusConnection,
  GroupController.revokeGroupInviteLink
);
routes.get(
  '/api/:session/group-members-ids/:groupId',
  verifyToken,
  statusConnection,
  GroupController.getGroupMembersIds
);
routes.post(
  '/api/:session/create-group',
  verifyToken,
  statusConnection,
  GroupController.createGroup
);
routes.post(
  '/api/:session/leave-group',
  verifyToken,
  statusConnection,
  GroupController.leaveGroup
);
routes.post(
  '/api/:session/join-code',
  verifyToken,
  statusConnection,
  GroupController.joinGroupByCode
);
routes.post(
  '/api/:session/add-participant-group',
  verifyToken,
  statusConnection,
  GroupController.addParticipant
);
routes.post(
  '/api/:session/remove-participant-group',
  verifyToken,
  statusConnection,
  GroupController.removeParticipant
);
routes.post(
  '/api/:session/promote-participant-group',
  verifyToken,
  statusConnection,
  GroupController.promoteParticipant
);
routes.post(
  '/api/:session/demote-participant-group',
  verifyToken,
  statusConnection,
  GroupController.demoteParticipant
);
routes.post(
  '/api/:session/group-info-from-invite-link',
  verifyToken,
  statusConnection,
  GroupController.getGroupInfoFromInviteLink
);
routes.post(
  '/api/:session/group-description',
  verifyToken,
  statusConnection,
  GroupController.setGroupDescription
);
routes.post(
  '/api/:session/group-property',
  verifyToken,
  statusConnection,
  GroupController.setGroupProperty
);
routes.post(
  '/api/:session/group-subject',
  verifyToken,
  statusConnection,
  GroupController.setGroupSubject
);
routes.post(
  '/api/:session/messages-admins-only',
  verifyToken,
  statusConnection,
  GroupController.setMessagesAdminsOnly
);
routes.post(
  '/api/:session/group-pic',
  verifyToken,
  upload.single('file'),
  statusConnection,
  GroupController.setGroupProfilePic
);
routes.post(
  '/api/:session/change-privacy-group',
  verifyToken,
  statusConnection,
  GroupController.changePrivacyGroup
);

// Chat
routes.get(
  '/api/:session/all-chats',
  verifyToken,
  statusConnection,
  DeviceController.getAllChats
);
routes.post(
  '/api/:session/list-chats',
  verifyToken,
  statusConnection,
  DeviceController.listChats
);

routes.get(
  '/api/:session/all-chats-archived',
  verifyToken,
  statusConnection,
  DeviceController.getAllChatsArchiveds
);
routes.get(
  '/api/:session/all-chats-with-messages',
  verifyToken,
  statusConnection,
  DeviceController.getAllChatsWithMessages
);
routes.get(
  '/api/:session/all-messages-in-chat/:phone',
  verifyToken,
  statusConnection,
  DeviceController.getAllMessagesInChat
);
routes.get(
  '/api/:session/all-new-messages',
  verifyToken,
  statusConnection,
  DeviceController.getAllNewMessages
);
routes.get(
  '/api/:session/unread-messages',
  verifyToken,
  statusConnection,
  DeviceController.getUnreadMessages
);
routes.get(
  '/api/:session/all-unread-messages',
  verifyToken,
  statusConnection,
  DeviceController.getAllUnreadMessages
);
routes.get(
  '/api/:session/chat-by-id/:phone',
  verifyToken,
  statusConnection,
  DeviceController.getChatById
);
routes.get(
  '/api/:session/message-by-id/:messageId',
  verifyToken,
  statusConnection,
  DeviceController.getMessageById
);
routes.get(
  '/api/:session/chat-is-online/:phone',
  verifyToken,
  statusConnection,
  DeviceController.getChatIsOnline
);
routes.get(
  '/api/:session/last-seen/:phone',
  verifyToken,
  statusConnection,
  DeviceController.getLastSeen
);
routes.get(
  '/api/:session/list-mutes/:type',
  verifyToken,
  statusConnection,
  DeviceController.getListMutes
);
routes.get(
  '/api/:session/load-messages-in-chat/:phone',
  verifyToken,
  statusConnection,
  DeviceController.loadAndGetAllMessagesInChat
);
routes.get(
  '/api/:session/get-messages/:phone',
  verifyToken,
  statusConnection,
  DeviceController.getMessages
);

routes.post(
  '/api/:session/archive-chat',
  verifyToken,
  statusConnection,
  DeviceController.archiveChat
);
routes.post(
  '/api/:session/archive-all-chats',
  verifyToken,
  statusConnection,
  DeviceController.archiveAllChats
);
routes.post(
  '/api/:session/clear-chat',
  verifyToken,
  statusConnection,
  DeviceController.clearChat
);
routes.post(
  '/api/:session/clear-all-chats',
  verifyToken,
  statusConnection,
  DeviceController.clearAllChats
);
routes.post(
  '/api/:session/delete-chat',
  verifyToken,
  statusConnection,
  DeviceController.deleteChat
);
routes.post(
  '/api/:session/delete-all-chats',
  verifyToken,
  statusConnection,
  DeviceController.deleteAllChats
);
routes.post(
  '/api/:session/delete-message',
  verifyToken,
  statusConnection,
  DeviceController.deleteMessage
);
routes.post(
  '/api/:session/react-message',
  verifyToken,
  statusConnection,
  DeviceController.reactMessage
);
routes.post(
  '/api/:session/forward-messages',
  verifyToken,
  statusConnection,
  DeviceController.forwardMessages
);
routes.post(
  '/api/:session/mark-unseen',
  verifyToken,
  statusConnection,
  DeviceController.markUnseenMessage
);
routes.post(
  '/api/:session/pin-chat',
  verifyToken,
  statusConnection,
  DeviceController.pinChat
);
routes.post(
  '/api/:session/contact-vcard',
  verifyToken,
  statusConnection,
  DeviceController.sendContactVcard
);
routes.post(
  '/api/:session/send-mute',
  verifyToken,
  statusConnection,
  DeviceController.sendMute
);
routes.post(
  '/api/:session/send-seen',
  verifyToken,
  statusConnection,
  DeviceController.sendSeen
);
routes.post(
  '/api/:session/chat-state',
  verifyToken,
  statusConnection,
  DeviceController.setChatState
);
routes.post(
  '/api/:session/temporary-messages',
  verifyToken,
  statusConnection,
  DeviceController.setTemporaryMessages
);
routes.post(
  '/api/:session/typing',
  verifyToken,
  statusConnection,
  DeviceController.setTyping
);
routes.post(
  '/api/:session/recording',
  verifyToken,
  statusConnection,
  DeviceController.setRecording
);
routes.post(
  '/api/:session/star-message',
  verifyToken,
  statusConnection,
  DeviceController.starMessage
);
routes.get(
  '/api/:session/reactions/:id',
  verifyToken,
  statusConnection,
  DeviceController.getReactions
);
routes.get(
  '/api/:session/votes/:id',
  verifyToken,
  statusConnection,
  DeviceController.getVotes
);
routes.post(
  '/api/:session/reject-call',
  verifyToken,
  statusConnection,
  DeviceController.rejectCall
);
routes.post(
  '/api/:session/enable-call-interface',
  verifyToken,
  statusConnection,
  DeviceController.enableCallInterface
);
routes.post(
  '/api/:session/accept-call',
  verifyToken,
  statusConnection,
  DeviceController.acceptCall
);
routes.post(
  '/api/:session/end-call',
  verifyToken,
  statusConnection,
  DeviceController.endCall
);
routes.post(
  '/api/:session/offer-call',
  verifyToken,
  statusConnection,
  DeviceController.offerCall
);
routes.post(
  '/api/:session/start-incoming-call-audio',
  verifyToken,
  statusConnection,
  DeviceController.startIncomingCallAudio
);
routes.post(
  '/api/:session/call-media-ticket',
  verifyToken,
  statusConnection,
  DeviceController.createCallMediaTicket
);
routes.post(
  '/api/:session/stop-call-media',
  verifyToken,
  statusConnection,
  DeviceController.stopCallMedia
);

// Catalog
routes.get(
  '/api/:session/get-products',
  verifyToken,
  statusConnection,
  CatalogController.getProducts
);
routes.get(
  '/api/:session/get-product-by-id',
  verifyToken,
  statusConnection,
  CatalogController.getProductById
);
routes.post(
  '/api/:session/add-product',
  verifyToken,
  statusConnection,
  CatalogController.addProduct
);
routes.post(
  '/api/:session/edit-product',
  verifyToken,
  statusConnection,
  CatalogController.editProduct
);
routes.post(
  '/api/:session/del-products',
  verifyToken,
  statusConnection,
  CatalogController.delProducts
);
routes.post(
  '/api/:session/change-product-image',
  verifyToken,
  statusConnection,
  CatalogController.changeProductImage
);
routes.post(
  '/api/:session/add-product-image',
  verifyToken,
  statusConnection,
  CatalogController.addProductImage
);
routes.post(
  '/api/:session/remove-product-image',
  verifyToken,
  statusConnection,
  CatalogController.removeProductImage
);
routes.get(
  '/api/:session/get-collections',
  verifyToken,
  statusConnection,
  CatalogController.getCollections
);
routes.post(
  '/api/:session/create-collection',
  verifyToken,
  statusConnection,
  CatalogController.createCollection
);
routes.post(
  '/api/:session/edit-collection',
  verifyToken,
  statusConnection,
  CatalogController.editCollection
);
routes.post(
  '/api/:session/del-collection',
  verifyToken,
  statusConnection,
  CatalogController.deleteCollection
);
routes.post(
  '/api/:session/send-link-catalog',
  verifyToken,
  statusConnection,
  CatalogController.sendLinkCatalog
);
routes.post(
  '/api/:session/set-product-visibility',
  verifyToken,
  statusConnection,
  CatalogController.setProductVisibility
);
routes.post(
  '/api/:session/set-cart-enabled',
  verifyToken,
  statusConnection,
  CatalogController.updateCartEnabled
);

// Status
routes.post(
  '/api/:session/send-text-storie',
  verifyToken,
  statusConnection,
  StatusController.sendTextStorie
);
routes.post(
  '/api/:session/send-image-storie',
  verifyToken,
  upload.single('file'),
  statusConnection,
  StatusController.sendImageStorie
);
routes.post(
  '/api/:session/send-video-storie',
  verifyToken,
  upload.single('file'),
  statusConnection,
  StatusController.sendVideoStorie
);

// Labels
routes.post(
  '/api/:session/add-new-label',
  verifyToken,
  statusConnection,
  LabelsController.addNewLabel
);
routes.post(
  '/api/:session/add-or-remove-label',
  verifyToken,
  statusConnection,
  LabelsController.addOrRemoveLabels
);
routes.get(
  '/api/:session/get-all-labels',
  verifyToken,
  statusConnection,
  LabelsController.getAllLabels
);
routes.put(
  '/api/:session/delete-all-labels',
  verifyToken,
  statusConnection,
  LabelsController.deleteAllLabels
);
routes.put(
  '/api/:session/delete-label/:id',
  verifyToken,
  statusConnection,
  LabelsController.deleteLabel
);

// Contact
routes.get(
  '/api/:session/check-number-status/:phone',
  verifyToken,
  statusConnection,
  DeviceController.checkNumberStatus
);
routes.get(
  '/api/:session/all-contacts',
  verifyToken,
  statusConnection,
  DeviceController.getAllContacts
);
routes.get(
  '/api/:session/contact/:phone',
  verifyToken,
  statusConnection,
  DeviceController.getContact
);
routes.get(
  '/api/:session/contact/pn-lid/:pnLid',
  verifyToken,
  statusConnection,
  ContactController.getContactPnLid
);
routes.get(
  '/api/:session/profile/:phone',
  verifyToken,
  statusConnection,
  DeviceController.getNumberProfile
);
routes.get(
  '/api/:session/profile-pic/:phone',
  verifyToken,
  statusConnection,
  DeviceController.getProfilePicFromServer
);
routes.get(
  '/api/:session/profile-status/:phone',
  verifyToken,
  statusConnection,
  DeviceController.getStatus
);

// Blocklist
routes.get(
  '/api/:session/blocklist',
  verifyToken,
  statusConnection,
  DeviceController.getBlockList
);
routes.post(
  '/api/:session/block-contact',
  verifyToken,
  statusConnection,
  DeviceController.blockContact
);
routes.post(
  '/api/:session/unblock-contact',
  verifyToken,
  statusConnection,
  DeviceController.unblockContact
);

// Device
routes.get(
  '/api/:session/get-battery-level',
  verifyToken,
  statusConnection,
  DeviceController.getBatteryLevel
);
routes.get(
  '/api/:session/host-device',
  verifyToken,
  statusConnection,
  DeviceController.getHostDevice
);
routes.get(
  '/api/:session/get-phone-number',
  verifyToken,
  statusConnection,
  DeviceController.getPhoneNumber
);

// Profile
routes.post(
  '/api/:session/set-profile-pic',
  verifyToken,
  upload.single('file'),
  statusConnection,
  DeviceController.setProfilePic
);
routes.post(
  '/api/:session/profile-status',
  verifyToken,
  statusConnection,
  DeviceController.setProfileStatus
);
routes.post(
  '/api/:session/change-username',
  verifyToken,
  statusConnection,
  DeviceController.setProfileName
);

// Business
routes.post(
  '/api/:session/edit-business-profile',
  verifyToken,
  statusConnection,
  SessionController.editBusinessProfile
);
routes.get(
  '/api/:session/get-business-profiles-products',
  verifyToken,
  statusConnection,
  OrderController.getBusinessProfilesProducts
);
routes.get(
  '/api/:session/get-order-by-messageId/:messageId',
  verifyToken,
  statusConnection,
  OrderController.getOrderbyMsg
);
routes.get('/api/:secretkey/backup-sessions', (_req, res) =>
  res.status(410).json({
    message: 'Use POST /api/backup-sessions with the x-secret-key header.',
  })
);
routes.post('/api/backup-sessions', MiscController.backupAllSessions);
routes.post(
  '/api/:secretkey/restore-sessions',
  upload.single('file'),
  MiscController.restoreAllSessions
);
routes.get(
  '/api/:session/take-screenshot',
  verifyToken,
  statusConnection,
  MiscController.takeScreenshot
);
routes.post(
  '/api/:session/set-limit',
  verifyToken,
  statusConnection,
  MiscController.setLimit
);

// Community announcement replies
routes.get(
  '/api/:session/message-comments/:messageId',
  verifyToken,
  statusConnection,
  CommentsController.getComments
);
routes.post(
  '/api/:session/message-comments/:messageId',
  verifyToken,
  statusConnection,
  CommentsController.sendCommentMessage
);

//Communitys
routes.post(
  '/api/:session/create-community',
  verifyToken,
  statusConnection,
  CommunityController.createCommunity
);
routes.post(
  '/api/:session/deactivate-community',
  verifyToken,
  statusConnection,
  CommunityController.deactivateCommunity
);
routes.post(
  '/api/:session/add-community-subgroup',
  verifyToken,
  statusConnection,
  CommunityController.addSubgroupsCommunity
);
routes.post(
  '/api/:session/remove-community-subgroup',
  verifyToken,
  statusConnection,
  CommunityController.removeSubgroupsCommunity
);
routes.post(
  '/api/:session/promote-community-participant',
  verifyToken,
  statusConnection,
  CommunityController.promoteCommunityParticipant
);
routes.post(
  '/api/:session/demote-community-participant',
  verifyToken,
  statusConnection,
  CommunityController.demoteCommunityParticipant
);
routes.get(
  '/api/:session/community-participants/:id',
  verifyToken,
  statusConnection,
  CommunityController.getCommunityParticipants
);

routes.post(
  '/api/:session/newsletter',
  verifyToken,
  statusConnection,
  NewsletterController.createNewsletter
);
routes.put(
  '/api/:session/newsletter/:id',
  verifyToken,
  statusConnection,
  NewsletterController.editNewsletter
);

routes.delete(
  '/api/:session/newsletter/:id',
  verifyToken,
  statusConnection,
  NewsletterController.destroyNewsletter
);
routes.post(
  '/api/:session/mute-newsletter/:id',
  verifyToken,
  statusConnection,
  NewsletterController.muteNewsletter
);

routes.post('/api/:session/chatwoot', verifyToken, DeviceController.chatWoot);

// Api Doc
routes.use('/api-docs', swaggerUi.serve as any);
routes.get('/api-docs', swaggerUi.setup(swaggerDocument) as any);

//k8s
routes.get('/healthz', HealthCheck.healthz);
routes.get('/unhealthy', HealthCheck.unhealthy);

//Metrics Prometheus

routes.get('/metrics', prometheusRegister.metrics);

export default routes;
