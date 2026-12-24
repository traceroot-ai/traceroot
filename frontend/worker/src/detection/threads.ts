/**
 * The conversations in a trace. An agent resends its history on every model
 * call, so each call's input is aligned with its thread's last conversation
 * (the previous call's input and output): a message found there is a replay,
 * any other is new. A sub-agent's calls hold other messages, so they form a
 * thread of their own.
 */

import type { CallRef, Msg } from "./transcript-messages.js";

/** Two system prompts are one prompt, changed, when they share this much of the longer. */
const SAME_PROMPT_MIN_RATIO = 0.9;
/** A run that starts inside a conversation, not at its head, needs this many messages. */
const MIN_INSIDE_RUN = 2;
/** Places in a conversation tried as the start of a run. */
const MAX_RUN_STARTS = 32;

interface SystemPrompt {
  text: string;
  /** The span that sent it. */
  span: number;
}

interface Thread {
  id: number;
  /** Message keys of the thread's last input plus its output: what the next call replays. */
  keys: string[];
  /** Where each key is in `keys`; built when needed, dropped when `keys` changes. */
  positions?: Map<string, number[]>;
  /** The thread's last system prompt. */
  system?: SystemPrompt;
  tools?: string;
}

/** What differs between a system prompt and the thread's previous one. */
export interface SystemChange {
  /** The span that sent the previous prompt. */
  previousSpan: number;
  was: string;
  now: string;
}

/** What a model call's input adds to its thread. */
export interface ThreadInput {
  thread: number;
  /** The tools offered, one per line, when the thread was not last offered the same. */
  newTools?: string;
  newMessages: { msg: Msg; systemChange?: SystemChange }[];
  replayed: number;
}

/** A tool call a model made, and where. */
export interface ModelCall extends CallRef {
  span: number;
  thread: number;
}

export class Threads {
  /** Every tool call the outputs made, in the order they were recorded. */
  readonly calls: ModelCall[] = [];
  private readonly threads: Thread[] = [];
  /** The threads whose last conversation holds each key: the only ones a call can join. */
  private readonly threadsByKey = new Map<string, Set<Thread>>();
  private readonly threadBySpan = new Map<number, Thread>();

  get count(): number {
    return this.threads.length;
  }

  /** The thread a model call's span belongs to, once its input or output is recorded. */
  threadOf(span: number): number | undefined {
    return this.threadBySpan.get(span)?.id;
  }

  /** Records a call's input, which needs at least one message, as its thread's conversation. */
  recordInput(span: number, messages: Msg[], tools: string[]): ThreadInput {
    const thread = this.pick(messages);
    this.threadBySpan.set(span, thread);
    const result: ThreadInput = { thread: thread.id, newMessages: [], replayed: 0 };

    const toolText = tools.join("\n");
    if (toolText && toolText !== thread.tools) {
      thread.tools = toolText;
      result.newTools = toolText;
    }

    const replayed = replays(thread, messages);
    messages.forEach((msg, i) => {
      if (msg.empty) return;
      const previous = thread.system;
      // A replayed prompt keeps citing the span that showed it.
      if (msg.role === "system" && (!replayed[i] || previous?.text !== msg.text))
        thread.system = { text: msg.text, span };
      if (replayed[i]) {
        result.replayed++;
        return;
      }
      result.newMessages.push({
        msg,
        systemChange: msg.role === "system" ? systemChange(msg.text, previous) : undefined,
      });
    });

    this.clear(thread);
    for (const msg of messages) this.append(thread, msg.key);
    return result;
  }

  /**
   * Records a call's output and returns its thread: the one `inputSpan`
   * joined, or a new one when that span's input was not recorded.
   */
  recordOutput(span: number, messages: Msg[], inputSpan: number): number {
    const thread = this.threadBySpan.get(inputSpan) ?? this.open();
    this.threadBySpan.set(span, thread);
    for (const msg of messages) {
      if (msg.empty) continue;
      this.append(thread, msg.key);
      for (const call of msg.calls) this.calls.push({ ...call, span, thread: thread.id });
    }
    return thread.id;
  }

  private open(): Thread {
    const thread: Thread = { id: this.threads.length + 1, keys: [] };
    this.threads.push(thread);
    return thread;
  }

  private clear(thread: Thread) {
    for (const key of thread.keys) this.threadsByKey.get(key)?.delete(thread);
    thread.keys = [];
    thread.positions = undefined;
  }

  private append(thread: Thread, key: string) {
    thread.keys.push(key);
    thread.positions = undefined;
    const holders = this.threadsByKey.get(key);
    if (holders) holders.add(thread);
    else this.threadsByKey.set(key, new Set([thread]));
  }

  /**
   * The thread whose last conversation holds the longest run of `messages`
   * from their start. A slightly changed system prompt still matches when the
   * messages after it are the thread's. A similar prompt alone does not:
   * agents built from one template are separate conversations.
   */
  private pick(messages: Msg[]): Thread {
    const [first, second] = messages;
    const candidates = new Set(this.threadsByKey.get(first.key));
    if (first.role === "system" && second)
      for (const thread of this.threadsByKey.get(second.key) ?? []) candidates.add(thread);

    let best: Thread | undefined;
    let bestLength = 0;
    // In thread order, so the first of equal runs wins.
    for (const thread of [...candidates].sort((x, y) => x.id - y.id)) {
      let length = alignedRun(thread, messages, 0);
      if (length === 0 && first.role === "system" && thread.system) {
        const rest = alignedRun(thread, messages, 1);
        if (rest > 0 && changedPart(first.text, thread.system.text)) length = rest + 1;
      }
      if (length > bestLength) {
        best = thread;
        bestLength = length;
      }
    }
    return best ?? this.open();
  }
}

function positionsOf(thread: Thread): Map<string, number[]> {
  if (thread.positions) return thread.positions;
  const positions = new Map<string, number[]>();
  thread.keys.forEach((key, i) => {
    const list = positions.get(key);
    if (list) list.push(i);
    else positions.set(key, [i]);
  });
  thread.positions = positions;
  return positions;
}

/**
 * The longest run of `messages` from `from` on that the conversation holds in
 * one place: at its head, or inside it when a sliding window has dropped the
 * oldest messages. A single message found inside is more likely a new one
 * that repeats it, such as a hand-off note, hence MIN_INSIDE_RUN.
 */
function alignedRun(thread: Thread, messages: Msg[], from: number): number {
  if (from >= messages.length) return 0;
  const { keys } = thread;
  const starts = positionsOf(thread).get(messages[from].key) ?? [];
  let best = 0;
  for (const start of starts.slice(0, MAX_RUN_STARTS)) {
    let length = 0;
    while (
      from + length < messages.length &&
      start + length < keys.length &&
      messages[from + length].key === keys[start + length]
    )
      length++;
    if (start === from || length >= MIN_INSIDE_RUN) best = Math.max(best, length);
    if (from + best === messages.length) break;
  }
  return best;
}

/**
 * Which of `messages` replay the thread's last conversation. Each is looked
 * for after the last one found, so a second "Thanks" is a replay only when
 * the conversation holds a second one there.
 */
function replays(thread: Thread, messages: Msg[]): boolean[] {
  const positions = positionsOf(thread);
  // Per key, how many of its positions are behind `next`, so each is passed over once.
  const passed = new Map<string, number>();
  let next = 0;
  return messages.map((msg) => {
    const at = positions.get(msg.key);
    if (msg.empty || !at) return false;
    let k = passed.get(msg.key) ?? 0;
    while (k < at.length && at[k] < next) k++;
    passed.set(msg.key, k);
    if (k === at.length) return false;
    next = at[k] + 1;
    return true;
  });
}

/** What changed between two system prompts; null when they share too little to be one prompt. */
function changedPart(text: string, previous: string): { was: string; now: string } | null {
  const max = Math.min(text.length, previous.length);
  let head = 0;
  while (head < max && text[head] === previous[head]) head++;
  let tail = 0;
  while (tail < max - head && text[text.length - 1 - tail] === previous[previous.length - 1 - tail])
    tail++;
  if (head + tail < SAME_PROMPT_MIN_RATIO * Math.max(text.length, previous.length)) return null;
  // Out to whole words, so "10:01" to "10:02" reads as that, not "1" to "2".
  while (head > 0 && !/\s/.test(text[head - 1])) head--;
  while (tail > 0 && !/\s/.test(text[text.length - tail])) tail--;
  return {
    was: previous.slice(head, previous.length - tail).trim(),
    now: text.slice(head, text.length - tail).trim(),
  };
}

function systemChange(text: string, previous: SystemPrompt | undefined): SystemChange | undefined {
  if (!previous || previous.text === text) return undefined;
  const change = changedPart(text, previous.text);
  return change ? { previousSpan: previous.span, ...change } : undefined;
}
