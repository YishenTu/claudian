/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { deferred } from '@test/helpers/async';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { nextAnimationFrame } from '@test/helpers/dom/animationFrames';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { createObsidianWorkspace } from '@test/helpers/ObsidianWorkspace';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, screen, waitFor, within } from '@testing-library/dom';
import { App, Notice } from 'obsidian';

import type { TimedMessage } from '@/core/messaging/MailboxFile';
import type { RepeatingTask } from '@/core/messaging/RepeatingTask';
import { WEEKDAYS } from '@/core/messaging/RepeatRule';
import type { ConversationMeta } from '@/core/types';
import { SessionManagerSurface } from '@/features/chat/session-manager/SessionManagerSurface';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import { setLocale } from '@/i18n/i18n';

const noon = testDate();
noon.setHours(12, 0, 0, 0);
const onDay = (days: number, hours: number, minutes = 0) =>
  new Date(noon.getFullYear(), noon.getMonth(), noon.getDate() + days, hours, minutes).toISOString();
const dayName = (days: number) => new Date(onDay(days, 12)).toLocaleDateString('en', { weekday: 'long', month: 'short', day: 'numeric' });
const isoDay = (days: number) => {
  const day = new Date(onDay(days, 12));
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, '0')).join('-');
};
const fromUser = (text: string): TimedMessage['message'] => ({ sender: { kind: 'user' }, text });

const session = (id: string, title: string, overrides: Partial<ConversationMeta> = {}): ConversationMeta => ({
  id, title, providerId: 'claude', createdAt: noon.getTime(), lastActivityAt: noon.getTime(), ...overrides,
});

async function createView({ isWide = true, projects = [projectRecord({ id: 'research', name: 'Research' })] } = {}) {
  const app = new App();
  Object.assign(app.workspace, createObsidianWorkspace(document.body));
  const conversations = [
    session('release', 'Release prep'), session('migration', 'Storage migration'), session('old', 'Old work', { isArchived: true }),
  ];
  const messaging = new SessionMessagingService({
    getHost: () => plugin, getActiveConversationId: () => null, refreshModelControls: () => undefined,
    onScheduledChanged: () => surface.invalidate(),
  });
  const { plugin } = await createSessionBrowserHost({ conversations, host: {
    app,
    settings: {
      enableAutoTitleGeneration: false,
      lastSelectedChatModel: { providerId: 'claude', model: 'claude-sonnet-4-5' },
      providerConfigs: { claude: claudeCatalogFixture(['claude-sonnet-4-5', 'claude-opus-4-5'], ['low', 'high']) },
    },
    projects: createProjectsFake(projects),
    getConversationSummary: id => conversations.find(({ id: candidate }) => candidate === id) ?? null,
    ensureConversationMetadataLoaded: async () => undefined,
    scheduledPrompts: messaging.scheduledPrompts,
  } });
  const requestNew = vi.fn();
  const surface = new SessionManagerSurface({
    plugin,
    navigation: {
      contentExists: () => true,
      getConversationStatus: () => ({ openState: 'closed', isRunning: false }),
      openConversation: vi.fn(),
      startDraft: vi.fn(),
    },
    getActiveTab: () => null,
    isWide: () => isWide,
    isSidebarShown: () => isWide,
    onRefreshed: () => undefined,
    canCreateTab: () => true,
    requestNew,
    requestQuickChat: vi.fn(),
    notifyOtherViews: vi.fn(),
  });
  onTestFinished(async () => {
    surface.dispose();
    await messaging.dispose();
  });
  const root = document.body.createDiv();
  if (isWide) {
    surface.mountSidebar(root);
    surface.renderSidebar();
  } else surface.mountHistoryControl(root);
  const { mailbox } = plugin.storage;
  /** Saves directly, as a message from before this launch. */
  const seed = (...messages: TimedMessage[]) => {
    for (const message of messages) mailbox.save(message);
    surface.invalidate();
    return nextAnimationFrame();
  };
  const seedRepeating = (...tasks: RepeatingTask[]) => {
    for (const task of tasks) plugin.storage.repeatingTasks.save(task);
    surface.invalidate();
    return nextAnimationFrame();
  };
  return { root, ui: within(root), seedRepeating, plugin, mailbox, messaging, surface, seed, conversations, requestNew };
}

const sonnet = { provider: 'claude', model: 'claude-code/claude-sonnet-4-5', reasoning: 'high', permissionMode: 'auto' };
const checkBuild: TimedMessage = {
  id: 'build', title: 'Check the build', recipientId: 'release', at: onDay(0, 15, 30), message: fromUser('Is it green?\nReport what broke'),
};
const summarize: TimedMessage = { id: 'summary', title: 'Summarize my notes', newSession: sonnet, at: onDay(1, 9), message: fromUser('Summarize my notes') };
const migrate: TimedMessage = { id: 'migrate', title: 'Continue the migration', recipientId: 'migration', at: onDay(1, 14), message: fromUser('Continue the migration') };

const dayAfter = (days: number) => WEEKDAYS[new Date(onDay(days, 12)).getDay()];
const backup: RepeatingTask = {
  id: 'backup', title: 'Check the backup', recipientId: 'release', repeat: { days: [dayAfter(1)], time: '10:00' }, message: fromUser('Did it run?'),
};

const openScheduled = async (view: Awaited<ReturnType<typeof createView>>) => {
  fireEvent.click(view.ui.getByRole('button', { name: 'Mail & Schedule' }));
  const tab = view.ui.getByRole('button', { name: 'Schedule' });
  if (tab.getAttribute('aria-pressed') !== 'true') fireEvent.click(tab);
  await nextAnimationFrame();
};
const rowNames = (list: HTMLElement) => within(list).getAllByRole('listitem').map(row => within(row).getAllByRole('button')[0].textContent);
const newSchedule = (ui: ReturnType<typeof within>) => ui.getByRole('button', { name: 'New scheduled task' });
/** The one editor, whether it writes a letter or changes what is scheduled. */
const EDITOR = /^(Scheduled|New letter)$/;
const letter = () => within(screen.getByRole('dialog', { name: EDITOR }));
const saved = (view: Awaited<ReturnType<typeof createView>>) => view.mailbox.scheduled;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: noon });
  setLocale('en');
  vi.mocked(Notice).mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('scheduled list', () => {
  it('lists prompts by day with their title, recipient and time, without counting them in the navigation', async () => {
    const view = await createView();
    expect(view.ui.getByRole('button', { name: 'Mail & Schedule' })).toBeDefined();
    await view.seed(migrate, summarize, checkBuild);
    await openScheduled(view);

    const region = view.ui.getByRole('region', { name: 'Scheduled' });
    expect(newSchedule(view.ui).compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rowNames(within(region).getByRole('list', { name: 'Today' }))).toEqual(['Check the buildRelease prep15:30']);
    expect(rowNames(within(region).getByRole('list', { name: 'Tomorrow' })))
      .toEqual(['Summarize my notesNew chat09:00', 'Continue the migrationStorage migration14:00']);
    expect(await axe(view.root)).toHaveNoViolations();

    fireEvent.click(view.ui.getByRole('button', { name: 'Mail & Schedule' }));
    expect(view.ui.queryByRole('region', { name: 'Scheduled' })).toBeNull();
    expect(view.ui.getByRole('button', { name: /^Storage migration/ })).toBeDefined();
  });

  it('shows a task an agent schedules while the list is open, but not its own follow-ups', async () => {
    const view = await createView();
    await openScheduled(view);
    expect(view.ui.getByText('Nothing scheduled')).toBeDefined();
    const { port } = view.messaging.bindSessionTools('release');
    const { signal } = new AbortController();
    await port.send({ sessionId: 'migration', text: 'My own follow-up', at: onDay(0, 17) }, signal);
    await port.manageTask({ title: 'Evening summary', text: 'Go through my day', at: onDay(0, 18) }, signal);
    await nextAnimationFrame();
    expect(rowNames(view.ui.getByRole('list', { name: 'Today' }))).toEqual(['Evening summaryNew chat18:00']);
  });

  it('moves a prompt from Tomorrow to Today when midnight passes with the list open', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: new Date(onDay(0, 23, 59)) });
    const view = await createView();
    view.mailbox.save(summarize);
    await view.messaging.resumeDelivery();
    await openScheduled(view);
    expect(rowNames(view.ui.getByRole('list', { name: 'Tomorrow' }))).toEqual(['Summarize my notesNew chat09:00']);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await nextAnimationFrame();
    expect(rowNames(view.ui.getByRole('list', { name: 'Today' }))).toEqual(['Summarize my notesNew chat09:00']);
    expect(view.ui.queryByRole('list', { name: 'Tomorrow' })).toBeNull();
  });

  it('deletes a prompt at once and keeps keyboard focus in the list', async () => {
    const view = await createView();
    await openScheduled(view);
    await view.seed(summarize, migrate);
    const remove = () => view.ui.getAllByRole('button', { name: 'Delete' })[0];
    remove().focus();
    fireEvent.click(remove());
    await nextAnimationFrame();
    expect(saved(view)).toEqual([migrate]);
    expect(document.activeElement).toBe(view.ui.getByRole('button', { name: /^Continue the migration/ }));

    remove().focus();
    fireEvent.click(remove());
    await nextAnimationFrame();
    expect(saved(view)).toEqual([]);
    expect(document.activeElement).toBe(newSchedule(view.ui));
  });

  it('shows a repeating task on the day of its next run, and keeps a paused one apart until it is resumed', async () => {
    const view = await createView();
    await view.seedRepeating(backup);
    await view.seed(summarize);
    await openScheduled(view);
    await nextAnimationFrame();
    const list = (name: string) => view.ui.getByRole('list', { name });
    const schedule = `Every ${new Date(onDay(1, 12)).toLocaleDateString('en', { weekday: 'long' })} at 10:00`;
    expect(rowNames(list('Tomorrow'))).toEqual(['Summarize my notesNew chat09:00', 'Check the backupRelease prep10:00']);
    expect(within(list('Tomorrow')).getAllByRole('img').map(icon => icon.getAttribute('aria-label'))).toEqual([schedule]);
    expect(await axe(view.root)).toHaveNoViolations();

    // Only what repeats can be paused.
    const pause = view.ui.getByRole('button', { name: 'Pause' });
    pause.focus();
    fireEvent.click(pause);
    await nextAnimationFrame();
    expect(rowNames(list('Tomorrow'))).toEqual(['Summarize my notesNew chat09:00']);
    expect(rowNames(list('Paused'))).toEqual([`Check the backup${schedule}`]);
    expect(document.activeElement).toBe(view.ui.getByRole('button', { name: 'Resume' }));
    expect(await axe(view.root)).toHaveNoViolations();

    // It stays paused when the list is opened again.
    fireEvent.click(view.ui.getByRole('button', { name: 'Mail & Schedule' }));
    await openScheduled(view);
    fireEvent.click(view.ui.getByRole('button', { name: 'Resume' }));
    await nextAnimationFrame();
    expect(view.ui.queryByRole('list', { name: 'Paused' })).toBeNull();
    expect(saved(view)).toMatchObject([{ id: 'summary' }, { taskId: 'backup', at: onDay(1, 10) }]);
    fireEvent.click(within(list('Tomorrow')).getAllByRole('button', { name: 'Delete' })[1]);
    await nextAnimationFrame();
    expect(rowNames(list('Tomorrow'))).toEqual(['Summarize my notesNew chat09:00']);
    expect(saved(view)).toEqual([summarize]);
  });

  it('keeps its scroll position when it changes', async () => {
    const view = await createView();
    await openScheduled(view);
    await view.seed(summarize);
    const scroller = () => view.ui.getByRole('list', { name: 'Tomorrow' }).parentElement!;
    const before = scroller();
    before.scrollTop = 40;
    await view.seed(migrate);
    expect(scroller()).not.toBe(before);
    expect(scroller().scrollTop).toBe(40);
  });

  it('leaves focus outside the list alone when the list changes', async () => {
    const view = await createView();
    await openScheduled(view);
    const composer = document.body.createEl('textarea');
    composer.focus();
    await view.seed(summarize);
    expect(view.ui.getByRole('button', { name: /^Summarize my notes/ })).toBeDefined();
    expect(document.activeElement).toBe(composer);
  });

  it('says a prompt is gone instead of deleting it from its session\'s queue', async () => {
    const view = await createView();
    await openScheduled(view);
    await view.seed(migrate);
    const stale = view.ui.getByRole('button', { name: 'Delete' });
    view.mailbox.save({ id: migrate.id, recipientId: 'migration', rank: 1, message: migrate.message });
    fireEvent.click(stale);
    expect(Notice).toHaveBeenCalledWith('This was already sent or deleted.');
    expect(view.mailbox.load('migration')).toHaveLength(1);
  });

  it('sends now through the normal path, telling the user when the session is gone', async () => {
    const view = await createView();
    await openScheduled(view);
    await view.seed(migrate);
    view.conversations.splice(1, 1);
    fireEvent.click(view.ui.getByRole('button', { name: 'Send now' }));
    await waitFor(() => expect(Notice).toHaveBeenCalledWith(expect.stringContaining('“Continue the migration” could not be sent.')));
    await nextAnimationFrame();
    expect(view.ui.getByText('Nothing scheduled')).toBeDefined();
  });

  it('explains an unreadable mailbox file', async () => {
    const view = await createView();
    vi.spyOn(view.mailbox, 'scheduled', 'get').mockImplementation(() => { throw new Error('not JSON'); });
    await openScheduled(view);
    expect(view.ui.getByText(/cannot be read or changed/)).toBeDefined();
    expect(view.ui.queryByText('Nothing scheduled')).toBeNull();
  });

  it('returns to the sessions for New and Search', async () => {
    const view = await createView();
    await openScheduled(view);
    fireEvent.click(view.ui.getByRole('button', { name: 'Search' }));
    expect(document.activeElement).toBe(view.ui.getByRole('searchbox', { name: 'Search sessions' }));
    expect(view.ui.queryByRole('region', { name: 'Scheduled' })).toBeNull();
    await openScheduled(view);
    fireEvent.click(view.ui.getAllByRole('button', { name: 'New' })[0]);
    expect(view.requestNew).toHaveBeenCalledTimes(1);
    expect(view.ui.queryByRole('region', { name: 'Scheduled' })).toBeNull();
  });

  it('has its own button in the compact layout, sharing one menu with the history button', async () => {
    const view = await createView({ isWide: false });
    await view.seed(summarize);
    const history = view.ui.getByRole('button', { name: 'Chat history' });
    const scheduled = view.ui.getByRole('button', { name: 'Mail & Schedule' });
    const expanded = () => [history, scheduled].map(button => button.getAttribute('aria-expanded'));
    await openScheduled(view);
    expect(view.ui.getByRole('button', { name: /^Summarize my notes/ })).toBeDefined();
    expect(view.ui.queryByRole('combobox')).toBeNull();
    expect(document.activeElement).toBe(view.ui.getByRole('button', { name: 'Schedule' }));
    expect(expanded()).toEqual(['false', 'true']);
    expect(await axe(view.root)).toHaveNoViolations();

    fireEvent.click(history);
    expect(document.activeElement).toBe(view.ui.getByRole('combobox', { name: 'Search sessions' }));
    expect(expanded()).toEqual(['true', 'false']);
    fireEvent.click(scheduled);
    expect(expanded()).toEqual(['false', 'true']);
    fireEvent.click(scheduled);
    expect(expanded()).toEqual(['false', 'false']);
    fireEvent.click(scheduled);
    expect(view.surface.handleEscape()).toBe(true);
    expect(document.activeElement).toBe(scheduled);
  });
});

describe('letter for later', () => {
  const write = (text: string) => fireEvent.input(letter().getByRole('textbox', { name: 'Message' }), { target: { value: text } });
  const name = (title: string) => fireEvent.input(letter().getByRole('textbox', { name: 'Subject' }), { target: { value: title } });
  const project = () => letter().getByRole('button', { name: /^Project/ });
  const chooseProject = (choice: string) => {
    fireEvent.click(project());
    fireEvent.click(within(screen.getByRole('menu', { name: 'Project' })).getByRole('menuitemradio', { name: choice }));
  };
  const closed = () => waitFor(() => expect(screen.queryByRole('dialog', { name: EDITOR })).toBeNull());
  const compose = async (view: Awaited<ReturnType<typeof createView>>) => {
    await openScheduled(view);
    fireEvent.click(newSchedule(view.ui));
    await letter().findByRole('textbox', { name: 'Message' });
  };
  const openTask = async (view: Awaited<ReturnType<typeof createView>>) => {
    fireEvent.click(within(view.ui.getByRole('listitem')).getAllByRole('button')[0]);
    await letter().findByRole('textbox', { name: 'Message' });
  };
  const edit = async (view: Awaited<ReturnType<typeof createView>>, message: TimedMessage) => {
    await openScheduled(view);
    await view.seed(message);
    await openTask(view);
  };

  it.each([true, false])('applies the same Send now policy to archived recipients in list and editor (mail %s)', async isMail => {
    const view = await createView();
    await view.seedRepeating({ ...backup, recipientId: 'old', ...(isMail && { mail: { kind: 'compose' as const } }) });
    await openScheduled(view);
    expect(view.ui.getByRole('button', { name: 'Send now' })).toHaveProperty('disabled', !isMail);
    await openTask(view);
    expect(letter().getByRole('button', { name: 'Send now' })).toHaveProperty('disabled', !isMail);
    expect(letter().getByText(isMail ? 'Sending will restore this archived chat.' : 'Choose an active chat for this schedule.')).toBeTruthy();
    write('Revised schedule');
    expect(letter().getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
    expect(letter().getByText('Choose an active chat for this schedule.')).toBeTruthy();
  });

  it('labels the scheduled task title without an agent access notice', async () => {
    const view = await createView();
    await edit(view, summarize);
    expect(letter().getByRole('textbox', { name: 'Title' })).toHaveProperty('value', summarize.title);
    expect(letter().queryByText(/Agents can read and edit this task/)).toBeNull();
  });

  it('refuses to send a schedule that changed while its editor was open', async () => {
    const view = await createView();
    await edit(view, migrate);
    const changed = { ...migrate, message: fromUser('Changed behind the editor') };
    view.mailbox.save(changed);
    fireEvent.click(letter().getByRole('button', { name: 'Send now' }));
    expect(saved(view)).toEqual([changed]);
    expect(Notice).toHaveBeenCalledWith('This schedule changed. Reopen it to review the changes.');
  });

  it('orders the address, subject, time, message and model, and sends at once only when asked to', async () => {
    const view = await createView();
    await compose(view);
    const fields = [
      letter().getByRole('button', { name: 'To New chat' }),
      letter().getByRole('textbox', { name: 'Subject' }),
      letter().getByRole('button', { name: /^Send time Tomorrow/ }),
      letter().getByRole('textbox', { name: 'Message' }),
      letter().getByRole('button', { name: /^Model/ }),
    ];
    for (const [index, field] of fields.slice(1).entries()) {
      expect(fields[index].compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    fireEvent.click(fields[2]);
    const time = within(screen.getByRole('dialog', { name: 'Send time' }));
    expect(['Now', 'Later', 'Interval', 'Daily'].map(mode => time.getByRole('button', { name: mode }).getAttribute('aria-pressed')))
      .toEqual(['false', 'true', 'false', 'false']);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(document.activeElement).toBe(fields[2]);
  });

  it('writes a letter for tomorrow morning to a new chat when it starts from Scheduled', async () => {
    const view = await createView();
    await compose(view);
    const schedule = letter().getByRole<HTMLButtonElement>('button', { name: 'Schedule' });
    expect(schedule.disabled).toBe(true);
    expect(letter().getByRole('button', { name: 'To New chat' })).toBeDefined();
    expect(letter().getByRole('button', { name: /^Send time Tomorrow, .* at 09:00$/ })).toBeDefined();
    expect(await axe(screen.getByRole('dialog'))).toHaveNoViolations();

    expect(document.activeElement).toBe(letter().getByRole('textbox', { name: 'Subject' }));
    write('  Look at my calendar ');
    expect(schedule.disabled).toBe(true);
    name(' Plan the day ');
    expect(project().textContent).toBe('No project');
    chooseProject('Research');
    expect(document.activeElement).toBe(letter().getByRole('button', { name: 'Project Research' }));
    fireEvent.click(schedule);
    // A second press while the first is being checked must not schedule it twice.
    fireEvent.click(schedule);
    await screen.findByRole('dialog', { name: 'Scheduled' });
    expect(saved(view)).toEqual([
      {
        id: expect.any(String), title: 'Plan the day', at: onDay(1, 9),
        newSession: { ...sonnet, projectId: 'research', chat: 'new_chat' }, message: fromUser('Look at my calendar'),
        mail: { kind: 'compose' },
      },
    ]);
    await nextAnimationFrame();
    expect(rowNames(view.ui.getByRole('list', { name: 'Tomorrow' }))).toEqual(['Plan the dayNew chat09:00']);
  });

  it.each([
    [false, 'New chat'],
    [true, 'Quick Chat'],
  ])('edits an agent\'s task without taking it from the agent (Experimental Chat %s)', async (enableExperimentalChat, start) => {
    const view = await createView();
    Object.assign(view.plugin.settings, { enableExperimentalChat });
    const { port } = view.messaging.bindSessionTools('release');
    const { signal } = new AbortController();
    await port.manageTask({ title: 'Evening summary', text: 'Go through my day', at: onDay(1, 18) }, signal);
    await openScheduled(view);
    expect(rowNames(view.ui.getByRole('list', { name: 'Tomorrow' }))).toEqual([`Evening summary${start}18:00`]);
    await openTask(view);
    expect(letter().getByRole('button', { name: `To ${start}` })).toBeDefined();
    write('Go through my week');
    const task = await save(view);
    expect(task).toMatchObject({ title: 'Evening summary', message: fromUser('Go through my week') });
    expect(task).not.toHaveProperty('mail');
    expect(task).not.toHaveProperty('newSession.chat');
    expect((await port.listTasks(signal)).tasks).toMatchObject([{ title: 'Evening summary', text: 'Go through my week' }]);
  });

  it('names its panels without a label, which Obsidian would show as a tooltip over them', async () => {
    const view = await createView();
    await edit(view, summarize);
    fireEvent.click(letter().getByRole('button', { name: 'Change send time' }));
    for (const name of [EDITOR, 'Send time']) {
      expect(screen.getByRole('dialog', { name }).hasAttribute('aria-label')).toBe(false);
    }
    expect(letter().getByRole('textbox', { name: 'Message' }).hasAttribute('aria-label')).toBe(false);
  });

  const recipient = () => letter().getByRole('button', { name: /^To / });
  const openRecipients = () => {
    fireEvent.click(recipient());
    return within(screen.getByRole('dialog', { name: 'To' }));
  };
  it('addresses an active session found by title', async () => {
    const view = await createView();
    await compose(view);
    name('Follow up');
    write('Continue');
    const recipients = openRecipients();
    expect(recipients.queryByRole('button', { name: 'Existing session' })).toBeNull();
    const search = recipients.getByRole('combobox', { name: 'Search chats, projects or tasks' });
    expect(document.activeElement).toBe(search);
    expect(recipients.getByText('Release prep')).toBeDefined();
    // A letter restores an archived chat.
    expect(recipients.getByRole('button', { name: /Old work\s*Archived/ })).toBeDefined();
    fireEvent.input(search, { target: { value: 'storage' } });
    expect(recipients.queryByText('Release prep')).toBeNull();
    expect(recipients.queryByRole('region', { name: 'Projects' })).toBeNull();
    fireEvent.click(recipients.getByRole('button', { name: /^Storage migration/ }));
    expect(document.activeElement).toBe(letter().getByRole('button', { name: 'To Storage migration' }));
    expect(letter().queryByRole('button', { name: /^Project/ })).toBeNull();
    fireEvent.click(letter().getByRole('button', { name: 'Schedule' }));
    await screen.findByRole('dialog', { name: 'Scheduled' });
    expect(saved(view)).toMatchObject([{ title: 'Follow up', recipientId: 'migration', message: fromUser('Continue') }]);
  });

  it('shows active chats in a flat list and searches their projects and tasks without management actions', async () => {
    const view = await createView();
    view.conversations.push(
      session('grant', 'Grant application', { projectId: 'research',
        chatMembership: { phase: 'ready', role: 'orchestrator', orchestratorId: 'grant', taskFolderPath: 'Trip' } }),
      session('daily', 'Daily notes', { isPinned: true }),
    );
    await edit(view, migrate);
    const recipients = openRecipients();
    // An agent's task cannot go to an archived chat.
    expect(recipients.queryByText('Old work')).toBeNull();
    expect(recipients.queryByRole('region')).toBeNull();
    expect(recipients.getByRole('button', { name: /^Daily notes/ })).toBeDefined();
    expect(recipients.getByRole('button', { name: /^Release prep/ })).toBeDefined();
    const search = recipients.getByRole('combobox');
    for (const value of ['research', 'trip']) {
      fireEvent.input(search, { target: { value } });
      expect(recipients.getByRole('button', { name: /Grant application\s*Research\s*Trip/ })).toBeDefined();
      expect(recipients.queryByText('Daily notes')).toBeNull();
    }
    fireEvent.input(search, { target: { value: '' } });
    for (const action of [/rename/i, /delete/i, /archive/i, /^pin/i, /new chat in/i]) {
      expect(recipients.queryByRole('button', { name: action })).toBeNull();
    }
    expect(await axe(screen.getByRole('dialog', { name: EDITOR }))).toHaveNoViolations();
    fireEvent.click(recipients.getByRole('button', { name: 'New chat' }));
    expect(letter().getByRole('button', { name: 'To New chat' })).toBeDefined();
    expect(project()).toBeDefined();
  });

  it('chooses a recipient with the keyboard, and Escape clears the search before it closes the menu', async () => {
    const view = await createView();
    await edit(view, summarize);
    const recipients = openRecipients();
    const search = recipients.getByRole<HTMLInputElement>('combobox', { name: 'Search chats, projects or tasks' });
    fireEvent.input(search, { target: { value: 'release' } });
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(search.value).toBe('');
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'To' })).toBeNull();
    expect(document.activeElement).toBe(recipient());

    const active = () => document.getElementById(search.getAttribute('aria-activedescendant') ?? '')?.textContent;
    openRecipients();
    expect(active()).toBeUndefined();
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(active()).toMatch(/^Release prep/);
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(letter().getByRole('button', { name: 'To Release prep' })).toBeDefined();
    expect(screen.queryByRole('dialog', { name: 'To' })).toBeNull();
    // A letter to a session opens on it.
    openRecipients();
    expect(document.activeElement).toBe(search);
    expect(active()).toMatch(/^Release prep/);
  });

  /** The model chip, whose menu holds the profiles, models and effort. */
  const chip = () => letter().getByRole('button', { name: /^Model/ });
  const openPicker = () => {
    fireEvent.click(chip());
    return within(screen.getByRole('dialog', { name: 'Model options' }));
  };
  /** A prompt offers Save once it is edited; typing the same text again counts. */
  const save = async (view: Awaited<ReturnType<typeof createView>>) => {
    fireEvent.input(letter().getByRole('textbox', { name: 'Message' }));
    fireEvent.click(letter().getByRole('button', { name: 'Save' }));
    await closed();
    return saved(view)[0];
  };
  const saveProfile = (view: Awaited<ReturnType<typeof createView>>, reasoning: string, permissionMode: string | null = null) => view.plugin.profiles.save({
    name: 'Reviewer', description: '', prompt: 'Be strict', providerId: 'claude', model: sonnet.model, reasoning, permissionMode,
  });

  it('keeps Mail open for a synced profile with an unregistered provider and lets the user replace it', async () => {
    const view = await createView();
    const reviewer = await saveProfile(view, 'low');
    const remote = await view.plugin.profiles.save({ ...reviewer, id: undefined, name: 'Remote', providerId: 'unregistered' });
    await view.plugin.profiles.setPreference('newChatProfileId', remote.id);
    await compose(view);
    await nextAnimationFrame();
    name('Review');
    write('Review the report');
    const schedule = letter().getByRole<HTMLButtonElement>('button', { name: 'Schedule' });
    expect(schedule.disabled).toBe(true);
    expect(chip().textContent).toContain('Model unavailable');
    expect(letter().queryByRole('button', { name: /^Permission mode/ })).toBeNull();
    const picker = openPicker();
    expect(picker.getByRole<HTMLButtonElement>('option', { name: /^Remote/, selected: true }).disabled).toBe(true);
    expect(await axe(screen.getByRole('dialog', { name: EDITOR }))).toHaveNoViolations();
    fireEvent.click(picker.getByRole('option', { name: /^Reviewer/ }));
    await waitFor(() => expect(schedule.disabled).toBe(false));
    fireEvent.click(schedule);
    await screen.findByRole('dialog', { name: 'Scheduled' });
    expect(saved(view)).toMatchObject([{ newSession: { profileId: reviewer.id }, message: { text: 'Review the report' } }]);
    expect(view.plugin.settings.newChatProfileId).toBe(remote.id);
  });

  it('starts with either a profile or a model, leaving the chat defaults alone', async () => {
    const view = await createView();
    const reviewer = await saveProfile(view, 'low');
    const defaults = structuredClone(view.plugin.settings);
    await edit(view, summarize);
    let picker = openPicker();
    fireEvent.click(picker.getByRole('option', { name: /^Reviewer/ }));
    expect(picker.getByText('This schedule')).toBeTruthy();
    await waitFor(() => expect(chip().getAttribute('aria-label')).toMatch(/^Model: .*low$/i));
    expect(chip().textContent).not.toContain('Reviewer');
    expect(picker.getByRole('option', { name: /^Reviewer/, selected: true })).toBeDefined();
    expect(await axe(screen.getByRole('dialog', { name: EDITOR }))).toHaveNoViolations();
    expect((await save(view) as { newSession: unknown }).newSession).toEqual({ profileId: reviewer.id });
    await nextAnimationFrame();

    await openTask(view);
    picker = openPicker();
    const effort = picker.getByRole('slider');
    fireEvent.input(effort, { target: { value: '1' } });
    fireEvent.change(effort, { target: { value: '1' } });
    await waitFor(() => expect(chip().getAttribute('aria-label')).toMatch(/high$/i));
    expect((await save(view) as { newSession: unknown }).newSession).toEqual({ profileId: reviewer.id, reasoning: 'high' });
    expect(view.plugin.settings).toEqual(defaults);
  });

  it('keeps a scheduled effort override when another model supports it', async () => {
    const view = await createView();
    const reviewer = await saveProfile(view, 'high');
    await edit(view, summarize);
    const picker = openPicker();
    fireEvent.click(picker.getByRole('option', { name: /^Reviewer/ }));
    const effort = picker.getByRole('slider');
    fireEvent.input(effort, { target: { value: '0' } });
    fireEvent.change(effort, { target: { value: '0' } });
    await waitFor(() => expect(chip().getAttribute('aria-label')).toMatch(/low$/i));
    fireEvent.click(picker.getByRole('button', { name: /^Change model/ }));
    fireEvent.click(await picker.findByRole('option', { name: /opus/ }));
    await waitFor(() => expect(chip().getAttribute('aria-label')).toMatch(/opus/));
    expect(await save(view)).toMatchObject({ newSession: { profileId: reviewer.id, reasoning: 'low' } });
  });

  it('starts with another model picked for it', async () => {
    const view = await createView();
    await edit(view, summarize);
    const picker = openPicker();
    fireEvent.click(picker.getByRole('button', { name: /^Change model/ }));
    fireEvent.click(await picker.findByRole('option', { name: /opus/ }));
    await waitFor(() => expect(chip().getAttribute('aria-label')).toMatch(/opus/));
    expect(await save(view)).toMatchObject({ newSession: { provider: 'claude', model: expect.stringContaining('opus') } });
  });

  it('starts in the permission mode picked for it, which a profile replaces', async () => {
    const view = await createView();
    const reviewer = await saveProfile(view, 'low', 'manual');
    const defaults = structuredClone(view.plugin.settings);
    await edit(view, summarize);
    const permission = () => letter().getByRole('button', { name: /^Permission mode/ });
    expect(permission().textContent).toBe('Auto');
    fireEvent.click(permission());
    fireEvent.click(within(screen.getByRole('menu', { name: 'Permission mode' })).getByRole('menuitemradio', { name: /^YOLO/ }));
    await waitFor(() => expect(permission().textContent).toBe('YOLO'));
    // Another effort of the same provider keeps it.
    const effort = openPicker().getByRole('slider');
    fireEvent.input(effort, { target: { value: '0' } });
    fireEvent.change(effort, { target: { value: '0' } });
    await waitFor(() => expect(chip().getAttribute('aria-label')).toMatch(/low$/i));
    expect((await save(view) as { newSession: unknown }).newSession).toEqual({ ...sonnet, reasoning: 'low', permissionMode: 'yolo' });
    await nextAnimationFrame();

    await openTask(view);
    const picker = openPicker();
    fireEvent.click(picker.getByRole('option', { name: /^Reviewer/ }));
    await waitFor(() => expect(permission().textContent).toBe('Manual'));
    expect((await save(view) as { newSession: unknown }).newSession).toEqual({ profileId: reviewer.id });
    expect(view.plugin.settings).toEqual(defaults);
  });

  it('leaves the model menu for the letter on Escape, and the letter on the next', async () => {
    const view = await createView();
    await edit(view, summarize);
    openPicker();
    const pressEscape = () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    for (let presses = 0; presses < 3 && screen.queryByRole('dialog', { name: 'Model options' }); presses++) pressEscape();
    expect(screen.queryByRole('dialog', { name: 'Model options' })).toBeNull();
    expect(document.activeElement).toBe(chip());
    pressEscape();
    expect(screen.queryByRole('dialog', { name: EDITOR })).toBeNull();
  });

  it('changes the time in a popover that Escape closes without closing the letter', async () => {
    const view = await createView();
    await edit(view, summarize);
    const when = letter().getByRole('button', { name: /^Send time Tomorrow/ });
    fireEvent.click(when);
    const popover = within(screen.getByRole('dialog', { name: 'Send time' }));
    const days = popover.getAllByRole('button', { name: /, / });
    expect(document.activeElement).toBe(days[1]);
    expect(days[1].getAttribute('aria-label')).toMatch(/has something scheduled$/);
    expect(await axe(screen.getByRole('dialog', { name: EDITOR }))).toHaveNoViolations();
    fireEvent.click(days[3]);
    fireEvent.input(popover.getByRole('slider', { name: 'Time of day' }), { target: { value: '1080' } });
    fireEvent.change(popover.getByLabelText('Time'), { target: { value: '18:20' } });
    expect(days.map(day => day.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'false', 'true', 'false', 'false', 'false']);

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Send time' })).toBeNull();
    expect(document.activeElement).toBe(when);
    expect(when.textContent).toMatch(/ at 18:20$/);
    fireEvent.click(letter().getByRole('button', { name: 'Save' }));
    await closed();
    expect(saved(view)).toEqual([{ ...summarize, at: onDay(3, 18, 20) }]);
  });

  it('sends beyond the week shown on a day from the calendar', async () => {
    const view = await createView();
    await edit(view, summarize);
    fireEvent.click(letter().getByRole('button', { name: 'Change send time' }));
    const popover = within(screen.getByRole('dialog', { name: 'Send time' }));
    const calendar = popover.getByRole('button', { name: 'Date' });
    expect(calendar.getAttribute('aria-pressed')).toBe('false');
    // Only a browser has the calendar itself, which reports the day through its input.
    const showPicker = vi.fn(function (this: HTMLInputElement) {
      fireEvent.change(this, { target: { value: isoDay(20) } });
    });
    Object.assign(HTMLInputElement.prototype, { showPicker });
    onTestFinished(() => { Reflect.deleteProperty(HTMLInputElement.prototype, 'showPicker'); });
    fireEvent.click(calendar);
    expect(showPicker).toHaveBeenCalledOnce();
    expect(calendar.getAttribute('aria-pressed')).toBe('true');
    expect(popover.queryByRole('button', { name: /, /, pressed: true })).toBeNull();
    expect(await axe(screen.getByRole('dialog', { name: EDITOR }))).toHaveNoViolations();
    expect(await save(view)).toMatchObject({ at: onDay(20, 9) });
  });

  it('closes the time on a press elsewhere in the letter, keeping what was chosen', async () => {
    const view = await createView();
    await edit(view, summarize);
    fireEvent.click(letter().getByRole('button', { name: 'Change send time' }));
    const popover = within(screen.getByRole('dialog', { name: 'Send time' }));
    fireEvent.pointerDown(popover.getByRole('button', { name: 'Daily' }));
    fireEvent.click(popover.getByRole('button', { name: 'Daily' }));
    fireEvent.pointerDown(letter().getByRole('textbox', { name: 'Title' }));
    expect(screen.queryByRole('dialog', { name: 'Send time' })).toBeNull();
    expect(letter().getByRole('button', { name: 'Send time Every day at 09:00' })).toBeDefined();
  });

  it('repeats on the weekdays chosen, and once again when switched back', async () => {
    const view = await createView();
    await edit(view, summarize);
    fireEvent.click(letter().getByRole('button', { name: 'Change send time' }));
    const popover = within(screen.getByRole('dialog', { name: 'Send time' }));
    const weekday = (days: number) => new Date(onDay(days, 12)).toLocaleDateString('en', { weekday: 'long' });
    const day = (name: string) => popover.getByRole('button', { name });
    const when = () => letter().getByRole('button', { name: /^Send time / }).textContent;
    const all = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    fireEvent.click(day('Daily'));
    expect(day('Daily').getAttribute('aria-pressed')).toBe('true');
    expect(popover.queryByLabelText('Date')).toBeNull();
    // Every day, until days are taken off.
    expect(when()).toBe('Every day at 09:00');
    for (const name of all) if (name !== weekday(1)) fireEvent.click(day(name));
    expect(when()).toBe(`Every ${weekday(1)} at 09:00`);
    expect(await axe(screen.getByRole('dialog', { name: EDITOR }))).toHaveNoViolations();
    // Its only day stays chosen.
    fireEvent.click(day(weekday(1)));
    expect(day(weekday(1)).getAttribute('aria-pressed')).toBe('true');

    const choose = (names: string[]) => {
      for (const name of all) if (day(name).getAttribute('aria-pressed') === 'false') fireEvent.click(day(name));
      for (const name of all) if (!names.includes(name)) fireEvent.click(day(name));
    };
    choose(all);
    expect(when()).toBe('Every day at 09:00');
    choose(['Monday', 'Wednesday', 'Saturday']);
    expect(when()).toBe('Mon, Wed, and Sat at 09:00');
    choose(all.slice(0, 5));
    expect(when()).toBe('Weekdays at 09:00');
    choose(all.slice(5));
    expect(when()).toBe('Weekends at 09:00');
    // Earlier than now, so today's run is left for next week.
    choose([weekday(0)]);
    fireEvent.change(popover.getByLabelText('Time'), { target: { value: '08:15' } });
    expect(when()).toBe(`Every ${weekday(0)} at 08:15`);
    expect(letter().getByText(`Next run ${dayName(7)}`)).toBeDefined();
    expect(letter().getByRole('alert').textContent).toBe('');
    await save(view);
    expect(view.plugin.storage.repeatingTasks.read()).toMatchObject([
      { title: 'Summarize my notes', newSession: sonnet, repeat: { days: [dayAfter(0)], time: '08:15' } },
    ]);
    expect(saved(view)).toMatchObject([{ at: onDay(7, 8, 15) }]);

    await nextAnimationFrame();
    await openTask(view);
    fireEvent.click(letter().getByRole('button', { name: 'Change send time' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Send time' })).getByRole('button', { name: 'Later' }));
    expect(await save(view)).toEqual({ ...summarize, at: onDay(7, 8, 15) });
    expect(view.plugin.storage.repeatingTasks.read()).toEqual([]);
  });

  it('starts repeating on the date that was chosen, even one more than a week away', async () => {
    const view = await createView();
    await edit(view, { ...summarize, at: onDay(20, 9) });
    fireEvent.click(letter().getByRole('button', { name: 'Change send time' }));
    const popover = within(screen.getByRole('dialog', { name: 'Send time' }));
    fireEvent.click(popover.getByRole('button', { name: 'Daily' }));
    expect(await save(view)).toMatchObject({ at: onDay(20, 9) });
  });

  it('repeats every few hours or minutes from the next run', async () => {
    const view = await createView();
    await edit(view, summarize);
    fireEvent.click(letter().getByRole('button', { name: 'Change send time' }));
    const popover = within(screen.getByRole('dialog', { name: 'Send time' }));
    const button = (name: string) => popover.getByRole<HTMLButtonElement>('button', { name });
    const press = (...names: string[]) => { for (const name of names) fireEvent.click(button(name)); };
    const when = () => letter().getByRole('button', { name: /^Send time / }).textContent;
    press('Interval');
    expect(when()).toBe('Every hour');
    expect(popover.queryByRole('button', { name: 'Monday' })).toBeNull();
    expect(popover.queryByLabelText('Date')).toBeNull();
    press('Longer interval');
    expect(when()).toBe('Every 2 hours');
    press('Shorter interval');
    expect(when()).toBe('Every hour');
    expect(button('Shorter interval').disabled).toBe(true);
    expect(await axe(screen.getByRole('dialog', { name: EDITOR }))).toHaveNoViolations();

    press('hour, change unit');
    expect(when()).toBe('Every 30 minutes');
    press('Shorter interval');
    expect(when()).toBe('Every 25 minutes');
    const field = popover.getByRole<HTMLInputElement>('spinbutton', { name: 'Time between runs' });
    const type = (value: string) => fireEvent.change(field, { target: { value } });
    type('7');
    press('Longer interval');
    expect(when()).toBe('Every 10 minutes');
    type('1');
    expect(when()).toBe('Every minute');
    expect(button('Shorter interval').disabled).toBe(true);
    // A full hour reads as one.
    type('60');
    expect(when()).toBe('Every hour');
    expect(field.value).toBe('1');
    for (const [typed, kept] of [['0', '1'], ['', '1'], ['5', '5']]) {
      type(typed);
      expect(field.value).toBe(kept);
    }
    press('hours, change unit');
    type('90');
    expect(when()).toBe('Every 90 minutes');
    await save(view);
    expect(view.plugin.storage.repeatingTasks.read()).toMatchObject([{ title: 'Summarize my notes', repeat: { everyMinutes: 90, start: onDay(1, 9) } }]);
    expect(saved(view)).toMatchObject([{ at: onDay(1, 9) }]);
  });

  it.each([
    ['Interval', 'today, moving to tomorrow only at a time that has passed', 0, 15, 1],
    ['Interval', 'tomorrow', 1, 9, 1],
    ['Daily', 'tomorrow', 1, 9, 1],
  ])('keeps the day chosen before %s when the time changes: %s', async (mode, _label, chosen, hour, afterMorning) => {
    const view = await createView();
    await edit(view, { ...summarize, at: onDay(chosen, hour) });
    fireEvent.click(letter().getByRole('button', { name: 'Change send time' }));
    const popover = within(screen.getByRole('dialog', { name: 'Send time' }));
    fireEvent.click(popover.getByRole('button', { name: mode }));
    const slider = popover.getByRole('slider', { name: 'Time of day' });
    const expectNext = (days: number) => expect(letter().getByText(`Next run ${dayName(days)}`)).toBeDefined();
    fireEvent.input(slider, { target: { value: String(10 * 60) } });
    fireEvent.change(slider);
    expectNext(afterMorning);
    fireEvent.input(slider, { target: { value: String(16 * 60) } });
    expectNext(chosen);
    expect(await save(view)).toMatchObject({ at: onDay(chosen, 16) });
  });

  it('keeps the first day of a task that has not started when its text changes', async () => {
    const view = await createView();
    await view.seedRepeating({ ...backup, repeat: { days: WEEKDAYS, time: '10:00', from: isoDay(20) } });
    await openScheduled(view);
    await openTask(view);
    expect(letter().getByText(`Next run ${dayName(20)}`)).toBeDefined();
    write('Did it finish?');
    expect(await save(view)).toMatchObject({ taskId: 'backup', at: onDay(20, 10), message: fromUser('Did it finish?') });
  });

  it('opens a paused task as paused and keeps it so', async () => {
    const view = await createView();
    await view.seedRepeating({ ...backup, paused: true });
    await openScheduled(view);
    await openTask(view);
    expect(letter().getByText('Paused')).toBeDefined();
    write('Did it finish?');
    await save(view);
    expect(view.plugin.storage.repeatingTasks.read()).toEqual([{ ...backup, message: fromUser('Did it finish?'), paused: true }]);
    expect(saved(view)).toEqual([]);
  });

  it('sends, pauses or deletes a saved prompt from its letter, until an edit offers Save instead', async () => {
    const view = await createView();
    await view.seedRepeating(backup);
    await openScheduled(view);
    await openTask(view);
    expect(letter().queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(letter().getByRole('button', { name: 'Pause' }));
    await closed();
    await nextAnimationFrame();
    expect(view.plugin.storage.repeatingTasks.read()).toMatchObject([{ paused: true }]);

    await openTask(view);
    expect(letter().getByRole('button', { name: 'Resume' })).toBeDefined();
    expect(letter().getByRole('button', { name: 'Send now' })).toBeDefined();
    write('Did it finish?');
    expect(letter().queryByRole('button', { name: 'Send now' })).toBeNull();
    expect(letter().queryByRole('button', { name: 'Delete' })).toBeNull();
    await save(view);
    await nextAnimationFrame();

    await openTask(view);
    fireEvent.click(letter().getByRole('button', { name: 'Delete' }));
    await closed();
    expect(view.plugin.storage.repeatingTasks.read()).toEqual([]);
  });

  it('refuses a time that has passed', async () => {
    const view = await createView();
    await edit(view, summarize);
    fireEvent.click(letter().getByRole('button', { name: 'Change send time' }));
    const popover = within(screen.getByRole('dialog', { name: 'Send time' }));
    fireEvent.click(popover.getAllByRole('button', { name: /, / })[0]);
    expect(letter().getByRole('alert').textContent).toBe('This time has already passed.');
    expect(letter().getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    fireEvent.change(popover.getByLabelText('Time'), { target: { value: '12:30' } });
    expect(letter().getByRole('alert').textContent).toBe('');
    expect(letter().getByText('Sends in 30 minutes')).toBeDefined();
    expect(letter().getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(false);
  });

  it.each([
    ['there are none', []],
    ['all are archived', [projectRecord({ id: 'research', name: 'Research', isArchived: true })]],
  ])('leaves out the project when %s', async (_case, projects) => {
    const view = await createView({ projects });
    await edit(view, summarize);
    expect(letter().queryByRole('button', { name: /^Project/ })).toBeNull();
    expect(letter().queryByText('Project')).toBeNull();
    expect(await save(view)).toEqual(summarize);
  });

  it('keeps the letter open with its text when the project is gone', async () => {
    const view = await createView({ projects: [] });
    const newSession = { ...sonnet, projectId: 'gone' };
    await edit(view, { ...summarize, newSession });
    expect(project().textContent).toBe('No longer available');
    fireEvent.input(letter().getByRole('textbox', { name: 'Title' }), { target: { value: 'Notes' } });
    write('Do it anyway');
    fireEvent.click(letter().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(Notice).toHaveBeenCalledWith(expect.stringContaining('could not be scheduled')));
    expect(letter().getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' }).value).toBe('Do it anyway');
    expect(saved(view)).toEqual([{ ...summarize, newSession }]);
    chooseProject('No project');
    expect(await save(view)).toEqual({ ...summarize, title: 'Notes', message: fromUser('Do it anyway') });
  });

  it('shows that its profile is gone, and refuses it until another choice is made', async () => {
    const view = await createView();
    const reviewer = await saveProfile(view, 'low');
    await view.plugin.profiles.remove(reviewer.id);
    await edit(view, { ...summarize, newSession: { profileId: reviewer.id } });
    expect(chip().textContent).toContain('Model unavailable');
    expect(openPicker().getByText('No longer available')).toBeDefined();
    write('Do it anyway');
    expect(letter().getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    expect(saved(view)[0]).toMatchObject({ newSession: { profileId: reviewer.id } });
  });

  it('saves the permission mode it shows after a deleted profile is replaced', async () => {
    const view = await createView();
    const reviewer = await saveProfile(view, 'low');
    await view.plugin.profiles.remove(reviewer.id);
    await edit(view, { ...summarize, newSession: { profileId: reviewer.id } });
    const picker = openPicker();
    fireEvent.click(picker.getByRole('button', { name: /^Change model/ }));
    fireEvent.click(await picker.findByRole('option', { name: /sonnet/ }));
    await waitFor(() => expect(letter().getByRole('button', { name: /^Permission mode/ }).textContent).toBe('Auto'));
    expect(await save(view)).toMatchObject({ newSession: { model: sonnet.model, permissionMode: 'auto' } });
  });

  it('saves the effort it shows when the saved one is no longer offered', async () => {
    const view = await createView();
    await edit(view, { ...summarize, newSession: { ...sonnet, reasoning: 'medium' } });
    expect(chip().getAttribute('aria-label')).toMatch(/high$/i);
    expect(await save(view)).toEqual(summarize);
  });

  it('cannot be dismissed while it saves, so a failed save keeps its text', async () => {
    const view = await createView();
    await edit(view, migrate);
    const loading = deferred<void>();
    view.plugin.ensureConversationMetadataLoaded = () => loading.promise;
    write('Changed');
    fireEvent.click(letter().getByRole('button', { name: 'Save' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(letter()).toBeDefined();
    loading.reject(new Error('unreadable'));
    await waitFor(() => expect(Notice).toHaveBeenCalled());
    expect(letter().getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' }).value).toBe('Changed');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await closed();
    expect(saved(view)).toEqual([migrate]);
  });

  it('says so when its time passes while the user is writing', async () => {
    const view = await createView();
    await edit(view, checkBuild);
    vi.setSystemTime(new Date(onDay(0, 15, 31)));
    write('Too slow');
    expect(letter().getByRole('alert').textContent).toBe('This time has already passed.');
    expect(letter().getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
  });

  it('does not overwrite a prompt that was sent while its letter was open', async () => {
    const view = await createView();
    await edit(view, migrate);
    const loading = deferred<void>();
    const reached = deferred<void>();
    view.plugin.ensureConversationMetadataLoaded = () => { reached.resolve(); return loading.promise; };
    write('Changed too late');
    fireEvent.click(letter().getByRole('button', { name: 'Save' }));
    // It is sent while the edit's recipient is being checked.
    await reached.promise;
    view.mailbox.save({ id: migrate.id, recipientId: 'migration', rank: 1, message: migrate.message });
    loading.resolve();
    await waitFor(() => expect(Notice).toHaveBeenCalledWith('This was already sent or deleted.'));
    expect(view.mailbox.load('migration')).toMatchObject([{ message: { text: 'Continue the migration' } }]);
    expect(letter().getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' }).value).toBe('Changed too late');
  });

  it('writes dates in the plugin\'s language', async () => {
    setLocale('de');
    const view = await createView();
    await view.seed(summarize);
    fireEvent.click(view.ui.getByRole('button', { name: 'Mail & Zeitplan' }));
    fireEvent.click(view.ui.getByRole('button', { name: 'Zeitplan' }));
    fireEvent.click(view.ui.getByRole('button', { name: /^Summarize my notes/ }));
    const dialog = within(screen.getByRole('dialog', { name: 'Geplant' }));
    await dialog.findByRole('textbox', { name: 'Nachricht' });
    // A clock change overnight makes it an hour more or less than 21.
    const hours = Math.round((Date.parse(summarize.at) - noon.getTime()) / 3_600_000);
    expect(dialog.getByText(`Wird in ${hours} Stunden gesendet`)).toBeDefined();
    expect(dialog.getByRole('button', { name: /^Sendezeit Morgen, .* um 09:00$/ })).toBeDefined();
  });
});

it('schedules a repeating private letter and reopens the same series from Mail', async () => {
  const view = await createView();
  fireEvent.click(view.ui.getByRole('button', { name: 'New mail' }));
  const sheet = within(await screen.findByRole('dialog', { name: 'New letter' }));
  fireEvent.input(await sheet.findByRole('textbox', { name: 'Subject' }), { target: { value: 'Morning' } });
  fireEvent.input(sheet.getByRole('textbox', { name: 'Message' }), { target: { value: 'Check my plans' } });
  fireEvent.click(sheet.getByRole('button', { name: 'Change send time' }));
  fireEvent.click(sheet.getByRole('button', { name: 'Daily' }));
  expect(sheet.getByText(`Next run ${dayName(1)}`)).toBeDefined();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  fireEvent.click(sheet.getByRole('button', { name: 'Schedule' }));
  await waitFor(() => expect(view.plugin.scheduledPrompts.list()).toMatchObject([{
    title: 'Morning', mail: { kind: 'compose' }, repeat: { time: '09:00' }, newSession: { chat: 'new_chat' },
  }]));
  const editor = within(await screen.findByRole('dialog', { name: 'Scheduled' }));
  expect(await editor.findByRole('textbox', { name: 'Message' })).toHaveProperty('value', 'Check my plans');
  fireEvent.click(editor.getByRole('button', { name: 'Pause' }));
  expect(view.plugin.scheduledPrompts.list()[0].at).toBeNull();
});

it('keeps Mail navigation working after a schedule refresh', async () => {
  const view = await createView();
  await openScheduled(view);
  await view.seed(summarize);
  fireEvent.click(view.ui.getByRole('button', { name: 'Mail' }));
  fireEvent.click(view.ui.getByRole('button', { name: 'Schedule' }));
  fireEvent.click(view.ui.getByRole('button', { name: /^Summarize my notes/ }));
  expect(await letter().findByRole('textbox', { name: 'Title' })).toHaveProperty('value', 'Summarize my notes');
});
