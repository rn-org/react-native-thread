package com.rnorg.reactnativethread

/**
 * Thin JNI wrapper around the C++ HermesThreadRuntime.
 * Each instance owns a standalone Hermes runtime.
 */
class HermesThreadEngine {
  companion object {
    init {
      System.loadLibrary("react_native_thread")
    }
  }

  /**
   * Create a new Hermes runtime. Must be called on the thread that
   * will subsequently call [evaluate].
   *
   * @param module  The ReactNativeThreadModule instance (so native
   *                code can call back onThreadMessage).
   * @param threadId  The numeric thread ID.
   * @return A native pointer (opaque handle) to the C++ runtime.
   */
  external fun nativeCreate(module: Any, threadId: Long): Long

  /**
   * Evaluate a JS code string on the runtime identified by [ptr].
   * Must be called on the same thread that created the runtime.
   */
  external fun nativeEvaluate(ptr: Long, code: String, sourceURL: String)

  /**
   * Interrupt the timer loop so the executor thread can proceed to destroy.
   * Safe to call from any thread.
   */
  external fun nativeStop(ptr: Long)

  /**
   * Destroy the native runtime and free its memory.
   */
  external fun nativeDestroy(ptr: Long)
}
