#include <jni.h>
#include <android/log.h>
#include <fcntl.h>
#include <pthread.h>
#include <unistd.h>
#include <atomic>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include "node.h"

namespace {

constexpr const char* LOG_TAG = "NODEJS-MOBILE";
int pfd_stdout[2] = {-1, -1};
int pfd_stderr[2] = {-1, -1};
pthread_t thread_stdout;
pthread_t thread_stderr;
std::atomic<bool> redirect_started{false};

size_t trailing_incomplete_utf8_len(const char* data, size_t len) {
    if (len == 0) {
        return 0;
    }
    size_t max_check = len < 4 ? len : 4;
    for (size_t back = 1; back <= max_check; ++back) {
        unsigned char b = static_cast<unsigned char>(data[len - back]);
        if ((b & 0xC0) == 0x80) {
            continue;
        }
        size_t expected = 1;
        if ((b & 0x80) == 0x00) expected = 1;
        else if ((b & 0xE0) == 0xC0) expected = 2;
        else if ((b & 0xF0) == 0xE0) expected = 3;
        else if ((b & 0xF8) == 0xF0) expected = 4;
        else return 0;
        return back < expected ? back : 0;
    }
    return 0;
}

void drain_pipe_to_log(int read_fd, int log_priority) {
    char buf[2048];
    size_t carry = 0;
    for (;;) {
        ssize_t read_size = read(read_fd, buf + carry, sizeof(buf) - 1 - carry);
        if (read_size < 0) {
            if (errno == EINTR) {
                continue;
            }
            break;
        }
        if (read_size == 0) {
            if (carry > 0) {
                buf[carry] = '\0';
                __android_log_write(log_priority, LOG_TAG, buf);
            }
            break;
        }
        size_t total = carry + static_cast<size_t>(read_size);
        size_t incomplete = trailing_incomplete_utf8_len(buf, total);
        size_t emit_len = total - incomplete;
        if (emit_len > 0) {
            char saved = buf[emit_len];
            size_t trimmed_len = emit_len;
            if (buf[trimmed_len - 1] == '\n') {
                --trimmed_len;
            }
            char saved_trim = buf[trimmed_len];
            buf[trimmed_len] = '\0';
            __android_log_write(log_priority, LOG_TAG, buf);
            buf[trimmed_len] = saved_trim;
            buf[emit_len] = saved;
            if (incomplete > 0) {
                std::memmove(buf, buf + emit_len, incomplete);
            }
            carry = incomplete;
        } else {
            carry = total;
            if (carry >= sizeof(buf) - 1) {
                buf[carry] = '\0';
                __android_log_write(log_priority, LOG_TAG, buf);
                carry = 0;
            }
        }
    }
    close(read_fd);
}

void* thread_stderr_func(void*) {
    drain_pipe_to_log(pfd_stderr[0], ANDROID_LOG_ERROR);
    pfd_stderr[0] = -1;
    return nullptr;
}

void* thread_stdout_func(void*) {
    drain_pipe_to_log(pfd_stdout[0], ANDROID_LOG_INFO);
    pfd_stdout[0] = -1;
    return nullptr;
}

void start_redirecting_stdout_stderr() {
    if (redirect_started.exchange(true)) {
        return;
    }

    setvbuf(stdout, nullptr, _IOLBF, 0);
    setvbuf(stderr, nullptr, _IONBF, 0);

    if (pipe2(pfd_stdout, O_CLOEXEC) == 0) {
        int saved_stdout = dup(STDOUT_FILENO);
        if (saved_stdout == -1 || dup2(pfd_stdout[1], STDOUT_FILENO) == -1) {
            if (saved_stdout != -1) close(saved_stdout);
            close(pfd_stdout[0]);
            close(pfd_stdout[1]);
            pfd_stdout[0] = -1;
            pfd_stdout[1] = -1;
        } else {
            if (pfd_stdout[1] != STDOUT_FILENO) {
                close(pfd_stdout[1]);
                pfd_stdout[1] = -1;
            }
            if (pthread_create(&thread_stdout, nullptr, thread_stdout_func, nullptr) == 0) {
                close(saved_stdout);
                pthread_detach(thread_stdout);
            } else {
                dup2(saved_stdout, STDOUT_FILENO);
                close(saved_stdout);
                close(pfd_stdout[0]);
                pfd_stdout[0] = -1;
            }
        }
    }

    if (pipe2(pfd_stderr, O_CLOEXEC) == 0) {
        int saved_stderr = dup(STDERR_FILENO);
        if (saved_stderr == -1 || dup2(pfd_stderr[1], STDERR_FILENO) == -1) {
            if (saved_stderr != -1) close(saved_stderr);
            close(pfd_stderr[0]);
            close(pfd_stderr[1]);
            pfd_stderr[0] = -1;
            pfd_stderr[1] = -1;
        } else {
            if (pfd_stderr[1] != STDERR_FILENO) {
                close(pfd_stderr[1]);
                pfd_stderr[1] = -1;
            }
            if (pthread_create(&thread_stderr, nullptr, thread_stderr_func, nullptr) == 0) {
                close(saved_stderr);
                pthread_detach(thread_stderr);
            } else {
                dup2(saved_stderr, STDERR_FILENO);
                close(saved_stderr);
                close(pfd_stderr[0]);
                pfd_stderr[0] = -1;
            }
        }
    }
}

std::string jstring_to_std_string(JNIEnv* env, jstring jstr) {
    if (!jstr || env->ExceptionCheck()) return {};
    const char* raw = env->GetStringUTFChars(jstr, nullptr);
    if (!raw) return {};
    std::string result(raw);
    env->ReleaseStringUTFChars(jstr, raw);
    return result;
}

}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_com_topitech_oneminai_MainActivity_startNodeWithArguments(
    JNIEnv* env,
    jclass /* clazz */,
    jobjectArray arguments,
    jstring nodeProjectDir,
    jstring cacheDir,
    jstring workspaceDir,
    jstring bootstrapNonce
) {
    if (!arguments) {
        __android_log_write(ANDROID_LOG_ERROR, LOG_TAG, "arguments array must not be null");
        return -1;
    }

    start_redirecting_stdout_stderr();

    const std::string project_dir = jstring_to_std_string(env, nodeProjectDir);
    const std::string cache_dir = jstring_to_std_string(env, cacheDir);
    const std::string workspace_dir = jstring_to_std_string(env, workspaceDir);
    const std::string bootstrap_nonce = jstring_to_std_string(env, bootstrapNonce);
    if (env->ExceptionCheck()) {
        env->ExceptionClear();
        __android_log_write(ANDROID_LOG_ERROR, LOG_TAG, "Failed reading directory arguments from JNI");
        return -1;
    }

    setenv("APP_PLATFORM", "android", 1);
    setenv("NODE_ENV", "production", 1);
    setenv("PORT", "38517", 1);
    setenv("LOG_TO_FILE", "false", 1);
    setenv("ENABLE_COMMAND_EXECUTION", "false", 1);
    setenv("ENABLE_CODE_RUN", "false", 1);
    // Bound V8's heap: mobile Node otherwise sizes the old space from total
    // device RAM, and exceeding the Android cgroup limit kills the app.
    setenv("NODE_OPTIONS", "--max-old-space-size=512", 1);
    if (!bootstrap_nonce.empty()) {
        setenv("ANDROID_BFF_NONCE", bootstrap_nonce.c_str(), 1);
    }

    if (!cache_dir.empty()) {
        setenv("TMPDIR", cache_dir.c_str(), 1);
    }
    if (!workspace_dir.empty()) {
        setenv("ALLOWED_ROOTS", workspace_dir.c_str(), 1);
    }
    if (!project_dir.empty() && chdir(project_dir.c_str()) != 0) {
        __android_log_print(
            ANDROID_LOG_ERROR,
            LOG_TAG,
            "Failed to chdir to %s: %s",
            project_dir.c_str(),
            std::strerror(errno)
        );
        return -1;
    }

    jsize argument_count = env->GetArrayLength(arguments);
    if (argument_count <= 0) {
        __android_log_write(ANDROID_LOG_ERROR, LOG_TAG, "arguments array must not be empty");
        return -1;
    }

    std::vector<std::string> arg_strings;
    arg_strings.reserve(static_cast<size_t>(argument_count));

    size_t total_bytes = 0;
    for (jsize i = 0; i < argument_count; ++i) {
        auto j_arg = static_cast<jstring>(env->GetObjectArrayElement(arguments, i));
        if (env->ExceptionCheck()) {
            env->ExceptionClear();
            return -1;
        }
        std::string arg = jstring_to_std_string(env, j_arg);
        env->DeleteLocalRef(j_arg);
        if (env->ExceptionCheck()) {
            env->ExceptionClear();
            return -1;
        }
        total_bytes += arg.size() + 1;
        arg_strings.push_back(std::move(arg));
    }

    // uv_setup_args requires argv strings to live in one contiguous buffer, and C/POSIX requires argv[argc] == nullptr.
    std::vector<char> contiguous_buffer(total_bytes > 0 ? total_bytes : 1, '\0');
    std::vector<char*> argv(static_cast<size_t>(argument_count) + 1, nullptr);
    size_t offset = 0;
    for (jsize i = 0; i < argument_count; ++i) {
        const auto& s = arg_strings[static_cast<size_t>(i)];
        argv[static_cast<size_t>(i)] = contiguous_buffer.data() + offset;
        std::memcpy(contiguous_buffer.data() + offset, s.c_str(), s.size() + 1);
        offset += s.size() + 1;
    }

    return static_cast<jint>(node::Start(static_cast<int>(argument_count), argv.data()));
}
