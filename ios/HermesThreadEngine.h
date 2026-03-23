#pragma once

#include <jsi/jsi.h>
#include <hermes/hermes.h>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <functional>
#include <memory>
#include <mutex>
#include <queue>
#include <string>
#include <unordered_set>

namespace rnthread {

using MessageCallback = std::function<void(const std::string &serialised)>;

class HermesThreadRuntime {
 public:
  HermesThreadRuntime(long threadId, MessageCallback onMessage);
  ~HermesThreadRuntime();

  void evaluate(const std::string &code, const std::string &sourceURL);

  /** Interrupt the timer loop so the owning thread can be shut down. */
  void stop();

 private:
  void installConsole(long threadId);
  void installResolveThreadMessage(long threadId);
  void installTimers();
  void drainTimerLoop();

  std::unique_ptr<facebook::hermes::HermesRuntime> runtime_;
  MessageCallback onMessage_;

  // ── Timer state ──
  struct TimerEntry {
    int id;
    std::chrono::steady_clock::time_point fireAt;
    bool repeating;
    int intervalMs;

    bool operator>(const TimerEntry &o) const { return fireAt > o.fireAt; }
  };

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
