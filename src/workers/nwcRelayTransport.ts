import { NostrRuntime } from 'nostr-pubsub';
import { verifyEvent, type Event } from 'nostr-tools/pure';
import type { NwcTransport } from './nwcClient';

const INFO_TIMEOUT_MS = 6_000;
const LISTEN_TIMEOUT_MS = 3_000;
const PUBLISH_TIMEOUT_MS = 10_000;

/** Talks to the relays of a connection only; its traffic never mixes with public browsing. */
export function createNwcRelayTransport(): NwcTransport {
  let runtime: NostrRuntime | null = null;
  // Relays do not keep a wallet's answer, so a request waits until a relay says it is listening for one.
  let listening = Promise.resolve();
  // Relays are named per call, so an unused connection closes by itself.
  const open = () => (runtime ??= new NostrRuntime({
    relays: [],
    verifyEvent,
    maxFiltersPerBatch: 1, // wallet relays can be small and simple: one question per request
    maxReconnectDelayMs: 2_000, // a person who tries again should not be refused for a minute
    historyTimeoutMs: INFO_TIMEOUT_MS, // also how long a slow relay may take to connect
    publishTimeoutMs: PUBLISH_TIMEOUT_MS,
    onError: (error) => console.debug('Wallet connect relay:', error.message),
  }));

  return {
    info(connection) {
      return new Promise((resolve) => {
        let best: Event | null = null;
        const finish = () => {
          resolve(best);
          queueMicrotask(() => subscription.close());
        };
        const subscription = open().subscribe(
          [{ kinds: [13_194], authors: [connection.walletPubkey], limit: 2 }],
          {
            onEvent: (event) => {
              if (!best || event.created_at > best.created_at) best = event as Event;
            },
            // The first relay that knows the wallet is enough.
            onSource: () => { if (best) finish(); },
            onEose: finish,
          },
          { relays: connection.relays, cache: 'network-only', persist: 'background', deadline: Date.now() + INFO_TIMEOUT_MS },
        );
      });
    },

    subscribe(connection, filter, onEvent) {
      let ready = () => {};
      listening = new Promise((resolve) => { ready = resolve; });
      const subscription = open().subscribe(
        [filter],
        { onEvent: (event) => onEvent(event as Event), onSource: ({ complete }) => { if (complete) ready(); }, onEose: ready },
        { relays: connection.relays, cache: 'network-only', persist: 'background', deadline: Date.now() + LISTEN_TIMEOUT_MS },
      );
      return () => {
        ready();
        subscription.close();
      };
    },

    async publish(connection, event) {
      const connected = open(); // stays closed when the wallet is disconnected while this waits
      await listening;
      // Never queued: a payment request must not go out again after the person was told it failed.
      const { remoteAccepted } = await connected.publish(event, { relays: connection.relays, requireAck: true, queue: false });
      if (!remoteAccepted) throw new Error('rejected');
    },

    close() {
      void runtime?.close();
      runtime = null;
    },
  };
}
