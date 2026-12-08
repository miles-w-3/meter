add_executable(meter-dictation-nano "${CMAKE_CURRENT_LIST_DIR}/nano-worker.cpp")
target_compile_features(meter-dictation-nano PRIVATE cxx_std_17)
target_link_libraries(meter-dictation-nano PRIVATE cohere_v2)
