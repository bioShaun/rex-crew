import { describe, it, expect } from 'bun:test';
import { parseRecipients } from '../src/core/address.js';

describe('address.ts (§5.3 Addressing Rules)', () => {
  const knownHandles = ['planner', 'executor', 'reviewer'];

  it('explicit --to takes priority over leading @handle in text', () => {
    const recipients = parseRecipients('@planner please check this', ['executor'], knownHandles);
    expect(recipients).toEqual(['executor']);
  });

  it('leading consecutive @handle tokens are parsed as recipients', () => {
    const r1 = parseRecipients('@planner: please do this', undefined, knownHandles);
    expect(r1).toEqual(['planner']);

    const r2 = parseRecipients('@planner, @executor please review', undefined, knownHandles);
    expect(r2).toEqual(['planner', 'executor']);

    const r3 = parseRecipients('@planner @executor: hello team', undefined, knownHandles);
    expect(r3).toEqual(['planner', 'executor']);
  });

  it('@ in middle of sentence does NOT address (treated as broadcast)', () => {
    const r1 = parseRecipients('Hello @planner, how are you?', undefined, knownHandles);
    expect(r1).toEqual([]);

    const r2 = parseRecipients('Please cc @executor on the pr', undefined, knownHandles);
    expect(r2).toEqual([]);
  });

  it('unknown handle throws readable error', () => {
    expect(() => {
      parseRecipients('@stranger please help', undefined, knownHandles);
    }).toThrow(/Unknown handle.*stranger/);

    expect(() => {
      parseRecipients('hello', ['ghost'], knownHandles);
    }).toThrow(/Unknown handle.*ghost/);
  });
});
