/** @vitest-environment jsdom */

import { controlChangeSettled } from '@test/helpers/ObsidianHost';
import { settingChoice } from '@test/helpers/settingChoices';
import { fireEvent, within } from '@testing-library/dom';

import { renderHostnameCLIPathSetting } from '@/shared/settings/HostnameCLIPathSetting';
import { renderProviderEnablementSetting } from '@/shared/settings/ProviderEnablementSetting';

describe('provider settings controls', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it('renders enablement state and resynchronizes after callback side effects', async () => {
    const events: string[] = [];
    let persisted = true;
    const container = document.body.createDiv();
    renderProviderEnablementSetting({
      container,
      description: 'Provider-specific description',
      getValue: () => {
        events.push('read');
        return persisted;
      },
      name: 'Enable Test Provider',
      onChange: async (enabled) => {
        events.push(`change:${enabled}`);
        persisted = enabled;
      },
    });
    const enablement = settingChoice(within(container), 'Enable Test Provider');

    expect(enablement.value).toBe('On');
    events.length = 0;

    await enablement.choose('Off');

    expect(events).toEqual(['change:false', 'read']);
    expect(enablement.value).toBe('Off');
  });

  it('shows a choice at once, ignores the one already shown, and restores the committed one after a failed save', async () => {
    const changes: boolean[] = [];
    let fail!: (error: Error) => void;
    const container = document.body.createDiv();
    renderProviderEnablementSetting({
      container,
      description: '',
      getValue: () => true,
      name: 'Enable Test Provider',
      onChange: (enabled) => {
        changes.push(enabled);
        return new Promise((_resolve, reject) => { fail = reject; });
      },
    });
    const enablement = settingChoice(within(container), 'Enable Test Provider');

    await enablement.choose('On');
    const saving = enablement.choose('Off');
    expect(enablement.value).toBe('Off');
    void enablement.choose('Off');
    expect(changes).toEqual([false]);
    fail(new Error('Save failed'));
    await expect(saving).rejects.toThrow('Save failed');
    expect(enablement.value).toBe('On');
  });

  it('renders and edits the current-host CLI path, including clearing', async () => {
    const changes: string[] = [];
    let persistedPath = '/initial/provider';
    const container = document.body.createDiv();
    renderHostnameCLIPathSetting({
      container,
      description: 'Provider-specific CLI description',
      getValue: () => persistedPath,
      name: 'CLI path',
      onChange: async (value) => {
        changes.push(value);
        persistedPath = value;
      },
      placeholder: '/usr/local/bin/provider',
    });
    const text = within(container).getByRole<HTMLInputElement>('textbox', { name: 'CLI path' });

    expect(text.value).toBe('/initial/provider');
    expect(text.placeholder).toBe('/usr/local/bin/provider');
    expect(text.getAttribute('aria-label')).toBe('CLI path');

    fireEvent.input(text, { target: { value: ' /custom/provider ' } });
    await controlChangeSettled(text);
    fireEvent.input(text, { target: { value: '' } });
    await controlChangeSettled(text);

    expect(changes).toEqual(['/custom/provider', '']);
    expect(text.value).toBe('');
  });

  it('validates before callbacks and suppresses duplicate persistence', async () => {
    const events: string[] = [];
    let persistedPath = '/initial/provider';
    const container = document.body.createDiv();
    const control = renderHostnameCLIPathSetting({
      container,
      description: 'Description',
      getValue: () => persistedPath,
      name: 'CLI path',
      onChange: async (value) => {
        events.push(`change:${value}`);
        persistedPath = value;
      },
      placeholder: '/bin/provider',
      validate: (value) => {
        events.push(`validate:${value}`);
        return value.includes('invalid') ? 'Invalid path' : null;
      },
    });
    const text = within(container).getByRole<HTMLInputElement>('textbox', { name: 'CLI path' });
    events.length = 0;

    fireEvent.input(text, { target: { value: '/initial/provider' } });
    await controlChangeSettled(text);
    fireEvent.input(text, { target: { value: '/invalid/provider' } });
    await controlChangeSettled(text);

    expect(events).toEqual([
      'validate:/initial/provider',
      'validate:/invalid/provider',
    ]);
    expect(control.validationEl.textContent).toBe('Invalid path');
    expect(control.validationEl.classList.contains('claudian-hidden')).toBe(false);
    expect(text.classList.contains('claudian-input-error')).toBe(true);
  });

  it('supports disabled CLI controls and dynamic presentation updates', async () => {
    const onChange = vi.fn();
    const container = document.body.createDiv();
    const control = renderHostnameCLIPathSetting({
      container,
      description: 'Initial description',
      disabled: true,
      getValue: () => '',
      name: 'CLI path',
      onChange,
      placeholder: '/bin/provider',
    });
    const text = within(container).getByRole<HTMLInputElement>('textbox', { name: 'CLI path' });

    expect(text.disabled).toBe(true);
    expect(text.getAttribute('aria-disabled')).toBe('true');
    fireEvent.input(text, { target: { value: '/custom/provider' } });
    await controlChangeSettled(text);
    expect(onChange).not.toHaveBeenCalled();

    control.setDisabled(false);
    control.setPlaceholder('/updated/provider');

    expect(text.disabled).toBe(false);
    expect(text.getAttribute('aria-disabled')).toBe('false');
    expect(text.placeholder).toBe('/updated/provider');
    expect(within(container).getByText('Initial description')).toBeDefined();
  });
});
