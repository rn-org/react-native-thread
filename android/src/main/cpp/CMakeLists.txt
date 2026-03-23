cmake_minimum_required(VERSION 3.13)
project(react_native_thread)

set(CMAKE_CXX_STANDARD 17)

find_package(fbjni REQUIRED CONFIG)
find_package(ReactAndroid REQUIRED CONFIG)
find_package(hermes-engine REQUIRED CONFIG)

# RN 0.71+ renamed the hermes target from hermesvm to libhermes
if(TARGET hermes-engine::libhermes)
  set(HERMES_TARGET hermes-engine::libhermes)
elseif(TARGET hermes-engine::hermesvm)
  set(HERMES_TARGET hermes-engine::hermesvm)
else()
  message(FATAL_ERROR "Neither hermes-engine::libhermes nor hermes-engine::hermesvm target found")
endif()

add_library(react_native_thread SHARED
    HermesThreadEngine.cpp
)

target_include_directories(react_native_thread PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}
)

target_link_libraries(react_native_thread
    fbjni::fbjni
    ReactAndroid::jsi
    ${HERMES_TARGET}
    android
    log
)
