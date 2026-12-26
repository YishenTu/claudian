/** @vitest-environment jsdom */

import { deferred } from '@test/helpers/async';
import { controlChangeSettled } from '@test/helpers/ObsidianHost';
import { settingChoice } from '@test/helpers/settingChoices';
import { fireEvent, within } from '@testing-library/dom';

import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { addOffOn } from '@/shared/settings/ChoiceSetting';
import { CommittedControls } from '@/shared/settings/CommittedControls';
import { renderHostnameCLIPathSetting } from '@/shared/settings/HostnameCLIPathSetting';

describe('provider settings controls', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it('shows a choice at once, ignores the one already shown, and settles on the committed one with the focus kept', async () => {
    const changes: boolean[] = [];
    let committed = true;
    let save = deferred();
    const container = document.body.createDiv();
    addOffOn(new CommittedControls(), new AccessibleSetting(container).setName('Example'), () => committed, async value => {
      changes.push(value);
      await save.promise;
      committed = value;
    });
    const example = settingChoice(within(container), 'Example');
    expect(example.value).toBe('On');

    await example.choose('On');
    const off = within(example.group).getByRole('button', { name: 'Off' });
    off.focus();
    // Arrow keys must not commit the values they pass, as they would in radios.
    fireEvent.keyDown(off, { key: 'ArrowRight' });
    expect(changes).toEqual([]);
    const refused = example.choose('Off');
    expect(example.value).toBe('Off');
    void example.choose('Off');
    expect(changes).toEqual([false]);
    save.reject(new Error('Save failed'));
    await expect(refused).rejects.toThrow('Save failed');
    expect(example.value).toBe('On');
    expect(document.activeElement).toBe(off);

    save = deferred();
    save.resolve();
    await example.choose('Off');
    expect(changes).toEqual([false, false]);
    expect(example.value).toBe('Off');
    expect(document.activeElement).toBe(off);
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
