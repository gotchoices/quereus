/** Channel name prefix. Not `CrossTabSync`'s: that channel carries rows to the application. */
const CHANNEL_PREFIX = 'quereus-store-changes:';

/** The object stores a committed write changed. Carries no rows. */
interface StoreChangeMessage {
	type: 'stores-changed';
	storeNames: string[];
}

function isStoreChangeMessage(data: unknown): data is StoreChangeMessage {
	const message = data as Partial<StoreChangeMessage> | null | undefined;
	return message?.type === 'stores-changed' && Array.isArray(message.storeNames);
}

/**
 * Tells the other providers on one IndexedDB database, in other tabs or this one, which
 * object stores a committed write changed, so that they drop what they cached of them.
 *
 * This keeps a tab that only reads fresh. It is not what keeps writes right: a message can
 * arrive after the receiver's next statement has begun, which is why every transaction starts
 * with empty caches as well (`KVStoreProvider.invalidateAllCaches`).
 *
 * NOTE: a tab killed between its commit and its message leaves a reading tab with old rows until
 * that tab's next transaction, or the next write to the store anywhere. If that ever matters,
 * give cached entries a maximum age.
 */
export class StoreChangeChannel {
	private channel: BroadcastChannel | null = null;

	/** @param onStoresChanged Called with the names another provider reports. */
	constructor(databaseName: string, onStoresChanged: (storeNames: readonly string[]) => void) {
		if (typeof BroadcastChannel === 'undefined') return;

		const channel = new BroadcastChannel(`${CHANNEL_PREFIX}${databaseName}`);
		channel.onmessage = (event: MessageEvent<unknown>) => {
			if (isStoreChangeMessage(event.data)) onStoresChanged(event.data.storeNames);
		};
		// Node keeps the process alive for an open channel; browsers have no `unref`.
		(channel as { unref?: () => void }).unref?.();
		this.channel = channel;
	}

	/** Whether changes made elsewhere are being heard. Without that, nothing may be cached. */
	get isOpen(): boolean {
		return this.channel !== null;
	}

	/**
	 * Report stores a write has changed. Call it once the write has committed. Never throws:
	 * the write is stored whether or not the others hear of it.
	 */
	publish(storeNames: readonly string[]): void {
		if (!this.channel || storeNames.length === 0) return;
		const message: StoreChangeMessage = { type: 'stores-changed', storeNames: [...storeNames] };
		try {
			this.channel.postMessage(message);
		} catch (e) {
			console.warn('Failed to tell other tabs about changed stores:', e);
		}
	}

	close(): void {
		this.channel?.close();
		this.channel = null;
	}
}
