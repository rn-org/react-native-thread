#include "HermesThreadEngine.h"

#include <android/log.h>
#include <string>
#include <thread>
#include <unordered_map>

#define LOG_TAG "RNThread"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

using namespace facebook;

namespace rnthread {

// ──────────────────────────────────────────────────────────────────
// HermesThreadRuntime
// ──────────────────────────────────────────────────────────────────

HermesThreadRuntime::HermesThreadRuntime(
    JNIEnv *env,
    jobject module,
    long threadId)
    : runtime_(facebook::hermes::makeHermesRuntime(
          ::hermes::vm::RuntimeConfig::Builder()
              .withES6Promise(true)
              .withMicrotaskQueue(true)
              .build())),
      moduleRef_(nullptr), jvm_(nullptr) {
  env->GetJavaVM(&jvm_);
  moduleRef_ = env->NewWeakGlobalRef(module);

  installConsole(threadId);
  installTimers();
  installResolveThreadMessage(env, module, threadId);
}

HermesThreadRuntime::~HermesThreadRuntime() {
  runtime_.reset();
  if (jvm_ && moduleRef_) {
    JNIEnv *env = nullptr;
    bool didAttach = false;
    if (jvm_->GetEnv(reinterpret_cast<void **>(&env), JNI_VERSION_1_6) ==
        JNI_EDETACHED) {
      jvm_->AttachCurrentThread(&env, nullptr);
      didAttach = true;
    }
    if (env) {
      env->DeleteWeakGlobalRef(moduleRef_);
    }
    if (didAttach) {
      jvm_->DetachCurrentThread();
    }
  }
}

void HermesThreadRuntime::evaluate(
    const std::string &code,
    const std::string &sourceURL) {
  auto buf = std::make_shared<jsi::StringBuffer>(code);
  runtime_->evaluateJavaScript(buf, sourceURL);
  // Run the event loop: drain microtasks and pending timers until
  // both queues are empty.
  drainTimerLoop();
}

void HermesThreadRuntime::stop() {
  shouldStop_.store(true, std::memory_order_relaxed);
  timerCv_.notify_all();
}

// ──────────────────────────────────────────────────────────────────
// Timer event loop
// ──────────────────────────────────────────────────────────────────

void HermesThreadRuntime::drainTimerLoop() {
  auto &rt = *runtime_;
  // Keep a JS object that maps timerId → callback so we hold references.
  auto callbacks =
      rt.global()
          .getPropertyAsObject(rt, "__rnTimerCallbacks__");

  while (!shouldStop_.load(std::memory_order_relaxed)) {
    rt.drainMicrotasks();

    if (timerQueue_.empty()) break;

    auto now = std::chrono::steady_clock::now();
    auto &next = timerQueue_.top();

    if (next.fireAt > now) {
      // Interruptible sleep: wakes early if stop() is called.
      std::unique_lock<std::mutex> lk(timerMutex_);
      timerCv_.wait_until(lk, next.fireAt,
                          [this]{ return shouldStop_.load(std::memory_order_relaxed); });
    }
    if (shouldStop_.load(std::memory_order_relaxed)) break;

    // Pop and fire all timers that are now due.
    bool fired = false;
    while (!timerQueue_.empty()) {
      now = std::chrono::steady_clock::now();
      if (timerQueue_.top().fireAt > now) break;

      auto entry = timerQueue_.top();
      timerQueue_.pop();

      // Skip cancelled timers.
      if (cancelledTimers_.count(entry.id)) {
        cancelledTimers_.erase(entry.id);
        continue;
      }

      auto idStr = std::to_string(entry.id);
      auto cb = callbacks.getProperty(rt, idStr.c_str());
      if (cb.isObject() && cb.getObject(rt).isFunction(rt)) {
        try {
          cb.getObject(rt).asFunction(rt).call(rt);
          fired = true;
        } catch (const std::exception &e) {
          LOGE("timer callback threw: %s", e.what());
          auto errMsg = std::string(e.what());
          try {
            // Re-attach JNI and report the error so the JS promise rejects.
            JNIEnv *jniEnv = nullptr;
            bool didAttach = false;
            if (jvm_ && jvm_->GetEnv(reinterpret_cast<void **>(&jniEnv),
                                      JNI_VERSION_1_6) == JNI_EDETACHED) {
              jvm_->AttachCurrentThread(&jniEnv, nullptr);
              didAttach = true;
            }
            if (jniEnv && moduleRef_) {
              auto errJson =
                  std::string("{\"__rnThreadError\":true,\"message\":\"") +
                  errMsg + "\",\"stack\":\"\"}";
              jobject strongModule = jniEnv->NewLocalRef(moduleRef_);
              if (strongModule) {
                jclass cls = jniEnv->GetObjectClass(strongModule);
                jmethodID mid = jniEnv->GetMethodID(
                    cls, "onThreadMessage", "(DLjava/lang/String;)V");
                if (mid) {
                  jstring jData = jniEnv->NewStringUTF(errJson.c_str());
                  jniEnv->CallVoidMethod(strongModule, mid,
                                         static_cast<jdouble>(0), jData);
                  jniEnv->DeleteLocalRef(jData);
                }
                jniEnv->DeleteLocalRef(cls);
                jniEnv->DeleteLocalRef(strongModule);
              }
            }
            if (didAttach && jvm_) jvm_->DetachCurrentThread();
          } catch (...) {}
        }
      }

      if (entry.repeating) {
        // Re-enqueue for the next interval.
        entry.fireAt = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(entry.intervalMs);
        timerQueue_.push(entry);
      } else {
        // One-shot: remove the callback reference.
        callbacks.setProperty(rt, idStr.c_str(), jsi::Value::undefined());
      }
    }

    if (fired) {
      // Drain microtasks generated by the callbacks.
      rt.drainMicrotasks();
    }

    // If no more timers, we're done.
    if (timerQueue_.empty()) break;
  }

  // Release any accumulated cancelled IDs now that the loop is exiting.
  cancelledTimers_.clear();
}

// ──────────────────────────────────────────────────────────────────
// setTimeout / setInterval / clearTimeout / clearInterval
// ──────────────────────────────────────────────────────────────────

void HermesThreadRuntime::installTimers() {
  auto &rt = *runtime_;

  // Hidden object to hold callback references so they aren't GC'd.
  rt.global().setProperty(
      rt, "__rnTimerCallbacks__", jsi::Object(rt));

  // Pointer to `this` captured by the lambdas — safe because the
  // lambdas only run while `evaluate()` is executing on the owning thread.
  auto *self = this;

  // ── setTimeout(fn, ms) → id ──
  auto setTimeoutFn = jsi::Function::createFromHostFunction(
      rt, jsi::PropNameID::forAscii(rt, "setTimeout"), 2,
      [self](jsi::Runtime &rt, const jsi::Value &,
             const jsi::Value *args, size_t count) -> jsi::Value {
        if (count < 1 || !args[0].isObject() ||
            !args[0].getObject(rt).isFunction(rt))
          return jsi::Value::undefined();

        int ms = count >= 2 ? static_cast<int>(args[1].asNumber()) : 0;
        int id = self->nextTimerId_++;

        // Store callback in the hidden map.
        auto cbs = rt.global().getPropertyAsObject(rt, "__rnTimerCallbacks__");
        cbs.setProperty(rt, std::to_string(id).c_str(),
                        args[0].getObject(rt));

        TimerEntry entry;
        entry.id = id;
        entry.fireAt = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(ms);
        entry.repeating = false;
        entry.intervalMs = 0;
        self->timerQueue_.push(entry);

        return jsi::Value(id);
      });
  rt.global().setProperty(rt, "setTimeout", std::move(setTimeoutFn));

  // ── setInterval(fn, ms) → id ──
  auto setIntervalFn = jsi::Function::createFromHostFunction(
      rt, jsi::PropNameID::forAscii(rt, "setInterval"), 2,
      [self](jsi::Runtime &rt, const jsi::Value &,
             const jsi::Value *args, size_t count) -> jsi::Value {
        if (count < 1 || !args[0].isObject() ||
            !args[0].getObject(rt).isFunction(rt))
          return jsi::Value::undefined();

        int ms = count >= 2 ? static_cast<int>(args[1].asNumber()) : 0;
        if (ms <= 0) ms = 1; // Prevent tight infinite loop.
        int id = self->nextTimerId_++;

        auto cbs = rt.global().getPropertyAsObject(rt, "__rnTimerCallbacks__");
        cbs.setProperty(rt, std::to_string(id).c_str(),
                        args[0].getObject(rt));

        TimerEntry entry;
        entry.id = id;
        entry.fireAt = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(ms);
        entry.repeating = true;
        entry.intervalMs = ms;
        self->timerQueue_.push(entry);

        return jsi::Value(id);
      });
  rt.global().setProperty(rt, "setInterval", std::move(setIntervalFn));

  // ── clearTimeout(id) / clearInterval(id) ──
  auto clearTimerFn = jsi::Function::createFromHostFunction(
      rt, jsi::PropNameID::forAscii(rt, "clearTimeout"), 1,
      [self](jsi::Runtime &rt, const jsi::Value &,
             const jsi::Value *args, size_t count) -> jsi::Value {
        if (count >= 1 && args[0].isNumber()) {
          int id = static_cast<int>(args[0].asNumber());
          self->cancelledTimers_.insert(id);
          // Also remove the callback reference.
          auto cbs =
              rt.global().getPropertyAsObject(rt, "__rnTimerCallbacks__");
          cbs.setProperty(rt, std::to_string(id).c_str(),
                          jsi::Value::undefined());
        }
        return jsi::Value::undefined();
      });
  rt.global().setProperty(rt, "clearTimeout", clearTimerFn);
  rt.global().setProperty(rt, "clearInterval", std::move(clearTimerFn));
}

// ──────────────────────────────────────────────────────────────────
// console.{log,info,warn,error,debug}
// ──────────────────────────────────────────────────────────────────

void HermesThreadRuntime::installConsole(long threadId) {
  auto &rt = *runtime_;

  auto makeLogFn = [&rt, threadId](int prio) {
    return jsi::Function::createFromHostFunction(
        rt,
        jsi::PropNameID::forAscii(rt, "log"),
        1,
        [threadId, prio](
            jsi::Runtime &rt,
            const jsi::Value &,
            const jsi::Value *args,
            size_t count) -> jsi::Value {
          std::string msg;
          for (size_t i = 0; i < count; ++i) {
            if (i > 0) msg += ' ';
            msg += args[i].toString(rt).utf8(rt);
          }
          std::string tag = "RNThread-" + std::to_string(threadId);
          __android_log_print(prio, tag.c_str(), "%s", msg.c_str());
          return jsi::Value::undefined();
        });
  };

  auto console = jsi::Object(rt);
  console.setProperty(rt, "log", makeLogFn(ANDROID_LOG_INFO));
  console.setProperty(rt, "info", makeLogFn(ANDROID_LOG_INFO));
  console.setProperty(rt, "warn", makeLogFn(ANDROID_LOG_WARN));
  console.setProperty(rt, "error", makeLogFn(ANDROID_LOG_ERROR));
  console.setProperty(rt, "debug", makeLogFn(ANDROID_LOG_DEBUG));
  rt.global().setProperty(rt, "console", std::move(console));
}

// ──────────────────────────────────────────────────────────────────
// resolveThreadMessage(data)
// ──────────────────────────────────────────────────────────────────

void HermesThreadRuntime::installResolveThreadMessage(
    JNIEnv *env,
    jobject module,
    long threadId) {
  auto &rt = *runtime_;

  // We need a shared pointer to the weak global ref and JVM pointer
  // so the lambda can outlive this scope.
  JavaVM *jvm = jvm_;
  jobject weakModule = moduleRef_;

  auto fn = jsi::Function::createFromHostFunction(
      rt,
      jsi::PropNameID::forAscii(rt, "resolveThreadMessage"),
      1,
      [jvm, weakModule, threadId](
          jsi::Runtime &rt,
          const jsi::Value &,
          const jsi::Value *args,
          size_t count) -> jsi::Value {
        // JSON.stringify(args[0])
        auto json = rt.global().getPropertyAsObject(rt, "JSON");
        auto stringify = json.getPropertyAsFunction(rt, "stringify");
        std::string serialised;
        if (count > 0) {
          auto result = stringify.call(rt, args[0]);
          if (result.isString()) {
            serialised = result.getString(rt).utf8(rt);
          } else {
            serialised = "null";
          }
        } else {
          serialised = "null";
        }

        // Call back to Java on whatever thread we're on.
        JNIEnv *jniEnv = nullptr;
        bool didAttach = false;
        if (jvm->GetEnv(
                reinterpret_cast<void **>(&jniEnv), JNI_VERSION_1_6) ==
            JNI_EDETACHED) {
          jvm->AttachCurrentThread(&jniEnv, nullptr);
          didAttach = true;
        }
        if (!jniEnv) return jsi::Value::undefined();

        // Resolve the weak ref
        jobject strongModule = jniEnv->NewLocalRef(weakModule);
        if (!strongModule) {
          if (didAttach) jvm->DetachCurrentThread();
          return jsi::Value::undefined();
        }

        jclass cls = jniEnv->GetObjectClass(strongModule);
        jmethodID mid = jniEnv->GetMethodID(
            cls, "onThreadMessage", "(DLjava/lang/String;)V");
        if (mid) {
          jstring jData = jniEnv->NewStringUTF(serialised.c_str());
          jniEnv->CallVoidMethod(
              strongModule, mid, static_cast<jdouble>(threadId), jData);
          jniEnv->DeleteLocalRef(jData);
        }

        jniEnv->DeleteLocalRef(cls);
        jniEnv->DeleteLocalRef(strongModule);
        if (didAttach) jvm->DetachCurrentThread();

        return jsi::Value::undefined();
      });

  rt.global().setProperty(rt, "resolveThreadMessage", std::move(fn));
}

} // namespace rnthread

// ──────────────────────────────────────────────────────────────────
// JNI entry points
// ──────────────────────────────────────────────────────────────────

extern "C" {

JNIEXPORT jlong JNICALL
Java_com_rnorg_reactnativethread_HermesThreadEngine_nativeCreate(
    JNIEnv *env,
    jobject /* thiz */,
    jobject module,
    jlong threadId) {
  auto *rt = new rnthread::HermesThreadRuntime(env, module, threadId);
  return reinterpret_cast<jlong>(rt);
}

JNIEXPORT void JNICALL
Java_com_rnorg_reactnativethread_HermesThreadEngine_nativeEvaluate(
    JNIEnv *env,
    jobject /* thiz */,
    jlong ptr,
    jstring code,
    jstring sourceURL) {
  auto *rt = reinterpret_cast<rnthread::HermesThreadRuntime *>(ptr);
  const char *cCode = env->GetStringUTFChars(code, nullptr);
  const char *cUrl = env->GetStringUTFChars(sourceURL, nullptr);
  try {
    rt->evaluate(std::string(cCode), std::string(cUrl));
  } catch (const std::exception &e) {
    LOGE("JS exception: %s", e.what());
  }
  env->ReleaseStringUTFChars(code, cCode);
  env->ReleaseStringUTFChars(sourceURL, cUrl);
}

JNIEXPORT void JNICALL
Java_com_rnorg_reactnativethread_HermesThreadEngine_nativeStop(
    JNIEnv * /* env */,
    jobject /* thiz */,
    jlong ptr) {
  auto *rt = reinterpret_cast<rnthread::HermesThreadRuntime *>(ptr);
  rt->stop();
}

JNIEXPORT void JNICALL
Java_com_rnorg_reactnativethread_HermesThreadEngine_nativeDestroy(
    JNIEnv * /* env */,
    jobject /* thiz */,
    jlong ptr) {
  auto *rt = reinterpret_cast<rnthread::HermesThreadRuntime *>(ptr);
  delete rt;
}

} // extern "C"
