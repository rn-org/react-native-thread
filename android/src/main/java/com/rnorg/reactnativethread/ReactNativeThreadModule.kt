package com.rnorg.reactnativethread

import com.facebook.react.bridge.ReactApplicationContext

class ReactNativeThreadModule(reactContext: ReactApplicationContext) :
  NativeReactNativeThreadSpec(reactContext) {

  override fun multiply(a: Double, b: Double): Double {
    return a * b
  }

  companion object {
    const val NAME = NativeReactNativeThreadSpec.NAME
  }
}
