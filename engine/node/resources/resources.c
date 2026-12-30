#include <stdint.h>
#if defined(__APPLE__)
#include <mach/mach.h>
#include <sys/sysctl.h>
#elif defined(_WIN32)
#include <windows.h>
#include <intrin.h>
#include <psapi.h>
#elif defined(__linux__)
#include <unistd.h>
#ifdef __GLIBC__
#include <malloc.h>
#endif
#endif

// The state byte of a job's control cell. Another thread may cancel the job at
// any time, so this pairs with the release in every compare-exchange on it.
uint32_t td_load_byte(uint64_t address) {
#if defined(_WIN32)
    return (uint8_t)_InterlockedCompareExchange8((volatile char *)address, 0, 0);
#else
    return __atomic_load_n((const uint8_t *)address, __ATOMIC_ACQUIRE);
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

void td_trim_allocator(void) {
#ifdef __GLIBC__
    malloc_trim(0);
#endif
}
