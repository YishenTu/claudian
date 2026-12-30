import { Setting } from 'obsidian';

let nextNameId = 0;

/** Adds semantics missing from Obsidian's Setting without replacing host controls. */
export class AccessibleSetting extends Setting {
  private nameControl(control: HTMLElement): void {
    if (control.hasAttribute('aria-label') || control.hasAttribute('aria-labelledby')) return;
    this.nameEl.id ||= `claudian-setting-name-${++nextNameId}`;
    control.setAttribute('aria-labelledby', this.nameEl.id);
  }

  override addText(callback: Parameters<Setting['addText']>[0]): this {
    return super.addText(control => {
      callback(control);
      this.nameControl(control.inputEl);
    });
  }

  override addTextArea(callback: Parameters<Setting['addTextArea']>[0]): this {
    return super.addTextArea(control => {
      callback(control);
      this.nameControl(control.inputEl);
    });
  }

  override addDropdown(callback: Parameters<Setting['addDropdown']>[0]): this {
    return super.addDropdown(control => {
      callback(control);
      this.nameControl(control.selectEl);
    });
  }

  override addSlider(callback: Parameters<Setting['addSlider']>[0]): this {
    return super.addSlider(control => {
      callback(control);
      this.nameControl(control.sliderEl);
    });
  }

  override setHeading(level: 2 | 3 = 2): this {
    super.setHeading();
    // Sections sit beneath the host's settings page title, and subsections beneath those.
    this.nameEl.setAttribute('role', 'heading');
    this.nameEl.setAttribute('aria-level', String(level));
    return this;
  }
}
