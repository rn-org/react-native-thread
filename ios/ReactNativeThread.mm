#import "ReactNativeThread.h"
#import "HermesThreadEngine.h"

#include <dispatch/dispatch.h>
#include <memory>
#include <string>

@interface RNThread : NSObject
@property (nonatomic, assign) std::shared_ptr<rnthread::HermesThreadRuntime> engine;
@property (nonatomic, strong) dispatch_queue_t queue;
@property (nonatomic) dispatch_semaphore_t ready;
@end

@implementation RNThread
@end

@implementation ReactNativeThread {
    NSMutableDictionary<NSNumber *, RNThread *> *_threads;
    NSLock *_lock;
    double _nextId;
}

- (instancetype)init {
    if (self = [super init]) {
        _threads = [NSMutableDictionary new];
        _lock = [NSLock new];
        _nextId = 1;
    }
    return self;
}

- (NSArray<NSString *> *)supportedEvents {
    return @[@"RNThreadMessage"];
}

- (void)addListener:(NSString *)eventName { [super addListener:eventName]; }
- (void)removeListeners:(double)count { [super removeListeners:count]; }

- (NSNumber *)createThread {
    RNThread *t = [RNThread new];

    NSString *label = [NSString stringWithFormat:@"com.rnorg.reactnativethread.%lu",
                        (unsigned long)(NSUInteger)_nextId];

    dispatch_queue_attr_t attr = dispatch_queue_attr_make_with_qos_class(
        DISPATCH_QUEUE_SERIAL, QOS_CLASS_UTILITY, 0);
    t.queue = dispatch_queue_create(label.UTF8String, attr);
    t.ready = dispatch_semaphore_create(0);

    long tidForLog = (long)_nextId;
    __weak ReactNativeThread *weakSelf = self;

    dispatch_async(t.queue, ^{
        try {
            auto onMessage = [weakSelf, tidForLog](const std::string &serialised) {
                ReactNativeThread *strongSelf = weakSelf;
                if (!strongSelf) return;

                NSString *nsData = [NSString stringWithUTF8String:serialised.c_str()];
                if (!nsData) nsData = @"null";

                [strongSelf sendEventWithName:@"RNThreadMessage"
                                         body:@{
                    @"threadId": @(tidForLog),
                    @"data":     nsData
                }];
            };

            t.engine = std::make_shared<rnthread::HermesThreadRuntime>(tidForLog, onMessage);
        } catch (const std::exception &e) {
            NSLog(@"[RNThread-%ld] Failed to create Hermes runtime: %s", tidForLog, e.what());
        }
        // Always signal so queued runOnThread blocks don't hang.
        dispatch_semaphore_signal(t.ready);
    });

    double tid = _nextId;
    [_lock lock];
    _threads[@(tid)] = t;
    _nextId += 1;
    [_lock unlock];

    return @(tid);
}

- (void)runOnThread:(double)threadId code:(NSString *)code {
    [_lock lock];
    RNThread *t = _threads[@(threadId)];
    [_lock unlock];

    if (!t) {
        NSLog(@"[ReactNativeThread] runOnThread: unknown threadId %.0f", threadId);
        return;
    }

    std::string codeCpp = std::string([code UTF8String]);
    std::string sourceURL = "RNThread-" + std::to_string((long)threadId);
    dispatch_semaphore_t ready = t.ready;

    dispatch_async(t.queue, ^{
        dispatch_semaphore_wait(ready, DISPATCH_TIME_FOREVER);
        dispatch_semaphore_signal(ready);
        try {
            t.engine->evaluate(codeCpp, sourceURL);
        } catch (const std::exception &e) {
            NSLog(@"[RNThread-%.0f] JS exception: %s", threadId, e.what());
        }
    });
}

- (void)destroyThread:(double)threadId {
    [_lock lock];
    RNThread *t = _threads[@(threadId)];
    [_threads removeObjectForKey:@(threadId)];
    [_lock unlock];

    if (!t) return;

    // Interrupt the timer loop (may be sleeping for a setInterval) so the
    // queue thread can proceed to run the engine.reset() block below.
    if (t.engine) {
        t.engine->stop();
    }

    dispatch_async(t.queue, ^{
        t.engine.reset();
    });
}

- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params
{
    return std::make_shared<facebook::react::NativeReactNativeThreadSpecJSI>(params);
}

+ (NSString *)moduleName
{
  return @"ReactNativeThread";
}

@end
