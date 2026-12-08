#include "cohere_v2.h"
#include "pocket_tts.h"

#include <algorithm>
#include <array>
#include <cstdint>
#include <iostream>
#include <memory>
#include <string>
#include <vector>

namespace {
constexpr uint32_t max_frame_bytes = 16384;
constexpr size_t max_samples = 16000 * 120;

void send(char kind, const void* data = nullptr, uint32_t size = 0) {
    const std::array<char, 5> header{kind, char(size >> 24), char(size >> 16), char(size >> 8), char(size)};
    std::cout.write(header.data(), header.size());
    if (size) std::cout.write(static_cast<const char*>(data), size);
    std::cout.flush();
}

int asr(const char* model_path) {
    auto params = cohere_v2_context_default_params();
    params.word_timestamps = false;
    using Model = std::unique_ptr<cohere_v2_context, decltype(&cohere_v2_free)>;
    using Result = std::unique_ptr<cohere_v2_result, decltype(&cohere_v2_result_free)>;
    Model model(cohere_v2_init_from_file(model_path, params), cohere_v2_free);
    if (!model) return 1;
    send('R');

    bool recording = false;
    std::vector<float> pcm;
    std::array<unsigned char, 4096> bytes{};
    std::array<unsigned char, 5> header{};
    while (std::cin.read(reinterpret_cast<char*>(header.data()), header.size())) {
        const uint32_t size = uint32_t(header[1]) << 24 | uint32_t(header[2]) << 16 |
                              uint32_t(header[3]) << 8 | uint32_t(header[4]);
        if (size > bytes.size() || size % 2 || (header[0] != 'A' && size)) return 2;
        switch (header[0]) {
        case 'S':
            if (recording) return 2;
            pcm.clear();
            recording = true;
            send('S');
            break;
        case 'A':
            if (!recording || !size || pcm.size() + size / 2 > max_samples) return 2;
            if (!std::cin.read(reinterpret_cast<char*>(bytes.data()), size)) return 1;
            for (uint32_t i = 0; i < size; i += 2) {
                const int sample = int(bytes[i]) | (int(bytes[i + 1]) << 8);
                pcm.push_back(float(sample < 32768 ? sample : sample - 65536) / 32768.0f);
            }
            break;
        case 'F': {
            if (!recording) return 2;
            if (pcm.empty()) {
                send('F');
            } else {
                Result result(cohere_v2_transcribe_ex(model.get(), pcm.data(), int(pcm.size()), "en", "verbatim"),
                              cohere_v2_result_free);
                if (!result || !result->text) return 1;
                const std::string text(result->text);
                send('F', text.data(), uint32_t(text.size()));
            }
            pcm.clear();
            recording = false;
            break;
        }
        default:
            return 2;
        }
    }
    return std::cin.eof() && std::cin.gcount() == 0 ? 0 : 1;
}

int tts(const char* model_path, const char* voice_path) {
    auto params = pocket_tts_context_default_params();
    params.seed = 42;
    using Model = std::unique_ptr<pocket_tts_context, decltype(&pocket_tts_free)>;
    Model model(pocket_tts_init_from_file(model_path, params), pocket_tts_free);
    if (!model || pocket_tts_load_voice_embedding(model.get(), voice_path) != 0 || pocket_tts_sample_rate(model.get()) != 24000)
        return 1;
    send('R');

    std::array<unsigned char, 5> header{};
    while (std::cin.read(reinterpret_cast<char*>(header.data()), header.size())) {
        const uint32_t size = uint32_t(header[1]) << 24 | uint32_t(header[2]) << 16 |
                              uint32_t(header[3]) << 8 | uint32_t(header[4]);
        if (header[0] != 'T' || size == 0 || size > max_frame_bytes) return 2;
        std::string text(size, '\0');
        if (!std::cin.read(text.data(), size)) return 1;
        int count = 0;
        std::unique_ptr<float, decltype(&pocket_tts_pcm_free)> pcm(
            pocket_tts_synthesize(model.get(), text.c_str(), &count), pocket_tts_pcm_free);
        if (!pcm || count <= 0) return 1;
        std::array<int16_t, 4096> output{};
        for (int offset = 0; offset < count;) {
            const int n = std::min<int>(int(output.size()), count - offset);
            for (int i = 0; i < n; i++) {
                const float value = std::max(-1.0f, std::min(1.0f, pcm.get()[offset + i]));
                output[i] = int16_t(value * 32767.0f);
            }
            send('A', output.data(), uint32_t(n * sizeof(int16_t)));
            offset += n;
        }
        send('F');
    }
    return std::cin.eof() && std::cin.gcount() == 0 ? 0 : 1;
}
}

int main(int argc, char** argv) {
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);
    if (argc == 3 && std::string(argv[1]) == "asr") return asr(argv[2]);
    if (argc == 4 && std::string(argv[1]) == "tts") return tts(argv[2], argv[3]);
    return 2;
}
