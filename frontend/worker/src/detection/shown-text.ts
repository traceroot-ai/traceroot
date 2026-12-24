/** The text a transcript's turns show, for finding what of another span's text is new. */

import { canonical, leftover } from "./messages.js";
import { type Msg, squash } from "./transcript-messages.js";
import type { JsonValue } from "./typesafe-client.js";

/** How many of the latest turns a text is compared with for overlap, so a long trace stays linear. */
const CONTEXT_SCAN_TURNS = 500;

/** The part of a text no turn shows. */
export interface UnshownText {
  text: string;
  /** The span whose turn shows the rest of it. */
  beyond?: number;
}

const fieldKey = (name: string, value: JsonValue) => `${name}\u0000${canonical(value)}`;

export class ShownText {
  private readonly turns: { text: string; span: number }[] = [];
  /** Every text in `turns`, for finding an equal one however far back. */
  private readonly texts = new Set<string>();
  private readonly messageKeys = new Set<string>();
  /** Fields shown beside messages, by name and value. */
  private readonly fieldKeys = new Set<string>();

  addTurn(turn: { text: string; span: number }) {
    const text = squash(turn.text);
    this.turns.push({ text, span: turn.span });
    this.texts.add(text);
  }

  addMessage(msg: Msg) {
    this.messageKeys.add(msg.key);
  }

  unshownMessages(messages: Msg[]): Msg[] {
    return messages.filter((msg) => !this.messageKeys.has(msg.key));
  }

  addFields(fields: Record<string, JsonValue>) {
    for (const [name, value] of Object.entries(fields)) this.fieldKeys.add(fieldKey(name, value));
  }

  unshownFields(fields: Record<string, JsonValue>): Record<string, JsonValue> {
    return Object.fromEntries(
      Object.entries(fields).filter(([name, value]) => !this.fieldKeys.has(fieldKey(name, value))),
    );
  }

  /**
   * Null when a turn shows all of `text`. An equal text is found in any turn,
   * one that overlaps in the last CONTEXT_SCAN_TURNS.
   */
  unshown(text: string): UnshownText | null {
    const flat = squash(text);
    if (!flat || this.texts.has(flat)) return null;
    const oldest = Math.max(0, this.turns.length - CONTEXT_SCAN_TURNS);
    for (let i = this.turns.length - 1; i >= oldest; i--) {
      const rest = leftover(flat, this.turns[i].text);
      if (rest !== null) return rest ? { text: rest, beyond: this.turns[i].span } : null;
    }
    return { text };
  }
}
