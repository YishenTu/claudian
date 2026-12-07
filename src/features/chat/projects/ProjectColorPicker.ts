import { isProjectColor, PROJECT_COLORS, type ProjectColor } from '@/core/types';
import { projectColorClass } from '@/features/chat/projects/projectColor';
import { t } from '@/i18n/i18n';

let nextGroupId = 0;

export interface ProjectColorPickerOptions {
  value: ProjectColor | undefined;
  /** The visible label that names the group. */
  labelEl: HTMLElement;
  onChange(color: ProjectColor | undefined): void;
}

/** A project's color as native radio swatches: No color, then the theme colors. The checked radio is the value. */
export class ProjectColorPicker {
  readonly el: HTMLElement;

  constructor(parent: HTMLElement, options: ProjectColorPickerOptions) {
    const groupId = ++nextGroupId;
    options.labelEl.id ||= `claudian-project-color-label-${groupId}`;
    this.el = parent.createDiv({
      cls: 'claudian-project-color-picker',
      attr: { role: 'radiogroup', 'aria-labelledby': options.labelEl.id },
    });
    for (const color of [undefined, ...PROJECT_COLORS]) {
      const input = this.el.createEl('input', {
        cls: color
          ? ['claudian-project-color-swatch', projectColorClass(color)]
          : ['claudian-project-color-swatch', 'claudian-project-color-swatch--none'],
        attr: {
          type: 'radio',
          name: `claudian-project-color-${groupId}`,
          value: color ?? '',
          'aria-label': color ? t(`chat.projects.editor.colors.${color}`) : t('chat.projects.editor.colorNone'),
        },
      });
      input.checked = color === options.value;
      input.addEventListener('change', () => options.onChange(color));
    }
  }

  get value(): ProjectColor | undefined {
    const checked = this.el.querySelector<HTMLInputElement>('input:checked')?.value;
    return isProjectColor(checked) ? checked : undefined;
  }

  setDisabled(disabled: boolean): void {
    for (const input of Array.from(this.el.querySelectorAll('input'))) input.disabled = disabled;
  }
}
