import { NativeEventEmitter } from 'react-native';
import ReactNativeThread from './NativeReactNativeThread';

export type ThreadTask =
  | ((args: any, resolveThreadMessage: (data: unknown) => void) => void)
  | string;

export type ThreadInfo = {
  readonly id: number;
  readonly name: string;
};

export type ThreadError = {
  message: string;
  stack: string;
};

export type ThreadHandle = {
  readonly id: number;
  readonly name: string;
  run(task: ThreadTask, params?: unknown): Promise<unknown>;
  destroy(): void;
};

const _emitter = new NativeEventEmitter(ReactNativeThread);
const RN_THREAD_MESSAGE_EVENT = 'RNThreadMessage';

const _registry = new Map<number, ThreadInfo>();

function _findByName(name: string): ThreadInfo | undefined {
  for (const info of _registry.values()) {
    if (info.name === name) return info;
  }
  return undefined;
}

function _register(id: number, name: string): void {
  _registry.set(id, { id, name });
}

function _unregister(id: number): void {
  _registry.delete(id);
}

function _isBytecode(src: string): boolean {
  return (
    src.includes('[bytecode]') ||
    /^\s*function\s*\(\)\s*\{\s*bytecode\s*\}/.test(src)
  );
}

function _serializeValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'function') {
    const src = value.toString();
    if (_isBytecode(src)) {
      if (__DEV__) {
        console.warn(
          '[react-native-thread] A function param returned a Hermes bytecode placeholder. ' +
            "Add the Babel plugin: plugins: ['@rn-org/react-native-thread/babel-plugin']"
        );
      }
      return 'undefined';
    }
    return src;
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  if (Array.isArray(value))
    return '[' + value.map(_serializeValue).join(',') + ']';
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.__rnThreadFn === 'string') {
      return '(' + rec.__rnThreadFn + ')';
    }
    const entries = Object.entries(rec)
      .map(([k, v]) => `${JSON.stringify(k)}:${_serializeValue(v)}`)
      .join(',');
    return '{' + entries + '}';
  }
  return String(value);
}

function _wrapWithErrorHandler(code: string): string {
  return `try { ${code} } catch(__e__) { resolveThreadMessage(JSON.stringify({ __rnThreadError: true, message: __e__.message || String(__e__), stack: __e__.stack || '' })); }`;
}

function toCode(task: ThreadTask, params?: unknown): string {
  if (typeof task === 'string') {
    const paramsCode =
      params !== undefined ? _serializeValue(params) : 'undefined';
    return _wrapWithErrorHandler(`var __params__ = ${paramsCode};\n${task}`);
  }

  const src = task.toString();
  if (_isBytecode(src)) {
    if (__DEV__) {
      console.warn(
        '[react-native-thread] fn.toString() returned a Hermes bytecode placeholder. ' +
          "Add the Babel plugin: plugins: ['@rn-org/react-native-thread/babel-plugin']"
      );
    }
    return '/* bytecode: no-op */';
  }

  const argsStr = params !== undefined ? _serializeValue(params) : 'undefined';
  return _wrapWithErrorHandler(`(${src})(${argsStr}, resolveThreadMessage)`);
}

const SHARED_THREAD_NAME = 'RNOrgThread';
let _sharedThreadId: number | null = null;

function getSharedThread(): number {
  if (_sharedThreadId === null) {
    _sharedThreadId = ReactNativeThread.createThread();
    _register(_sharedThreadId, SHARED_THREAD_NAME);
  }
  return _sharedThreadId;
}

export function runOnJS(task: ThreadTask, params?: unknown): void {
  ReactNativeThread.runOnThread(getSharedThread(), toCode(task, params));
}

export function runOnNewJS(
  task: ThreadTask,
  params?: unknown,
  name?: string
): ThreadHandle {
  if (name != null) {
    const existing = _findByName(name);
    if (existing) {
      return createThreadHandle(existing.id, existing.name);
    }
  }
  const id = ReactNativeThread.createThread();
  const resolvedName = name ?? `RNThread-${id}`;
  _register(id, resolvedName);
  ReactNativeThread.runOnThread(id, toCode(task, params));
  return createThreadHandle(id, resolvedName);
}

export function createThread(name?: string): ThreadHandle {
  if (name != null) {
    const existing = _findByName(name);
    if (existing) {
      return createThreadHandle(existing.id, existing.name);
    }
  }
  const id = ReactNativeThread.createThread();
  const resolvedName = name ?? `RNThread-${id}`;
  _register(id, resolvedName);
  return createThreadHandle(id, resolvedName);
}

export function getThreads(): ThreadInfo[] {
  return Array.from(_registry.values());
}

export function destroyThread(idOrName: number | string): void {
  let targetId: number | undefined;

  if (typeof idOrName === 'number') {
    if (_registry.has(idOrName)) targetId = idOrName;
  } else {
    for (const info of _registry.values()) {
      if (info.name === idOrName) {
        targetId = info.id;
        break;
      }
    }
  }

  if (targetId === undefined) {
    if (__DEV__) {
      console.warn(
        `[react-native-thread] destroyThread: no thread found for "${idOrName}"`
      );
    }
    return;
  }

  _unregister(targetId);
  if (targetId === _sharedThreadId) _sharedThreadId = null;
  ReactNativeThread.destroyThread(targetId);
}

export function onMessage(
  handler: (data: unknown, threadId: number) => void
): () => void;
export function onMessage(): Promise<{ data: unknown; threadId: number }>;
export function onMessage(
  handler?: (data: unknown, threadId: number) => void
): (() => void) | Promise<{ data: unknown; threadId: number }> {
  if (handler) {
    const sub = _emitter.addListener(RN_THREAD_MESSAGE_EVENT, (event: any) => {
      let parsed: unknown = event.data;
      try {
        parsed = JSON.parse(event.data);
      } catch {}
      handler(parsed, event.threadId as number);
    });
    return () => sub.remove();
  }

  return new Promise<{ data: unknown; threadId: number }>((resolve) => {
    const sub = _emitter.addListener(RN_THREAD_MESSAGE_EVENT, (event: any) => {
      let parsed: unknown = event.data;
      try {
        parsed = JSON.parse(event.data);
      } catch {}
      sub.remove();
      resolve({ data: parsed, threadId: event.threadId as number });
    });
  });
}

function _isThreadError(
  data: unknown
): data is { __rnThreadError: true; message: string; stack: string } {
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as any).__rnThreadError === true
  );
}

function createThreadHandle(id: number, name: string): ThreadHandle {
  return {
    id,
    name,
    run(task: ThreadTask, params?: unknown): Promise<unknown> {
      return new Promise<unknown>((resolve, reject) => {
        const unsub = onMessage((data, threadId) => {
          if (threadId === id) {
            unsub();
            if (_isThreadError(data)) {
              const err = new Error(data.message);
              err.stack = data.stack;
              reject(err);
            } else {
              resolve(data);
            }
          }
        });
        ReactNativeThread.runOnThread(id, toCode(task, params));
      });
    },
    destroy() {
      destroyThread(id);
    },
  };
}
