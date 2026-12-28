import {
  AuthenticationError,
  authenticateNode,
  BroadcastOfflineError,
  ChannelResolutionError,
  type ChannelResolver,
  type NodeSoopChatOptions,
  RestrictedRoomError,
  resolveNodeChannel,
  type SoopAuthentication,
  SoopChat,
  SoopChatError,
} from 'soop-chat';
import { ProxyAgent, fetch as proxyFetch } from 'undici';

import type { AsyncStore } from './async-store.ts';
import {
  ApiError,
  type StorageErrorDetails,
  type StoredEvent,
  type Streamer,
  storageErrorDetails,
} from './types.ts';

const RETRY_INTERVAL_MS = 10_000;

export type ChatFactory = (
  options: NodeSoopChatOptions,
) => Pick<SoopChat, 'connect' | 'disconnect' | 'on' | 'state'>;
type BroadcastInfo = { broadcastNo: string; title: string | null };
export type BroadcastLookup = (
  id: string,
  signal: AbortSignal,
) => Promise<BroadcastInfo | null>;

const lookupBroadcast: BroadcastLookup = async (id, signal) => {
  const response = await fetch(
    `https://api-channel.sooplive.com/v1.1/channel/${encodeURIComponent(id)}/home/section/broad`,
    { signal, headers: { accept: 'application/json' } },
  );
  if (!response.ok) {
    throw new Error('방송 정보 조회에 실패했습니다.');
  }
  const text = await response.text();
  if (!text.trim()) {
    return null;
  }
  const data: unknown = JSON.parse(text);
  if (data === null) {
    return null;
  }
  if (typeof data !== 'object' || !('broadNo' in data)) {
    throw new Error('방송 번호를 확인할 수 없습니다.');
  }
  const number = data.broadNo;
  if (
    (typeof number === 'number' &&
      Number.isSafeInteger(number) &&
      number > 0) ||
    (typeof number === 'string' && /^[1-9]\d*$/.test(number))
  ) {
    const title = 'broadTitle' in data ? data.broadTitle : null;
    return {
      broadcastNo: String(number),
      title: typeof title === 'string' && title.trim() ? title : null,
    };
  }
  throw new Error('방송 번호를 확인할 수 없습니다.');
};

type State = 'stopped' | 'waiting' | 'connecting' | 'collecting' | 'error';
type StorageOperation = 'getStreamer' | 'restart' | 'markEnded' | 'saveEvent';
type StorageFailure = StorageErrorDetails & {
  streamerId: string;
  broadcastNo: string;
  operation: StorageOperation;
};
type Runner = {
  streamer: Streamer;
  chat: ReturnType<ChatFactory>;
  state: State;
  broadcastNo: string | null;
  pendingBroadcast: BroadcastInfo | null;
  lastBroadcastNo: string | null;
  blockedBroadcastNo: string | null;
  lastError: { code: string; message: string } | null;
  active: boolean;
  storageFailed: boolean;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout> | undefined;
  check: AbortController | undefined;
  offlineChecks: number;
  attempt: Promise<void> | undefined;
  unsubscribe: (() => void)[];
  writes: Map<Promise<void>, Set<string>>;
};

export class Collector {
  readonly store: AsyncStore;
  readonly runners = new Map<string, Runner>();
  readonly createChat: ChatFactory;
  readonly resolverOverride: ChannelResolver | undefined;
  readonly lookupBroadcast: BroadcastLookup;
  private readonly reportStorageError:
    | ((failure: StorageFailure) => void)
    | undefined;
  private readonly restarting = new Map<string, number>();
  private readonly startRetries = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private closing = false;
  private authentication: Promise<SoopAuthentication> | undefined;
  private authController = new AbortController();
  private credentials: Awaited<ReturnType<AsyncStore['getCredentials']>>;

  constructor(
    store: AsyncStore,
    createChat: ChatFactory = (options) => new SoopChat(options),
    resolver?: ChannelResolver,
    broadcastLookup: BroadcastLookup = lookupBroadcast,
    reportStorageError?: (failure: StorageFailure) => void,
  ) {
    this.store = store;
    this.createChat = createChat;
    this.resolverOverride = resolver;
    this.lookupBroadcast = broadcastLookup;
    this.reportStorageError = reportStorageError;
  }

  private resolve: ChannelResolver = async (id, context) => {
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout(10_000),
    ]);
    const request = { ...context, signal };
    if (this.resolverOverride) {
      return this.resolverOverride(id, request);
    }
    let usedProxy = false;
    const resolveChannel = async (authentication?: SoopAuthentication) => {
      const options = { ...request, authentication };
      try {
        return await resolveNodeChannel(id, options);
      } catch (error) {
        if (
          !(error instanceof RestrictedRoomError) ||
          error.reason !== 'region'
        ) {
          throw error;
        }
        const { regionProxyUrl } = await this.store.getSettings();
        signal.throwIfAborted();
        if (!regionProxyUrl) {
          throw error;
        }
        usedProxy = true;
        const dispatcher = new ProxyAgent(regionProxyUrl);
        try {
          return await resolveNodeChannel(id, {
            ...options,
            fetch: (input, init) => proxyFetch(input, { ...init, dispatcher }),
          });
        } finally {
          await dispatcher.destroy();
        }
      }
    };
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      if (!this.credentials) {
        return resolveChannel();
      }
      if (!this.authentication) {
        const pending = authenticateNode(this.credentials, {
          signal: AbortSignal.any([
            this.authController.signal,
            AbortSignal.timeout(10_000),
          ]),
        });
        this.authentication = pending;
        void pending.catch(() => {
          if (this.authentication === pending) {
            this.authentication = undefined;
          }
        });
      }
      const pending = this.authentication;
      try {
        const authentication = await pending;
        signal.throwIfAborted();
        return await resolveChannel(authentication);
      } catch (error) {
        // ponytail: soop-chat이 인증 필드 누락 코드를 제공하면 메시지 비교를 대체한다.
        const refreshAuthentication =
          (error instanceof RestrictedRoomError &&
            error.reason !== 'password' &&
            !(usedProxy && error.reason === 'region')) ||
          (error instanceof ChannelResolutionError &&
            error.message ===
              'SOOP live-info API omitted authenticated chat fields.');
        if (
          this.authentication === pending &&
          (error instanceof AuthenticationError || refreshAuthentication)
        ) {
          this.authentication = undefined;
        }
        if (attempt === 0 && refreshAuthentication) {
          continue;
        }
        throw error;
      }
    }
  };

  status(streamer: Streamer) {
    const runner = this.runners.get(streamer.streamer_id);
    return {
      streamerId: streamer.streamer_id,
      enabled: Boolean(streamer.enabled),
      state: runner?.state ?? 'stopped',
      broadcastNo: runner?.broadcastNo ?? null,
      lastError: runner?.lastError ?? null,
      roomPassword: streamer.room_password,
      retentionDays: streamer.retention_days,
    };
  }

  isActive(id: string, broadcastNo: string) {
    const runner = this.runners.get(id);
    return Boolean(
      runner?.active &&
        !runner.storageFailed &&
        (runner.broadcastNo === broadcastNo ||
          runner.lastBroadcastNo === broadcastNo),
    );
  }

  canDeleteBroadcast(id: string, broadcastNo: string) {
    const runner = this.runners.get(id);
    return (
      !this.restarting.has(id) &&
      !this.isActive(id, broadcastNo) &&
      !(
        runner?.active &&
        runner.state === 'connecting' &&
        !runner.broadcastNo
      ) &&
      !(
        runner?.active &&
        [...runner.writes.values()].some((batch) => batch.has(broadcastNo))
      )
    );
  }

  start(streamer: Streamer, lastBroadcastNo: string | null = null) {
    if (this.closing) {
      return;
    }
    const previous = this.runners.get(streamer.streamer_id);
    if (
      previous?.active &&
      !previous.storageFailed &&
      !previous.blockedBroadcastNo
    ) {
      this.cancelStartRetry(streamer.streamer_id);
      return;
    }
    lastBroadcastNo ??= previous?.lastBroadcastNo ?? null;
    const runner: Runner = {
      streamer,
      chat: undefined as unknown as ReturnType<ChatFactory>,
      state: 'waiting',
      broadcastNo: null,
      pendingBroadcast: null,
      lastBroadcastNo,
      blockedBroadcastNo: null,
      lastError: null,
      active: true,
      storageFailed: false,
      controller: new AbortController(),
      timer: undefined,
      check: undefined,
      offlineChecks: 0,
      attempt: undefined,
      unsubscribe: [],
      writes: new Map(),
    };
    const current = () =>
      runner.active &&
      !runner.storageFailed &&
      this.runners.get(streamer.streamer_id) === runner;
    runner.chat = this.createChat({
      streamerId: streamer.streamer_id,
      ...(streamer.room_password === null
        ? {}
        : { roomPassword: streamer.room_password }),
      reconnect: false,
      resolveChannel: async (id, context) => {
        const channel = await this.resolve(id, context);
        context.signal.throwIfAborted();
        if (!current()) {
          throw new DOMException('Connection cancelled', 'AbortError');
        }
        if (runner.lastBroadcastNo !== channel.broadcastNo) {
          this.endBroadcast(runner);
        }
        runner.broadcastNo = channel.broadcastNo;
        runner.lastBroadcastNo = channel.broadcastNo;
        return channel;
      },
    });
    runner.unsubscribe.push(
      runner.chat.on('event', (event) => {
        if (!current() || !runner.broadcastNo) {
          return;
        }
        this.saveEvent(runner, event);
      }),
      runner.chat.on('protocolError', ({ error, raw }) => {
        if (!current() || !runner.broadcastNo || !raw) {
          return;
        }
        this.saveEvent(runner, {
          type: 'protocolError',
          opcode: raw.opcode,
          receivedAt: Date.now(),
          raw,
          data: {
            code: error.code,
            message: '프로토콜 이벤트를 해석할 수 없습니다.',
          },
        });
      }),
      runner.chat.on('stateChange', ({ current: state }) => {
        if (!current()) {
          return;
        }
        if (state === 'connected') {
          runner.state = 'collecting';
          runner.lastError = null;
        } else if (state === 'closed') {
          this.cancelPoll(runner);
          runner.broadcastNo = null;
          runner.state = 'waiting';
          this.schedule(runner);
        }
      }),
      runner.chat.on('ended', ({ reason }) => {
        if (!current()) {
          return;
        }
        if (reason === 'offline') {
          this.endBroadcast(runner);
        }
        runner.broadcastNo = null;
        this.schedule(runner);
      }),
      runner.chat.on('error', () => {
        if (current()) {
          runner.lastError = {
            code: 'CONNECTION_ERROR',
            message: '채팅 연결에 오류가 발생했습니다.',
          };
        }
      }),
    );
    this.runners.set(streamer.streamer_id, runner);
    this.cancelStartRetry(streamer.streamer_id);
    if (previous?.active) {
      void this.dispose(previous);
    }
    this.attempt(runner);
  }

  scheduleStartRetry(id: string) {
    const key = id.toLowerCase();
    if (this.closing || this.startRetries.has(key)) {
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const streamer = await this.store.getStreamer(id, false);
        if (this.startRetries.get(key) !== timer) {
          return;
        }
        if (
          streamer.registered &&
          streamer.enabled &&
          !this.runners.has(streamer.streamer_id)
        ) {
          this.start(streamer);
        }
        this.startRetries.delete(key);
      } catch (error) {
        if (this.startRetries.get(key) !== timer) {
          return;
        }
        this.startRetries.delete(key);
        if (!(error instanceof ApiError && error.statusCode === 404)) {
          this.scheduleStartRetry(id);
        }
      }
    }, RETRY_INTERVAL_MS);
    this.startRetries.set(key, timer);
  }

  private cancelStartRetry(id: string) {
    const key = id.toLowerCase();
    clearTimeout(this.startRetries.get(key));
    this.startRetries.delete(key);
  }

  private async findBroadcast(runner: Runner, check?: AbortSignal) {
    const signal = AbortSignal.any([
      runner.controller.signal,
      ...(check ? [check] : []),
      AbortSignal.timeout(10_000),
    ]);
    const broadcast = await this.lookupBroadcast(
      runner.streamer.streamer_id,
      signal,
    );
    signal.throwIfAborted();
    return broadcast;
  }

  private attempt(runner: Runner, confirmedBroadcast?: BroadcastInfo) {
    if (!runner.active || runner.storageFailed || runner.attempt) {
      return;
    }
    const id = runner.streamer.streamer_id;
    if (!runner.blockedBroadcastNo) {
      runner.state = 'connecting';
    }
    let broadcastNo: string | null = null;
    runner.attempt = (async () => {
      const broadcast =
        confirmedBroadcast ?? (await this.findBroadcast(runner));
      broadcastNo = broadcast?.broadcastNo ?? null;
      if (!runner.active || runner.storageFailed) {
        return;
      }
      if (runner.lastBroadcastNo !== broadcastNo) {
        this.endBroadcast(runner);
      }
      if (runner.blockedBroadcastNo) {
        if (!broadcastNo || broadcastNo === runner.blockedBroadcastNo) {
          return;
        }
        runner.blockedBroadcastNo = null;
      }
      if (!broadcastNo) {
        throw new BroadcastOfflineError(id);
      }
      const targetBroadcastNo = broadcastNo;
      runner.state = 'connecting';
      let operation: StorageOperation = 'getStreamer';
      try {
        const streamer = await this.store.getStreamer(id);
        if (!runner.active || runner.storageFailed) {
          return;
        }
        if (streamer.room_password !== runner.streamer.room_password) {
          operation = 'restart';
          await this.restart(id, runner);
          return;
        }
      } catch (error) {
        this.failStorage(runner, targetBroadcastNo, operation, error);
        return;
      }
      runner.pendingBroadcast = broadcast;
      await runner.chat.connect();
    })()
      .catch((error: unknown) => {
        if (!runner.active || runner.storageFailed) {
          return;
        }
        if (runner.blockedBroadcastNo) {
          return;
        }
        runner.broadcastNo = null;
        if (error instanceof BroadcastOfflineError) {
          runner.state = 'waiting';
          runner.lastError = null;
          this.endBroadcast(runner);
        } else {
          runner.state = 'error';
          runner.lastError = {
            code:
              error instanceof SoopChatError ? error.code : 'CONNECTION_ERROR',
            message:
              error instanceof RestrictedRoomError
                ? `방송 접근이 제한되었습니다 (${error.reason}). 새 방송을 기다립니다.`
                : '방송에 접속할 수 없습니다.',
          };
          if (error instanceof RestrictedRoomError) {
            runner.blockedBroadcastNo = broadcastNo;
          }
        }
      })
      .finally(() => {
        runner.attempt = undefined;
        this.schedule(runner);
      });
  }

  private checkBroadcast(runner: Runner) {
    const currentBroadcastNo = runner.broadcastNo;
    if (
      !runner.active ||
      runner.storageFailed ||
      runner.state !== 'collecting' ||
      !currentBroadcastNo
    ) {
      return;
    }
    const check = new AbortController();
    runner.check = check;
    runner.attempt = (async () => {
      const broadcast = await this.findBroadcast(runner, check.signal);
      check.signal.throwIfAborted();
      if (broadcast?.broadcastNo === currentBroadcastNo) {
        runner.offlineChecks = 0;
        return null;
      }
      if (broadcast === null && ++runner.offlineChecks < 2) {
        return null;
      }

      await runner.chat.disconnect();
      if (!runner.active || runner.storageFailed) {
        return null;
      }
      this.endBroadcast(runner);
      return broadcast;
    })()
      .catch(() => {
        runner.offlineChecks = 0;
        return null;
      })
      .then((broadcast) => {
        runner.check = undefined;
        runner.attempt = undefined;
        if (broadcast === null || runner.storageFailed) {
          this.schedule(runner);
        } else {
          this.attempt(runner, broadcast);
        }
      });
  }

  private write(
    runner: Runner,
    broadcastNo: string,
    operation: StorageOperation,
    request: Promise<void>,
  ) {
    const batch = runner.writes.get(request);
    if (batch) {
      batch.add(broadcastNo);
      return;
    }
    runner.writes.set(request, new Set([broadcastNo]));
    void request
      .catch((error: unknown) => {
        if (runner.active) {
          this.failStorage(runner, broadcastNo, operation, error);
        }
      })
      .finally(() => runner.writes.delete(request));
  }

  private endBroadcast(runner: Runner) {
    const broadcastNo = runner.lastBroadcastNo;
    if (!broadcastNo) {
      return;
    }
    runner.lastBroadcastNo = null;
    this.write(
      runner,
      broadcastNo,
      'markEnded',
      this.store.markEnded(runner.streamer.streamer_id, broadcastNo),
    );
  }

  private saveEvent(runner: Runner, event: StoredEvent) {
    if (!runner.broadcastNo) {
      return;
    }
    const pending = runner.pendingBroadcast;
    runner.pendingBroadcast = null;
    this.write(
      runner,
      runner.broadcastNo,
      'saveEvent',
      this.store.saveEvent(
        runner.streamer.streamer_id,
        runner.broadcastNo,
        event,
        pending?.broadcastNo === runner.broadcastNo ? pending.title : null,
      ),
    );
  }

  private schedule(runner: Runner) {
    if (!runner.active || runner.timer || runner.attempt) {
      return;
    }
    const collecting =
      runner.state === 'collecting' && runner.broadcastNo !== null;
    runner.timer = setTimeout(
      () => {
        runner.timer = undefined;
        if (runner.storageFailed) {
          this.retryStorage(runner);
        } else if (collecting) {
          this.checkBroadcast(runner);
        } else {
          this.attempt(runner);
        }
      },
      collecting ? 30_000 : RETRY_INTERVAL_MS,
    );
  }

  private retryStorage(runner: Runner) {
    const id = runner.streamer.streamer_id;
    runner.attempt = this.store
      .getStreamer(id, false)
      .then(async (streamer) => {
        if (!runner.active || this.runners.get(id) !== runner) {
          return;
        }
        if (streamer.registered && streamer.enabled) {
          this.start(streamer);
        } else {
          await this.detach(id);
        }
      })
      .catch(() => {})
      .finally(() => {
        runner.attempt = undefined;
        this.schedule(runner);
      });
  }

  private cancelPoll(runner: Runner) {
    runner.check?.abort();
    runner.offlineChecks = 0;
    if (runner.timer) {
      clearTimeout(runner.timer);
    }
    runner.timer = undefined;
  }

  private failStorage(
    runner: Runner,
    broadcastNo: string,
    operation: StorageOperation,
    error: unknown,
  ) {
    if (
      this.closing ||
      this.runners.get(runner.streamer.streamer_id) !== runner ||
      runner.storageFailed
    ) {
      return;
    }
    // A replacement can fail after disconnecting the runner it was meant to replace.
    runner.active = true;
    runner.storageFailed = true;
    runner.controller.abort();
    runner.state = 'error';
    runner.lastError = {
      code: 'STORAGE_ERROR',
      message: '채팅 저장에 실패했습니다. 잠시 후 자동으로 다시 시도합니다.',
    };
    this.cancelPoll(runner);
    runner.broadcastNo = null;
    void runner.chat.disconnect().catch(() => {});
    this.reportStorageError?.({
      streamerId: runner.streamer.streamer_id,
      broadcastNo,
      operation,
      ...storageErrorDetails(error),
    });
    this.schedule(runner);
  }

  private async dispose(runner: Runner) {
    runner.active = false;
    runner.controller.abort();
    this.cancelPoll(runner);
    for (const off of runner.unsubscribe) {
      off();
    }
    await runner.chat.disconnect().catch(() => {});
    await Promise.allSettled([...runner.writes.keys()]);
  }

  private async detach(id: string) {
    const runner = this.runners.get(id);
    if (!runner) {
      return;
    }
    this.runners.delete(id);
    await this.dispose(runner);
  }

  async stop(id: string) {
    this.cancelStartRetry(id);
    await this.detach(id);
    await this.store.waitForWrites(id);
  }

  async restart(id: string, expected?: Runner) {
    const streamer = await this.store.getStreamer(id, false);
    const canonical = streamer.streamer_id;
    const previous = this.runners.get(canonical);
    if (
      this.closing ||
      (expected && (expected !== previous || expected.storageFailed))
    ) {
      return;
    }
    this.restarting.set(canonical, (this.restarting.get(canonical) ?? 0) + 1);
    try {
      if (previous?.active) {
        await this.dispose(previous);
      }
      if (this.closing || this.runners.get(canonical) !== previous) {
        return;
      }
      if (streamer.registered && streamer.enabled) {
        this.start(streamer);
      } else {
        this.runners.delete(canonical);
      }
    } finally {
      const remaining = (this.restarting.get(canonical) ?? 1) - 1;
      if (remaining) {
        this.restarting.set(canonical, remaining);
      } else {
        this.restarting.delete(canonical);
      }
    }
  }

  async reloadCredentials() {
    const credentials = await this.store.getCredentials();
    this.authController.abort();
    this.authController = new AbortController();
    this.authentication = undefined;
    this.credentials = credentials;
  }

  async shutdown() {
    this.closing = true;
    this.authController.abort();
    for (const timer of this.startRetries.values()) {
      clearTimeout(timer);
    }
    this.startRetries.clear();
    await Promise.all([...this.runners.keys()].map((id) => this.stop(id)));
  }
}
