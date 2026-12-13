import { getEnvironmentReviewKeysForScope } from '@/core/providers/providerEnvironment';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { SettingsTextEdits } from '@/core/providers/types';
import type { EnvironmentScope } from '@/core/types/settings';
import { t } from '@/i18n/i18n';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';

import { refreshCLIInstallations } from './CLIInstallationSetting';
import { applyEnvironmentEdits, environmentText } from './environmentEdits';
import { EnvSnippetManager } from './EnvSnippetManager';

interface EnvironmentSettingsSectionOptions {
  container: HTMLElement;
  plugin: ProviderHost;
  textEdits: SettingsTextEdits;
  scope: EnvironmentScope;
  heading?: string;
  name: string;
  desc: string;
  placeholder: string;
}

export function renderEnvironmentSettingsSection(
  options: EnvironmentSettingsSectionOptions,
): () => void {
  const {
    container,
    plugin,
    textEdits,
    scope,
    heading,
    name,
    desc,
    placeholder,
  } = options;

  if (heading) {
    new AccessibleSetting(container).setName(heading).setHeading();
  }

  const refreshInstallations = (): void => {
    refreshCLIInstallations(container.closest('.claudian-settings') ?? container);
  };

  let envTextarea: HTMLTextAreaElement;
  const reviewEl = container.createDiv({
    cls: 'claudian-env-review-warning claudian-setting-validation claudian-setting-validation-warning claudian-hidden',
  });

  const updateReviewWarning = () => {
    const reviewKeys = getEnvironmentReviewKeysForScope(envTextarea.value, scope);
    if (reviewKeys.length === 0) {
      reviewEl.toggleClass('claudian-hidden', true);
      reviewEl.empty();
      return;
    }

    reviewEl.setText(t('settings.environmentReview', { names: reviewKeys.join(', ') }));
    reviewEl.toggleClass('claudian-hidden', false);
  };

  new AccessibleSetting(container)
    .setName(name)
    .setDesc(desc)
    .setClass('claudian-settings-textarea')
    .addTextArea((text) => {
      text
        .setPlaceholder(placeholder)
        .setValue(environmentText(plugin, textEdits, scope));
      text.inputEl.rows = 6;
      text.inputEl.cols = 50;
      text.inputEl.addClass('claudian-settings-env-textarea');
      text.inputEl.setAttribute('aria-label', name);
      text.inputEl.addEventListener('input', () => {
        textEdits.editText(scope, text.inputEl.value);
        updateReviewWarning();
      });
      text.inputEl.addEventListener('blur', () => {
        const draft = textEdits.getText(scope);
        if (!draft || draft.phase === 'saving') return;
        void applyEnvironmentEdits(
          plugin, textEdits, [{ scope, envText: draft.value }], 'settings.environmentSaveFailed',
        ).then(changed => { if (changed) refreshInstallations(); });
      });
      envTextarea = text.inputEl;
    });

  updateReviewWarning();

  const envSnippetsContainer = container.createDiv({ cls: 'claudian-env-snippets-container' });
  new EnvSnippetManager(envSnippetsContainer, plugin, scope, textEdits, refreshInstallations);
  return textEdits.onTextSettled(keys => {
    if (!keys.includes(scope)) return;
    const value = environmentText(plugin, textEdits, scope);
    if (envTextarea.value !== value) envTextarea.value = value;
    updateReviewWarning();
  });
}
