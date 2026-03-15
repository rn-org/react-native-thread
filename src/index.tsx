import ReactNativeThread from './NativeReactNativeThread';

export function multiply(a: number, b: number): number {
  return ReactNativeThread.multiply(a, b);
}
