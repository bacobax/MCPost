/**
 * In-process events (SPEC §7). v1 has no listeners: this is where a Notifier will plug in.
 * A listener that throws never affects the code that emitted the event.
 */

export interface ThreadMessageAdded {
  threadId: string;
  mailboxId: string;
  subject: string;
  from: string[];
  date: string | null;
  /** The first 200 characters of the text. Untrusted email content (SPEC §8.1). */
  snippet: string;
}

export interface Events {
  'thread.message_added': ThreadMessageAdded;
}

export interface EventBus {
  on<K extends keyof Events>(name: K, listener: (event: Events[K]) => void): void;
  emit<K extends keyof Events>(name: K, event: Events[K]): void;
}

export function createEventBus(): EventBus {
  const listeners: { [K in keyof Events]: Array<(event: Events[K]) => void> } = { 'thread.message_added': [] };
  return {
    on(name, listener) {
      listeners[name].push(listener);
    },
    emit(name, event) {
      for (const listener of listeners[name]) {
        try {
          listener(event);
        } catch {
          // Not the emitter's problem.
        }
      }
    },
  };
}
