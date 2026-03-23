#include "HermesThreadEngine.h"

#include <string>
#include <thread>

using namespace facebook;

namespace rnthread {

// ──────────────────────────────────────────────────────────────────
// HermesThreadRuntime
// ──────────────────────────────────────────────────────────────────

HermesThreadRuntime::HermesThreadRuntime(long threadId, MessageCallback onMessage)
    : runtime_(facebook::hermes::makeHermesRuntime(
          ::hermes::vm::RuntimeConfig::Builder()
              .withES6Promise(true)
              .withMicrotaskQueue(true)
              .build())),
      onMessage_(std::move(onMessage)) {
  installConsole(threadId);
  installTimers();
  installResolveThreadMessage(threadId);
}

HermesThreadRuntime::~HermesThreadRuntime() {
  runtime_.reset();
}

void HermesThreadRuntime::evaluate(
    const std::string &code,
    const std::string &sourceURL) {
  auto buf = std::make_shared<jsi::StringBuffer>(code);
  runtime_->evaluateJavaScript(buf, sourceURL);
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

    bool fired = false;
    while (!timerQueue_.empty()) {
      now = std::chrono::steady_clock::now();
      if (timerQueue_.top().fireAt > now) break;

      auto entry = timerQueue_.top();
      timerQueue_.pop();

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
          // Report the error back to JS land so the promise chain resolves.
          fprintf(stderr, "[RNThread] timer callback threw: %s\n", e.what());
          auto errMsg = std::string(e.what());
          try {
            auto errJson =
                std::string("{\"__rnThreadError\":true,\"message\":\"") +
                errMsg + "\",\"stack\":\"\"}";
            if (onMessage_) onMessage_(errJson);
          } catch (...) {}
        }
      }

      if (entry.repeating) {
        entry.fireAt = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(entry.intervalMs);
        timerQueue_.push(entry);
      } else {
        callbacks.setProperty(rt, idStr.c_str(), jsi::Value::undefined());
      }
    }

    if (fired) {
      rt.drainMicrotasks();
    }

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

  rt.global().setProperty(
      rt, "__rnTimerCallbacks__", jsi::Object(rt));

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
        if (ms <= 0) ms = 1;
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

  auto makeLogFn = [&rt, threadId](const char *level) {
    return jsi::Function::createFromHostFunction(
        rt,
        jsi::PropNameID::forAscii(rt, "log"),
        1,
        [threadId, level](
            jsi::Runtime &rt,
            const jsi::Value &,
            const jsi::Value *args,
            size_t count) -> jsi::Value {
          std::string msg;
          for (size_t i = 0; i < count; ++i) {
            if (i > 0) msg += ' ';
            msg += args[i].toString(rt).utf8(rt);
          }
          // NSLog is not available in pure C++; use fprintf which
          // shows up in Xcode console.
          fprintf(stderr, "[RNThread-%ld] %s: %s\n", threadId, level, msg.c_str());
          return jsi::Value::undefined();
        });
  };

  auto console = jsi::Object(rt);
  console.setProperty(rt, "log", makeLogFn("LOG"));
  console.setProperty(rt, "info", makeLogFn("INFO"));
  console.setProperty(rt, "warn", makeLogFn("WARN"));
  console.setProperty(rt, "error", makeLogFn("ERROR"));
  console.setProperty(rt, "debug", makeLogFn("DEBUG"));
  rt.global().setProperty(rt, "console", std::move(console));
}

// ──────────────────────────────────────────────────────────────────
// resolveThreadMessage(data)
// ──────────────────────────────────────────────────────────────────

void HermesThreadRuntime::installResolveThreadMessage(long threadId) {
  auto &rt = *runtime_;

  auto fn = jsi::Function::createFromHostFunction(
      rt,
      jsi::PropNameID::forAscii(rt, "resolveThreadMessage"),
      1,
      [this](
          jsi::Runtime &rt,
          const jsi::Value &,
          const jsi::Value *args,
          size_t count) -> jsi::Value {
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

        if (onMessage_) {
          onMessage_(serialised);
        }

        return jsi::Value::undefined();
      });

  rt.global().setProperty(rt, "resolveThreadMessage", std::move(fn));
}

} // namespace rnthread
