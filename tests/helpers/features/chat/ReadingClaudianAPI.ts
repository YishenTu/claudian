import { type ClaudianAPI, createClaudianAPI } from '@/features/chat/session-messaging/ClaudianAPI';
import type { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';

/** For fixtures that only read: chat views are not modeled, and acting members stay off as they are by default. */
export function createReadingClaudianAPI(messaging: SessionMessagingService): ClaudianAPI {
  return createClaudianAPI(
    messaging,
    {
      openSession: async () => { throw new Error('Chat views are not modeled by this fixture'); },
      openDraft: async () => { throw new Error('Chat views are not modeled by this fixture'); },
      insertComposerText: async () => { throw new Error('Chat views are not modeled by this fixture'); },
    },
    () => ({ allowPluginAPIActions: false }),
  );
}
