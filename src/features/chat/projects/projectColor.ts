import { PROJECT_COLORS, type ProjectColor } from '@/core/types';

const TINTED_CLASS = 'claudian-project-tinted';

/** Sets `--claudian-project-color` to the theme color. */
export function projectColorClass(color: ProjectColor): string {
  return `claudian-project-color--${color}`;
}

/** The classes that tint an element with a project's color; none for an uncolored project. */
export function projectColorClasses(color: ProjectColor | undefined): string[] {
  return color ? [TINTED_CLASS, projectColorClass(color)] : [];
}

/** Retints an element in place, as the editor previews a picked color. */
export function applyProjectColor(el: HTMLElement, color: ProjectColor | undefined): void {
  el.classList.remove(TINTED_CLASS, ...PROJECT_COLORS.map(projectColorClass));
  el.classList.add(...projectColorClasses(color));
}
