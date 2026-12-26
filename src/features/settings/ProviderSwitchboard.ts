import type { ProviderIconSvg, ProviderId } from '@/core/providers/types';
import { t } from '@/i18n/i18n';
import { drawRobot, mountDrawing } from '@/shared/art/robot';
import { createProviderIconSvg } from '@/shared/icons';

export interface SwitchboardProvider {
  readonly id: ProviderId;
  readonly name: string;
  readonly icon?: ProviderIconSvg;
}

/** The stylesheet shapes both cords and places the plug, so plugging in can move them. The rail ends at y = 0. */
const CORD = '<circle class="claudian-switchboard-light" cy="-7" r="2"/>'
  + '<path class="claudian-switchboard-cord"/><path class="claudian-switchboard-signal" pathLength="100"/>'
  + '<rect class="claudian-switchboard-outlet" x="-5" y="-2" width="10" height="7" rx="2"/>'
  + '<g class="claudian-switchboard-plug"><path class="claudian-switchboard-prongs" d="M-3.5 12v7M3.5 12v7"/>'
  + '<rect class="claudian-switchboard-plug-body" x="-8" y="-4" width="16" height="17" rx="4"/>'
  + '<path class="claudian-switchboard-plug-grip" d="M-4 2h8M-4 6h8"/></g>';

/** From the robot's chin to the end of the rail. */
const LEAD = '<path class="claudian-switchboard-lead" d="M14 1.5C14 11 33 6 32 17C31 27 17 19 8 19"/>'
  + '<rect class="claudian-switchboard-outlet" x="2" y="14" width="7" height="10" rx="2"/>';

/** The robot's connections: a button per provider, whose cord is plugged in while the provider is enabled. */
export class ProviderSwitchboard {
  readonly #ports = new Map<ProviderId, HTMLButtonElement>();

  constructor(parent: HTMLElement, providers: readonly SwitchboardProvider[], onSelect: (id: ProviderId) => void) {
    const el = parent.createDiv({ cls: 'claudian-switchboard' });
    const railEl = el.createDiv({ cls: 'claudian-switchboard-rail' });
    mountDrawing(railEl.createDiv(), '0 0 40 34', LEAD, 'claudian-switchboard-lead-drawing');
    mountDrawing(railEl.createDiv(), '-15 -17 30 25', drawRobot(0, 0), 'claudian-switchboard-robot');
    const portsEl = el.createDiv({ cls: 'claudian-switchboard-ports' });
    for (const { id, name, icon } of providers) {
      const port = portsEl.createEl('button', { cls: 'claudian-switchboard-port', attr: { type: 'button', 'data-provider': id } });
      mountDrawing(port.createSpan(), '-37 -14 74 60', CORD, 'claudian-switchboard-cable');
      const socketEl = port.createSpan({ cls: 'claudian-switchboard-socket' });
      const plateEl = socketEl.createSpan({ cls: 'claudian-switchboard-plate' });
      if (icon) createProviderIconSvg(icon, { className: 'claudian-switchboard-icon', dataProvider: id, parent: plateEl });
      socketEl.createSpan({ cls: 'claudian-switchboard-name', text: name });
      port.addEventListener('click', () => onSelect(id));
      this.#ports.set(id, port);
    }
  }

  select(selected: ProviderId | null): void {
    for (const [id, port] of this.#ports) port.setAttribute('aria-pressed', String(id === selected));
  }

  setEnabled(id: ProviderId, enabled: boolean): void {
    const port = this.#ports.get(id);
    port?.toggleClass('claudian-switchboard-port--enabled', enabled);
    port?.setAttribute('aria-description', t(enabled ? 'common.on' : 'common.off'));
  }
}
