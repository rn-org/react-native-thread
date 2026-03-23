import { TurboModuleRegistry, type TurboModule } from 'react-native';

export interface Spec extends TurboModule {
  /**
   * Create a new isolated JS thread. Returns a numeric thread ID.
   */
  createThread(): number;

  /**
   * Execute a JS code string on an existing thread.
   */
  runOnThread(threadId: number, code: string): void;

  /**
   * Destroy a thread and free its resources.
   */
  destroyThread(threadId: number): void;

  // Required by NativeEventEmitter
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

export default TurboModuleRegistry.getEnforcing<Spec>('ReactNativeThread');
