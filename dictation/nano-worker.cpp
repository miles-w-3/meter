#include "cohere_v2.h"

#include <array>
#include <cstdint>
#include <iostream>
#include <memory>
#include <string>
#include <vector>

namespace {
constexpr uint32_t max_frame_bytes = 4096;
constexpr size_t max_samples = 16000 * 120;

void send(char kind, const std::string& text = {}) {
    const auto size = static_cast<uint32_t>(text.size());
    const std::array<char, 5> header{kind, char(size >> 24), char(size >> 16), char(size >> 8), char(size)};
    std::cout.write(header.data(), header.size()).write(text.data(), size).flush();
}
}

int main(int argc, char** argv) {
    if (argc != 2) return 2;
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);

    auto params = cohere_v2_context_default_params();
    params.word_timestamps = false;
    using Model = std::unique_ptr<cohere_v2_context, decltype(&cohere_v2_free)>;
    using Result = std::unique_ptr<cohere_v2_result, decltype(&cohere_v2_result_free)>;
    Model model(cohere_v2_init_from_file(argv[1], params), cohere_v2_free);
    if (!model) return 1;
    send('R');

    bool recording = false;
    std::vector<float> pcm;
    std::array<unsigned char, max_frame_bytes> bytes{};
    std::array<unsigned char, 5> header{};
    while (std::cin.read(reinterpret_cast<char*>(header.data()), header.size())) {
        const uint32_t size = uint32_t(header[1]) << 24 | uint32_t(header[2]) << 16 |
                              uint32_t(header[3]) << 8 | uint32_t(header[4]);
        if (size > max_frame_bytes || size % 2 || (header[0] != 'A' && size)) return 2;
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
                // Keep punctuation, fillers and corrections in the text returned to the composer.
                Result result(cohere_v2_transcribe_ex(model.get(), pcm.data(), int(pcm.size()), "en", "verbatim"),
                              cohere_v2_result_free);
                if (!result || !result->text) return 1;
                send('F', result->text);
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
