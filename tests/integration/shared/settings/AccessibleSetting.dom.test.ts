/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { within } from '@testing-library/dom';

import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';

afterEach(() => document.body.replaceChildren());

it('associates native controls with distinct visible names and follows name changes', async () => {
  const container = document.body.createDiv();
  const first = new AccessibleSetting(container).setName('Name').addText(() => {});
  new AccessibleSetting(container).setName('Instructions').addTextArea(() => {});
  new AccessibleSetting(container).setName('Mode').addDropdown(control => control.addOption('auto', 'Auto'));
  const ui = within(container);
  const name = ui.getByRole('textbox', { name: 'Name' });
  expect(ui.getByRole('textbox', { name: 'Instructions' })).toBeTruthy();
  expect(ui.getByRole('combobox', { name: 'Mode' })).toBeTruthy();
  first.setName('Display name');
  expect(ui.getByRole('textbox', { name: 'Display name' })).toBe(name);
  expect(await axe(container, {
    runOnly: ['label', 'select-name', 'duplicate-id-aria'],
  })).toHaveNoViolations();
});

it('preserves explicit control names that are more specific than the setting name', async () => {
  const container = document.body.createDiv();
  new AccessibleSetting(container).setName('Path').addText(control => {
    control.inputEl.setAttribute('aria-label', 'CLI path');
  });
  new AccessibleSetting(container).setName('Instructions').addTextArea(control => {
    control.inputEl.setAttribute('aria-label', 'Project instructions');
  });
  new AccessibleSetting(container).setName('Mode').addDropdown(control => {
    control.addOption('auto', 'Auto').selectEl.setAttribute('aria-label', 'Execution mode');
  });
  const ui = within(container);
  expect(ui.getByRole('textbox', { name: 'CLI path' })).toBeTruthy();
  expect(ui.getByRole('textbox', { name: 'Project instructions' })).toBeTruthy();
  expect(ui.getByRole('combobox', { name: 'Execution mode' })).toBeTruthy();
  expect(await axe(container, {
    runOnly: ['label', 'select-name'],
  })).toHaveNoViolations();
});

it('exposes section titles as level-two headings without including descriptions', async () => {
  const container = document.body.createDiv();
  new AccessibleSetting(container).setName('Models').setDesc('Select available models').setHeading();
  expect(within(container).getByRole('heading', { name: 'Models', level: 2 })).toBeTruthy();
  expect(await axe(container, {
    runOnly: ['aria-required-attr', 'aria-valid-attr-value', 'empty-heading'],
  })).toHaveNoViolations();
});
