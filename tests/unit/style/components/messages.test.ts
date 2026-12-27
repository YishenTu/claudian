// @test-ci {"inputs":["src/style/**"]}
/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('Long conversation message styles', () => {
  const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');

  afterEach(() => {
    document.head.querySelector('[data-testid="messages-styles"]')?.remove();
    document.body.replaceChildren();
    document.body.removeAttribute('class');
  });

  function getAssistantStyle(platformClass: string): CSSStyleDeclaration {
    const style = document.createElement('style');
    style.dataset.testid = 'messages-styles';
    style.textContent = css;
    document.head.appendChild(style);

    document.body.classList.add(platformClass);
    const assistantMessage = document.createElement('div');
    assistantMessage.className = 'claudian-message-assistant';
    document.body.appendChild(assistantMessage);

    return window.getComputedStyle(assistantMessage);
  }

  // Offscreen layout skipping crashed Windows renderers (#1256), jumped macOS
  // scroll positions (#1596), and crashed accessibility serialization (#1597).
  it.each([
    ['Windows', 'mod-windows'],
    ['macOS', 'mod-macos'],
    ['Linux', 'mod-linux'],
  ])('does not skip offscreen assistant layout on %s', (_platform, platformClass) => {
    const assistantStyle = getAssistantStyle(platformClass);

    expect({
      contentVisibility: assistantStyle.getPropertyValue('content-visibility'),
      containIntrinsicSize: assistantStyle.getPropertyValue('contain-intrinsic-size'),
    }).toEqual({
      contentVisibility: '',
      containIntrinsicSize: '',
    });
  });
});

describe('User message list containment', () => {
  it('keeps ordered-list markers inside the message bubble', () => {
    const style = document.createElement('style');
    style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    document.head.appendChild(style);

    const message = document.createElement('div');
    message.className = 'claudian-message claudian-message-user';
    message.innerHTML = `
      <div class="claudian-message-content">
        <ol start="9"><li></li><li></li></ol>
      </div>
    `;
    document.body.appendChild(message);

    try {
      const list = message.querySelector('ol')!;
      expect(window.getComputedStyle(list).listStylePosition).toBe('inside');
    } finally {
      message.remove();
      style.remove();
    }
  });
});

describe('Message overflow', () => {
  it.each(['claudian-message-assistant', 'claudian-message-user claudian-message-branched'])(
    'keeps prose and inline math visible and lets display math scroll in %s',
    role => {
      const style = document.createElement('style');
      style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
      document.head.appendChild(style);
      const message = document.body.createDiv({ cls: `claudian-message ${role}` });
      const content = message.createDiv({ cls: 'claudian-message-content' });
      const text = content.createDiv({ cls: 'claudian-text-block' });
      const inline = text.createSpan({ cls: 'math math-inline', text: 'x' });
      // Obsidian also emits a span for display math inside a paragraph.
      const display = text.createSpan({ cls: 'math math-block', text: 'x = 1' });

      try {
        for (const element of [content, text, inline]) {
          const computed = getComputedStyle(element);
          // jsdom leaves initial overflow values empty.
          expect(computed.overflowX || computed.overflow || 'visible').toBe('visible');
          expect(computed.overflowY || computed.overflow || 'visible').toBe('visible');
        }
        expect(getComputedStyle(display).display).toBe('block');
        expect(getComputedStyle(display).overflowX).toBe('auto');
      } finally {
        message.remove();
        style.remove();
      }
    },
  );

  it('allows long table cells to wrap even under a nowrap theme', () => {
    const style = document.createElement('style');
    // A host theme may disable wrapping in table cells.
    style.textContent = 'th, td { white-space: nowrap; }'
      + readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    document.head.appendChild(style);
    const message = document.createElement('div');
    message.className = 'claudian-message-content';
    message.innerHTML = '<table><tr><th>Long header</th><td>Long value</td></tr></table>';
    document.body.appendChild(message);

    try {
      for (const cell of message.querySelectorAll('th, td')) {
        const computed = window.getComputedStyle(cell);
        expect(computed.overflowWrap).toBe('anywhere');
        expect(computed.whiteSpace).toBe('normal');
      }
    } finally {
      message.remove();
      style.remove();
    }
  });
});

describe('Message action row visibility', () => {
  function revealSelectors(): string[] {
    const style = document.createElement('style');
    style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    document.head.appendChild(style);
    try {
      const rules = Array.from(style.sheet?.cssRules ?? []) as CSSStyleRule[];
      return rules
        .filter(rule => rule.style?.getPropertyValue('opacity') === '1')
        .flatMap(rule => rule.selectorText.split(',').map(selector => selector.trim()))
        .filter(selector => /\.claudian-message-actions(:[\w-]+)?$/.test(selector));
    } finally {
      style.remove();
    }
  }

  it('reveals the row on hover, and on focus only from its own controls', () => {
    const selectors = revealSelectors();

    expect(selectors).toContain('.claudian-message:hover > .claudian-message-actions');
    expect(selectors).toContain('.claudian-message-images:hover > .claudian-message-actions');
    expect(selectors).toContain('.claudian-message-actions:focus-within');
    // Focus on a collapsible header elsewhere in the turn must not reveal the row.
    expect(selectors.filter(selector => /:focus/.test(selector)
      && !selector.startsWith('.claudian-message-actions:focus'))).toEqual([]);
    expect(selectors.filter(selector => !/:hover|:focus/.test(selector))).toEqual([]);
  });

  it.each(['user', 'assistant', 'images'])('keeps the %s row hidden in its hover area at rest', (kind) => {
    const style = document.createElement('style');
    style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    document.head.appendChild(style);
    const message = document.createElement('div');
    message.className = kind === 'images' ? 'claudian-message-images' : `claudian-message claudian-message-${kind}`;
    const actions = document.createElement('div');
    actions.className = 'claudian-message-actions claudian-user-msg-actions';
    actions.innerHTML = '<button type="button">Copy message</button>';
    message.appendChild(actions);
    document.body.appendChild(message);
    try {
      const computed = window.getComputedStyle(actions);
      expect(computed.opacity).toBe('0');
      expect(computed.display).toBe('flex');
    } finally {
      message.remove();
      style.remove();
    }
  });
});

describe('Message text size', () => {
  // Chat prose follows Obsidian's note text size (#2052), times the user's chat font scale (#2222).
  it.each([
    ['user', 'claudian-message-user'],
    ['assistant', 'claudian-message-assistant'],
  ])('uses the scaled note text size for %s message content', (_role, roleClass) => {
    const style = document.createElement('style');
    style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    document.head.appendChild(style);

    const message = document.createElement('div');
    message.className = `claudian-message ${roleClass}`;
    message.innerHTML = '<div class="claudian-message-content"><div class="claudian-text-block"><p></p></div></div>';
    document.body.appendChild(message);

    try {
      const content = message.querySelector<HTMLElement>('.claudian-message-content')!;
      expect(window.getComputedStyle(content).getPropertyValue('font-size')).toBe('calc(16 * var(--claudian-font-px))');
    } finally {
      message.remove();
      style.remove();
    }
  });
});
