import type { ProfileSelection } from '@/core/types/Profile';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';
import { describeProfile, profileModels } from '@/shared/profiles/profileOptions';
import type { ModelPickerSettings, ProfileRow } from '@/shared/toolbar/types';

interface ProfileActions {
  scope: 'schedule' | 'chat';
  select?: (profile: ProfileSelection) => Promise<void>;
  reset: (profile: ProfileSelection) => Promise<void>;
  /** Saved schedules can explicitly pin even a value that matches today's profile. */
  adjusted?: boolean;
  lockedProvider?: string | null;
}

/** Resolve models and choices only when opening the panel. */
export function profileRow(host: ChatFeatureHost, id: string | undefined, actions: ProfileActions): ProfileRow | null {
  const profiles = host.profiles.list();
  const current = host.profiles.get(id);
  if (!id && (!profiles.length || !actions.select)) return null;
  return {
    name: current?.name ?? (id ? t('chat.scheduled.unavailable') : undefined),
    scope: actions.scope,
    manage: () => host.openSettings('profiles'),
    panel(settings: ModelPickerSettings) {
      const models = profileModels(host.settings);
      const { select } = actions;
      const options = !select ? [] : profiles.map(profile => {
        const { icon, detail, setup } = describeProfile(host.settings, profile, models);
        return {
          id: profile.id, name: profile.name, providerId: profile.providerId, icon, detail,
          selected: profile.id === id,
          select: setup ? () => select({ ...setup, id: profile.id }) : undefined,
        };
      });
      const locked = !select;
      if (!current) return { options, locked };
      const { setup, model, effort } = describeProfile(host.settings, current, models);
      if (!setup) return { options, locked };
      if (actions.lockedProvider && setup.providerId !== actions.lockedProvider) {
        return { options, locked, hint: t('settings.profiles.otherProvider') };
      }
      const adjusted = actions.adjusted ?? (settings.model !== setup.model || settings.reasoning !== setup.reasoning);
      const label = [model, effort].filter(Boolean).join(' · ');
      return { options, locked, reset: adjusted ? {
        label: t('settings.profiles.reset', { label }),
        run: () => actions.reset({ ...setup, id: current.id }),
      } : undefined };
    },
  };
}
