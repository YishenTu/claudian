/* global window, AbortController, setTimeout */
// Installed only in the temporary smoke vault, never bundled with Claudian.
import { apiVersion, Component, ItemView, Plugin } from 'obsidian';
import { MarkdownContentRenderer } from '../../src/features/chat/rendering/markdown/MarkdownContentRenderer';
import { chooseForkTarget } from '../../src/features/chat/tabs/forking/ForkTargetModal';
import { ObsidianPiExtensionUIRenderer } from '../../src/providers/pi/ui/ObsidianPiExtensionUIRenderer';

export default class SmokeProbe extends Plugin {
  onload() {
    this.aborters = [];
    const renderer = new ObsidianPiExtensionUIRenderer(this.app);
    window.__claudianSmokeProbe = {
      hostVersion: apiVersion,
      result: undefined,
      fork: () => {
        window.__claudianSmokeProbe.pending = chooseForkTarget(this.app).then(result => { window.__claudianSmokeProbe.result = result; });
      },
      pi: method => {
        const controller = new AbortController(); this.aborters.push(controller);
        window.__claudianSmokeProbe.pending = renderer[method]({
          id: `smoke-${method}`, title: `Pi smoke ${method}`, options: ['First', 'Second'], defaultValue: 'Smoke text', prefill: 'Smoke editor',
        }, controller.signal).then(result => { window.__claudianSmokeProbe.result = result; });
      },
      // A chat reply's vault image embed rendered where it cannot be seen (a hidden tab or scrolled
      // transcript) must still settle: the host waits for each image's load or error event.
      embeddedImageRender: async () => {
        const name = 'smoke-embed.png';
        if (!this.app.vault.getAbstractFileByPath(name)) {
          const bytes = Uint8Array.from(window.atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'), c => c.charCodeAt(0));
          await this.app.vault.createBinary(name, bytes.buffer);
        }
        const root = window.document.body.createDiv({ attr: { style: 'display: none' } });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, () => '', () => []);
        const el = root.createDiv();
        try {
          const settled = await Promise.race([
            markdown.render(el, `![[${name}]]`).then(() => true),
            new Promise(resolve => setTimeout(() => resolve(false), 5000)),
          ]);
          // The 1×1 fixture's natural width proves the image loaded rather than settling on error.
          return { loaded: el.querySelector('img')?.naturalWidth === 1, settled };
        } finally { markdown.dispose(); component.unload(); root.remove(); }
      },
      lifecycle: async () => {
        const component = new Component();
        let release; let started = false; let settled = false;
        component.addChild(new Component()).onload = () => { started = true; return new Promise(resolve => { release = resolve; }); };
        const completion = component.load();
        Promise.resolve(completion).then(() => { settled = true; });
        await new Promise(resolve => setTimeout(resolve, 0));
        const result = { componentChildStarted: started, componentReturnsPromise: !!completion?.then, componentWaitsForChild: !settled };
        release(); await completion; component.unload();
        const leaf = this.app.workspace.getLeaf('tab');
        class SmokeView extends ItemView { getViewType() { return 'claudian-smoke-view'; } getDisplayText() { return 'Smoke view'; } }
        const view = new SmokeView(leaf);
        let releaseView; let viewStarted = false; let unloaded = false;
        const child = view.addChild(new Component());
        child.onload = () => { viewStarted = true; return new Promise(resolve => { releaseView = resolve; }); };
        child.onunload = () => { unloaded = true; };
        result.itemViewReturnsUndefined = view.load() === undefined;
        result.itemViewStartsChild = viewStarted;
        releaseView(); await new Promise(resolve => setTimeout(resolve, 0));
        view.unload(); result.itemViewUnloadsChild = unloaded; leaf.detach();
        return result;
      },
    };
  }
  onunload() {
    for (const controller of this.aborters) controller.abort();
    delete window.__claudianSmokeProbe;
  }
}
