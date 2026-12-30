#ifdef __linux__
#define _GNU_SOURCE // sched_getaffinity
#endif
#include <stdatomic.h>
#include <stdint.h>
#if defined(__APPLE__)
#include <mach/mach.h>
#include <sys/sysctl.h>
#include <unistd.h>
#elif defined(_WIN32)
#include <windows.h>
#include <intrin.h>
#include <psapi.h>
#elif defined(__linux__)
#include <sched.h>
#include <unistd.h>
#endif

// The state byte of a job's control cell. Another thread may cancel the job at
// any time, so this pairs with the release in every exchange.
uint32_t td_load_byte(uint64_t address) {
#if defined(_WIN32)
    return (uint8_t)_InterlockedCompareExchange8((volatile char *)address, 0, 0);
#else
    return __atomic_load_n((const uint8_t *)address, __ATOMIC_ACQUIRE);
#endif
}

// Stores `desired` and returns 1 if the byte still is `expected`.
uint32_t td_exchange_byte(uint64_t address, uint32_t expected, uint32_t desired) {
#if defined(_WIN32)
    return _InterlockedCompareExchange8((volatile char *)address, (char)desired, (char)expected) == (char)expected;
#else
    uint8_t held = (uint8_t)expected;
    return __atomic_compare_exchange_n((uint8_t *)address, &held, (uint8_t)desired, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
#endif
}

// The processors the scheduler may run this process on, without any CPU quota.
// Zero means that they cannot be counted.
uint32_t td_processor_count(void) {
#if defined(_WIN32)
    SYSTEM_INFO system;
    GetSystemInfo(&system);
    return system.dwNumberOfProcessors;
#else
#if defined(__linux__)
    cpu_set_t set;
    CPU_ZERO(&set);
    if (sched_getaffinity(0, sizeof set, &set) == 0 && CPU_COUNT(&set) > 0) return CPU_COUNT(&set);
#endif
    long online = sysconf(_SC_NPROCESSORS_ONLN);
    return online > 0 ? (uint32_t)online : 0;
#endif
}

uint64_t td_physical_memory(void) {
#if defined(__APPLE__)
    uint64_t bytes;
    size_t size = sizeof bytes;
    return sysctlbyname("hw.memsize", &bytes, &size, NULL, 0) == 0 ? bytes : 0;
#elif defined(_WIN32)
    MEMORYSTATUSEX memory = { .dwLength = sizeof memory };
    return GlobalMemoryStatusEx(&memory) ? memory.ullTotalPhys : 0;
#elif defined(__linux__)
    long pages = sysconf(_SC_PHYS_PAGES), size = sysconf(_SC_PAGESIZE);
    return pages > 0 && size > 0 ? (uint64_t)pages * size : 0;
#else
    return 0;
#endif
}

// 1 selects procfs. 2 and 3 identify the counters returned by each kernel.
uint32_t td_process_counters(uint64_t *values, uint64_t count) {
    if (!values || count != 3) return 0;
#if defined(__APPLE__)
    task_vm_info_data_t info = {0};
    mach_msg_type_number_t size = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &size) != KERN_SUCCESS)
        return 0;
    values[0] = info.phys_footprint;
    values[1] = info.internal;
    values[2] = info.resident_size;
    return 2;
#elif defined(_WIN32)
    PROCESS_MEMORY_COUNTERS_EX info = { .cb = sizeof info };
    if (!K32GetProcessMemoryInfo(GetCurrentProcess(), (PROCESS_MEMORY_COUNTERS *)&info, sizeof info))
        return 0;
    values[0] = info.PrivateUsage;
    return 3;
#elif defined(__linux__)
    return 1;
#else
    return 0;
#endif
}

// Blood has no static storage. The first ledger installed serves the process,
// and every call returns that one. Zero only asks.
uint64_t td_install_ledger(uint64_t ledger) {
    static _Atomic uint64_t installed;
    uint64_t current = 0;
    return atomic_compare_exchange_strong(&installed, &current, ledger) ? ledger : current;
}
