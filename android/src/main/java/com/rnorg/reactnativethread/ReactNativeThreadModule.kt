package com.rnorg.reactnativethread

import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

class ReactNativeThreadModule(reactContext: ReactApplicationContext) :
  NativeReactNativeThreadSpec(reactContext) {

  private data class ThreadEntry(
    val executor: ExecutorService,
    val runtimePtr: Long
  )

  private val engine = HermesThreadEngine()
  private val threads = ConcurrentHashMap<Long, ThreadEntry>()
  private val nextId = AtomicLong(1L)

  override fun addListener(eventName: String?) {}
  override fun removeListeners(count: Double) {}

  override fun createThread(): Double {
    val id = nextId.getAndIncrement()
    val executor = Executors.newSingleThreadExecutor { r ->
      Thread(r, "RNThread-$id")
    }

    // Create the Hermes runtime on the thread that will own it.
    val ptrFuture = CompletableFuture<Long>()
    executor.execute {
      try {
        val ptr = engine.nativeCreate(this, id)
        ptrFuture.complete(ptr)
      } catch (e: Exception) {
        ptrFuture.completeExceptionally(e)
      }
    }

    val ptr = ptrFuture.get()
    threads[id] = ThreadEntry(executor, ptr)
    return id.toDouble()
  }

  override fun runOnThread(threadId: Double, code: String) {
    val entry = threads[threadId.toLong()]
    if (entry == null) {
      Log.w(NAME, "runOnThread: unknown threadId $threadId")
      return
    }
    entry.executor.execute {
      try {
        engine.nativeEvaluate(entry.runtimePtr, code, "RNThread-${threadId.toLong()}")
      } catch (e: Exception) {
        Log.e(NAME, "JS exception on thread $threadId: ${e.message}")
      }
    }
  }

  override fun destroyThread(threadId: Double) {
    val entry = threads.remove(threadId.toLong()) ?: return
    // Wake the timer loop (may be sleeping in setInterval) so the executor
    // thread can proceed to run nativeDestroy.
    try {
      engine.nativeStop(entry.runtimePtr)
    } catch (e: Exception) {
      Log.w(NAME, "Error stopping runtime for thread $threadId: ${e.message}")
    }
    entry.executor.execute {
      try {
        engine.nativeDestroy(entry.runtimePtr)
      } catch (e: Exception) {
        Log.w(NAME, "Error destroying runtime for thread $threadId: ${e.message}")
      }
    }
    entry.executor.shutdown()
  }

  /**
   * Called from C++ via JNI when resolveThreadMessage() is invoked
   * inside a background thread.
   */
  @Suppress("unused")
  fun onThreadMessage(threadId: Double, data: String) {
    val params = Arguments.createMap().apply {
      putDouble("threadId", threadId)
      putString("data", data)
    }
    reactApplicationContext
      .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
      .emit("RNThreadMessage", params)
  }

  companion object {
    const val NAME = NativeReactNativeThreadSpec.NAME
  }
}
