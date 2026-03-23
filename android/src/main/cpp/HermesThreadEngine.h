#pragma once

#include <jni.h>
#include <jsi/jsi.h>
#include <hermes/hermes.h>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <memory>
#include <mutex>
#include <queue>
#include <string>
#include <unordered_set>

namespace rnthread {

/**
 * Holds a standalone Hermes runtime for a single background thread.
 * All evaluateJavaScript / global-injection calls must happen on the
 * same thread that created the runtime (enforced by the caller in Kotlin).
 */
class HermesThreadRuntime {
 public:
  HermesThreadRuntime(JNIEnv *env, jobject module, long threadId);
  ~HermesThreadRuntime();

  void evaluate(const std::string &code, const std::string &sourceURL);

  /** Interrupt the timer loop so the owning thread can be shut down. */
  void stop();

 private:
  void installConsole(long threadId);
  void installResolveThreadMessage(JNIEnv *env, jobject module, long threadId);
  void installTimers();
  void drainTimerLoop();

  std::unique_ptr<facebook::hermes::HermesRuntime> runtime_;
  jobject moduleRef_;
  JavaVM *jvm_;

  // ── Timer state ──
  struct TimerEntry {
    int id;
    std::chrono::steady_clock::time_point fireAt;
    bool repeating;
    int intervalMs;

    bool operator>(const TimerEntry &o) const { return fireAt > o.fireAt; }
  };

  // Min-heap ordered by fire time.
  std::priority_queue<TimerEntry, std::vector<TimerEntry>,
                      std::greater<TimerEntry>>
      timerQueue_;
  std::unordered_set<int> cancelledTimers_;
  int nextTimerId_ = 1;

  // ── Shutdown state ──
  std::atomic<bool> shouldStop_{false};
  std::mutex timerMutex_;
  std::condition_variable timerCv_;
};

} // namespace rnthread
