/**
 * Global injected by react-native-thread into every background JS runtime.
 * Call this from inside a `runOnJS`, `runOnNewJS`, or `thread.run()` callback
 * to send data back to the main JS thread.
 *
 * The value is automatically JSON-serialised before being sent and
 * JSON-parsed when received by the `onMessage` handler.
 *
 * @example
 * thread.run(() => {
 *   const result = heavyWork();
 *   resolveThreadMessage({ result });
 * });
 */
declare function resolveThreadMessage(data: unknown): void;

/**
 * Parameters passed by the caller via the optional second argument of
 * `thread.run(fn, params)`, `runOnJS(fn, params)`, or `runOnNewJS(fn, params)`.
 *
 * The value is whatever was passed in — it is JSON-serialised on the main
 * thread and parsed before the thread function runs, so it must be a
 * JSON-compatible value.
 *
 * @example
 * thread.run((args) => {
 *   console.log(args.name); // 'hello'
 * }, { name: 'hello' });
 *
 * // or via __params__
 * thread.run(() => {
 *   console.log(__params__.name); // 'hello'
 * }, { name: 'hello' });
 */
declare const __params__: any;
