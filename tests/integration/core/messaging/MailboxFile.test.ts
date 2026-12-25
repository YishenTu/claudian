import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { testTime } from '@test/helpers/testClock';

import type { InstallationKey } from '@/core/device/InstallationKey';
import { MailboxFile, type TimedMessage, type WaitingMessage } from '@/core/messaging/MailboxFile';

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return { ...actual, renameSync: vi.fn(actual.renameSync), writeFileSync: vi.fn(actual.writeFileSync) };
});

const LAPTOP = `device-${'a'.repeat(64)}` as InstallationKey;
const DESKTOP = `device-${'b'.repeat(64)}` as InstallationKey;
const waiting = (id: string, rank: number, recipientId = 'recipient'): WaitingMessage =>
  ({ id, recipientId, rank, message: { sender: { kind: 'user' }, text: `Message ${id}` } });

function setup() {
  const vaultPath = mkdtempSync(join(tmpdir(), 'claudian-mailbox-'));
  onTestFinished(() => rmSync(vaultPath, { recursive: true, force: true }));
  return { vaultPath, file: join(vaultPath, '.claudian', 'mailbox', `${LAPTOP}.json`), laptop: new MailboxFile(vaultPath, LAPTOP) };
}

it('keeps each device\'s messages in its own file, in delivery order, and leaves nothing behind once empty', () => {
  const { vaultPath, file, laptop } = setup();
  for (const message of [waiting('second', 2), waiting('urgent', -3), waiting('elsewhere', 1, 'other')]) laptop.save(message);

  const desktop = new MailboxFile(vaultPath, DESKTOP);
  expect(desktop.recipientIds).toEqual([]);
  expect(new MailboxFile(vaultPath, LAPTOP).load('recipient').map(message => message.id)).toEqual(['urgent', 'second']);

  laptop.remove(['urgent', 'second']);
  expect(laptop.recipientIds).toEqual(['other']);
  laptop.remove(['elsewhere']);
  expect(existsSync(file)).toBe(false);
});

it('keeps a timed message out of its recipient\'s queue until it is saved again as waiting', () => {
  const { laptop } = setup();
  const timed = (id: string, minutes: number): TimedMessage =>
    ({ id, recipientId: 'recipient', at: testTime({ minutes }), message: { sender: { kind: 'user' }, text: `Message ${id}` } });
  laptop.save(timed('later', 60));
  laptop.save(timed('sooner', 30));
  laptop.save(waiting('now', 1));

  expect(laptop.scheduled).toEqual([timed('sooner', 30), timed('later', 60)]);
  expect(laptop.load('recipient')).toEqual([waiting('now', 1)]);
  laptop.remove(['now']);
  expect(laptop.recipientIds).toEqual([]);

  laptop.save(waiting('sooner', 2));
  expect(laptop.scheduled).toEqual([timed('later', 60)]);
  expect(laptop.load('recipient')).toEqual([waiting('sooner', 2)]);
});

it('leaves out a repeating run without the title that lists it for the user', () => {
  const { file, laptop } = setup();
  const run = {
    id: 'run', recipientId: 'recipient', at: testTime({ minutes: 30 }), title: 'Daily review', taskId: 'review',
    message: { sender: { kind: 'user' as const }, text: 'Review today' },
  };
  laptop.save(run);
  writeFileSync(file, JSON.stringify([run, { ...run, id: 'untitled', title: undefined }]));
  expect(laptop.scheduled).toEqual([run]);
});

it('honors a message deleted from the file by hand', () => {
  const { file, laptop } = setup();
  laptop.save(waiting('kept', 1));
  laptop.save(waiting('deleted', 2));
  const stored = JSON.parse(readFileSync(file, 'utf8')) as WaitingMessage[];
  writeFileSync(file, JSON.stringify(stored.filter(message => message.id !== 'deleted')));

  laptop.save(waiting('later', 3));
  expect(laptop.load('recipient').map(message => message.id)).toEqual(['kept', 'later']);
});

it('keeps earlier messages and refuses the new one when the disk is full', () => {
  const { file, laptop } = setup();
  laptop.save(waiting('earlier', 1));
  vi.mocked(writeFileSync).mockImplementationOnce(() => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });

  expect(() => laptop.save(waiting('refused', 2))).toThrow('disk full');
  expect(laptop.load('recipient').map(message => message.id)).toEqual(['earlier']);
  expect(readdirSync(dirname(file))).toEqual([`${LAPTOP}.json`]);
});

it('still saves while another program keeps the file from being replaced', () => {
  const { file, laptop } = setup();
  laptop.save(waiting('earlier', 1));
  vi.mocked(renameSync).mockImplementationOnce(() => { throw Object.assign(new Error('locked'), { code: 'EPERM' }); });

  laptop.save(waiting('later', 2));
  expect(laptop.load('recipient').map(message => message.id)).toEqual(['earlier', 'later']);
  expect(readdirSync(dirname(file))).toEqual([`${LAPTOP}.json`]);
});

it('leaves a file it cannot parse as it is, and refuses new messages until it is fixed', () => {
  const { file, laptop } = setup();
  laptop.save(waiting('earlier', 1));
  const conflicted = `<<<<<<< HEAD\n${readFileSync(file, 'utf8')}`;
  writeFileSync(file, conflicted);

  expect(laptop.load('recipient')).toEqual([]);
  expect(() => laptop.save(waiting('later', 2))).toThrow(`${LAPTOP}.json`);
  expect(readFileSync(file, 'utf8')).toBe(conflicted);
});
