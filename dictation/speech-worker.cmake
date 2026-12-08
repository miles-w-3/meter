add_executable(meter-speech "${CMAKE_CURRENT_LIST_DIR}/speech-worker.cpp")
target_compile_features(meter-speech PRIVATE cxx_std_17)
target_link_libraries(meter-speech PRIVATE cohere_v2 pocket-tts)
